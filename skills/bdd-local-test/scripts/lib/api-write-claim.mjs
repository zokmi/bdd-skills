import fs from 'node:fs';
import path from 'node:path';
import { loadRun } from './run-query.mjs';
import { checkWriteObservation, transition } from './run-coordination.mjs';
import { checkWorkerRun } from './run-handoff.mjs';
import { readRegistry, hash } from './run-registry.mjs';

const digest = /^[0-9a-f]{64}$/;

/** 在本次 attempt 內排他保存查回證據，不覆蓋既有查證紀錄。 */
function save(folder, name, value) {
  const bytes = JSON.stringify(value);
  const fd = fs.openSync(path.join(folder, name), 'wx', 0o600);
  try {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  return hash(bytes);
}

/** 核對預覽對應的工作端、登記與獨占資源。首次登記與每筆送出前都由調度器重新核對原件。 */
export function bindApiClaim({ dir, runId, allowWrite, spec: workflow, reuseVersion }, { write, target, role }) {
  if (!dir || allowWrite !== true) throw Error('寫入需要本輪目錄及明確授權');
  const { group, claimId, resource, databaseTarget, tenant } = write;
  const context = loadRun(dir, runId, undefined, undefined, group);
  const { coordination, root, entries, snapshot, report } = context;
  const entry = entries.get(group);
  const assignment = entry?.assignment;
  if (reuseVersion !== undefined && reuseVersion !== assignment?.target?.serviceVersion) {
    throw Error('借用服務版本與本輪派工不符');
  }
  const claim = readRegistry(coordination?.registryId, runId).claims.get(claimId);
  const ui = workflow?.ui;
  const fixture = workflow?.fixture?.scope;
  checkWriteObservation(snapshot.groups?.get(group), snapshot.structured, tenant);
  if (coordination?.version !== 1 || coordination.allParticipants !== true || report.issue ||
      !assignment || claim?.phase !== 'start' || claim.pending || claim.groupId !== group ||
      claim.root !== root || claim.runId !== runId || claim.attempt !== assignment.attempt ||
      entry.hash !== claim.assignmentHash || claim.planHash !== report.approvedPlanSha256 ||
      report.groups.find(row => row.groupId === group)?.status !== 'running' ||
      assignment.account.role !== role || assignment.environment.apiUrl !== target ||
      assignment.environment.databaseTarget !== databaseTarget || !assignment.environment.writeAuthorized ||
      !assignment.resources.some(r => r.type === 'data' && r.id === resource && r.access === 'exclusive-write') ||
      !assignment.dataScope.includes(resource) ||
      (fixture && (fixture.databaseTarget !== databaseTarget || fixture.tenant !== tenant)) ||
      coordination.targets?.[resource] !== ['data', databaseTarget, tenant, resource].join(':') ||
      (ui && (new URL(ui.url).origin !== assignment.environment.uiUrl || ui.version !== assignment.target.serviceVersion))) {
    throw Error('未取得本輪對應的 API 獨占寫入權');
  }
  checkWorkerRun(runId, group, claim.attempt);
  context.verify();
  const folder = path.dirname(entry.file);
  const args = { dir: root, 'run-id': runId, group, 'claim-id': claimId };
  let pending;
  return {
    /** 既有登記機制會重驗快照、獨占權、執行階段及跨輪操作鍵。 */
    begin(operation) {
      if (pending || !digest.test(operation)) throw Error('尚有寫入待確認或操作鍵錯誤');
      transition('begin-write', { ...args, resource, operation, tenant, requireRunning: true }, loadRun);
      pending = operation;
    },
    /** 只採認本次成功查回的操作，留存去敏雜湊後才解除待查狀態。 */
    commit(operation, { requestHash, verificationHash }) {
      if (!pending || operation !== pending || ![requestHash, verificationHash].every(v => typeof v === 'string' && digest.test(v))) {
        throw Error('未取得本次寫入的查回證據');
      }
      const evidence = 'api-check-' + operation + '.json';
      const evidenceSha256 = save(folder, evidence, { version: 1, runId, groupId: group, attempt: claim.attempt,
        claimId, operation, requestHash, verificationHash, checkedAt: new Date().toISOString() });
      save(folder, 'write-' + operation + '.json', { claimId, operation, checked: true, outcome: 'committed',
        evidence, evidenceSha256 });
      transition('resolve-write', args, loadRun);
      pending = undefined;
    },
  };
}
