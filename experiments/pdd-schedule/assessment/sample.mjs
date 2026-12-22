import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isCliEntry } from '../../../skills/bdd-local-test/scripts/lib/cli-entry.mjs';
import { scheduleRules } from '../coverage/rules.mjs';

const reference = 'evidence/readings.json';
const head = '1'.repeat(40);

/** 將固定的 C# 四列對照轉為核准斷言，觀察來自獨立列出的合成 API 回應與查回值。 */
export function scheduleSample() {
  const rules = scheduleRules().filter(row => !row.source.includes('反向推導'));
  const actual = [
    ['拒絕', '甲 09:00–10:00，乙空'],
    ['拒絕', '甲 09:00–10:00，乙空'],
    ['成功', '甲 09:00–10:00、10:00–11:00，乙空'],
    ['成功', '甲 09:00–10:00，乙 09:00–10:00'],
  ];
  const readings = [], scenarios = [], results = [];
  for (const [i, name] of ['01-rejected', '02-accepted'].entries()) {
    const id = 'SC-0' + (i + 1);
    const identity = { feature: '.bdd/modules/portal/schedule/' + name + '.feature', id, kind: 'changed' };
    const assertions = [];
    for (const [n, rule] of rules.entries()) {
      if (!rule.source.includes('#' + id)) continue;
      const { 場地, 開始, 結束 } = rule.values;
      const time = 開始 + '–' + 結束;
      const after = 場地 === 'BDD-乙' ? '甲 09:00–10:00，乙 ' + time : '甲 09:00–10:00、' + time + '，乙空';
      const expected = rule.then[0] === '拒絕新增' ? ['拒絕', '甲 09:00–10:00，乙空'] : ['成功', after];
      for (const j of [0, 1]) {
        const action = '有權人新增 ' + 場地 + ' ' + time + (j ? ' 後查回兩場地' : '');
        readings.push({ ...identity, assertion: assertions.length, source: 'execution', method: 'API',
          action, actual: actual[n][j] });
        assertions.push({ requirement: rule.source, action, expected: expected[j], method: 'API', evidence: reference });
      }
    }
    scenarios.push({ ...identity, assertions });
    results.push({ ...identity, status: 'passed', expected: assertions.map(a => a.expected).join('；'),
      actual: readings.filter(row => row.id === id).map(row => row.actual).join('；'),
      reason: null, evidence: ['REPORT.md#' + id.toLowerCase(), reference] });
  }
  const revision = { head, dirtySha256: null };
  const runId = 'schedule-sample', groupId = 'schedule-api';
  const plan = { contractVersion: 3, scope: 'non-batch', runId, groups: [
    { groupId, repo: process.cwd(), revision, scenarios }] };
  const round = { repo: { name: 'schedule', url: '' }, head, revision: { ...revision }, dirtyPaths: [],
    scenarios: scenarios.map(row => ({ path: row.feature, role: row.kind, ids: [row.id] })),
    result: { passed: 2, failed: 0, blocked: 0, notRun: 0 } };
  const example = new URL('../../../skills/bdd-local-test/assets/examples/result-v2.json', import.meta.url);
  const result = { ...JSON.parse(fs.readFileSync(example, 'utf8')), runId, groupId, scenarios: results,
    artifacts: { report: 'REPORT.md', masking: null }, resourceStates: [],
    execution: { tool: 'sample', serviceVersion: 'schedule-v1', uiUrl: null, apiUrl: 'http://localhost:5000' } };
  const report = '# 合成排程樣本，未實測產品\n\n## SC-01\n兩列拒絕，查回不變\n\n## SC-02\n新增成功，僅指定場地新增一筆\n';
  return { plan, round, result, report, readings };
}

/** 只在新的暫存資料夾建立範例，回傳供本機重放用的交接摘要。 */
export function writeSample(sample, second) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-assess-'));
  const { plan } = sample;
  /** 樣本檔案與交接摘要均取自實際寫入的位元組。 */
  function save(file, value) {
    const bytes = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    fs.writeFileSync(path.join(root, file), bytes, { flag: 'wx' });
    return createHash('sha256').update(bytes).digest('hex');
  }
  const approvedPlanSha256 = save('approved-plan.json', plan);
  const groups = [sample, second].filter(Boolean).map((data, i) => {
    const { round, result, report, readings, observationIdentity } = data;
    const directory = i === 0 ? '.' : 'local';
    fs.mkdirSync(path.join(root, directory, 'evidence'), { recursive: true });
    const { groupId, revision } = plan.groups[i];
    const identity = { runId: plan.runId, groupId, attempt: i + 1, roundIndex: 0, serviceVersion: 'schedule-v1' };
    save(directory + '/verification.json', { rounds: [round] });
    return { ...identity, directory, result: 'result.json', observations: reference, repo: { name: 'schedule', url: '' },
      roundSha256: createHash('sha256').update(JSON.stringify(round)).digest('hex'),
      resultSha256: save(directory + '/result.json', { ...result, approvedPlanSha256 }),
      reportSha256: save(directory + '/REPORT.md', report),
      observationsSha256: save(directory + '/' + reference, { ...identity, revision, approvedPlanSha256, ...observationIdentity, readings }) };
  });
  const sha256 = save('assessment.json', { contractVersion: 1, runId: plan.runId, approvedPlanSha256, groups });
  return { root, sha256 };
}

if (isCliEntry(import.meta)) console.log(JSON.stringify(writeSample(scheduleSample())));
