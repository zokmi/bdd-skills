import fs from 'node:fs';
import path from 'node:path';
import { checkRecordClaim } from './run-coordination.mjs';
import { checkKeys } from './run-profile.mjs';
import { loadRun } from './run-query.mjs';
import { checkRegistryCursor, readRegistry } from './run-registry.mjs';
import { verificationCommand } from './verification.mjs';

/** 依核准順序建立完整工程清單，統計數一律從逐項結果計算。 */
function optionsFor(assignment, checks) {
  const expected = assignment.engineeringChecks;
  if (assignment.scenarios.length || !expected?.length || !Array.isArray(checks) || checks.length !== expected.length) {
    throw Error('需要完整且僅含工程檢查的派工');
  }
  const remaining = new Set(expected.map(item => item.id));
  const counts = { passed: 0, failed: 0, blocked: 0, 'not-run': 0 };
  for (const item of checks) {
    checkKeys(item, ['id', 'status']);
    if (!remaining.delete(item.id) || typeof item.status !== 'string' || !Object.hasOwn(counts, item.status)) {
      throw Error('工程結果不符');
    }
    counts[item.status]++;
  }
  return [
    ...Object.entries(counts).flatMap(([key, n]) => ['--' + key, String(n)]),
    ...expected.map(item => '--engineering-check=' + item.id),
  ];
}

/** 只接受本管線開始的工程組。重驗可執行條件與持有的鎖，從原件取得目錄及核准版本。 */
export async function recordEngineering({ dir, runId }, { group, claimId, checks }) {
  const context = loadRun(dir, runId, group, undefined, group);
  const { coordination, report, entries, observedActivity, requestedRevision } = context;
  const row = report.groups.find(item => item.groupId === group);
  const entry = entries.get(group);
  if (observedActivity !== 'running' || row.status !== 'ready' || report.issue || !requestedRevision ||
      entry.resultHash || fs.realpathSync.native(entry.assignment.target.repo) !== fs.realpathSync.native('.')) {
    throw Error('工程組、工作樹或執行狀態不符');
  }
  const registry = readRegistry(coordination.registryId, runId);
  checkRecordClaim(context, registry, row, claimId);
  const file = path.join(entry.dir, 'verification.json');
  const args = ['--dir', entry.dir, '--record', '--brief', '--capture-revision', '--base', 'HEAD',
    '--engineering-assignment', entry.file, ...optionsFor(entry.assignment, checks)];
  let receipt;
  /** 管線遇鎖立即停止。發布前再次檢查原件、有效期限、登記與核准版本。 */
  function beforeAppend({ revision }) {
    context.verify();
    checkRegistryCursor(registry);
    if (revision.head !== requestedRevision.head || revision.dirtySha256 !== requestedRevision.dirtySha256 ||
        fs.lstatSync(file, { throwIfNoEntry: false })) throw Error('存證條件已變更');
  }
  await verificationCommand(args, { beforeAppend, onRecord: value => { receipt = value; } });
  return receipt;
}
