import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { runQuery } from '../scripts/lib/run-query.mjs';

const hash = value => createHash('sha256').update(String(value)).digest('hex');
const builds = {
  baseline: { version: '6.0.0', skillsSha256: hash('release') },
  candidate: { version: '6.0.0', skillsSha256: hash('worktree') },
};

/** 建立六種條件各二十對的交錯資料，刻意保留整數門檻邊界。 */
function matrix() {
  const samples = [];
  for (const workload of ['api', 'ui', 'shared']) {
    for (const mode of ['cold', 'warm']) {
      for (let i = 0; i < 40; i++) {
        const runId = 'R' + samples.length;
        samples.push({ runId, workload, mode, skillsSha256: i % 2 ? builds.candidate.skillsSha256 : builds.baseline.skillsSha256,
          conditionsSha256: hash(workload + mode), coverageSha256: hash(workload), evidenceSha256: hash(runId),
          status: 'passed', startedAt: new Date(samples.length * 5000).toISOString(),
          totalMs: i % 2 ? (i === 37 && mode === 'cold' || i === 39 ? 1050 : 700) : 1000,
          firstMs: i % 2 ? 350 : 500, humanWaitMs: 100, cliCalls: 4, agentDispatches: 1 });
      }
    }
  }
  return { version: 1, ...structuredClone(builds), samples };
}

/** 透過正式命令分派讀取測試清單，收集單一 JSON 摘要。 */
function probe(t, data = matrix()) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-bench-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'batch.json');
  const run = () => {
    fs.writeFileSync(file, JSON.stringify(data));
    let result;
    const code = runQuery(['benchmark', '--file', file], row => { result = row; });
    return { code, ...result };
  };
  return { dir, data, run, file };
}

test('六格各二十對達標，最近秩 P95 含臨界值，人工等待不可扣掉', t => {
  const { run } = probe(t);
  const result = run();
  assert.equal(result.code, 0);
  assert.equal(result.status, 'met');
  assert.equal(result.cells.length, 6);
  const cold = result.cells[0];
  assert.deepEqual(cold.candidate.totalMs, { count: 20, missing: 0, p50: 700, p95: 1050 });
  assert.equal(cold.deltaPercent.totalP95, 5);
  assert.equal(cold.candidate.humanWaitMs.p50, 100);
  assert.equal(result.cells[1].deltaPercent.firstP50, -30);
  assert.equal(result.samples.length, 240);
});

test('任一格超過冷 P95 或暖 P50 門檻都失敗，不以四捨五入放行', t => {
  for (const [start, key, value] of [[0, 'totalMs', 1051], [40, 'firstMs', 351], [40, 'totalMs', 801]]) {
    const { data, run } = probe(t);
    for (let i = start + 1; i < start + 40; i += 2) data.samples[i][key] = value;
    const result = run();
    assert.equal(result.status, 'missed');
    assert.equal(result.code, 1);
  }
});

test('缺測、失敗與阻塞保留原列，資料不齊不下達標結論', t => {
  const { data, run } = probe(t);
  data.samples.pop();
  data.samples[1].status = 'failed';
  data.samples[3].status = 'blocked';
  data.samples[5].status = 'not-run';
  data.samples[7].totalMs = null;
  data.samples[9].agentDispatches = null;
  data.samples[41].firstMs = null;
  data.samples[43].humanWaitMs = null;
  const result = run();
  assert.equal(result.code, 1);
  assert.equal(result.status, 'incomplete');
  const cold = result.cells[0].candidate;
  assert.deepEqual(cold.counts, { passed: 17, failed: 1, blocked: 1, 'not-run': 1 });
  assert.equal(cold.totalMs.count, 19);
  assert.equal(cold.totalMs.missing, 1);
  assert.equal(result.cells[5].candidate.shortfall, 1);
  assert.equal(result.cells[1].candidate.firstMs.missing, 1);
  assert.equal(result.cells[1].deltaPercent.firstP50, null);
  assert.equal(result.samples[7].totalMs, null);
});

test('測試條件、覆蓋、版本順序及交替時間不符時停止比較', t => {
  for (const field of ['conditionsSha256', 'coverageSha256', 'skillsSha256', 'startedAt']) {
    const { data, run } = probe(t);
    data.samples[1][field] = field.endsWith('At') || field === 'skillsSha256' ? data.samples[0][field] : hash('different');
    assert.equal(run().status, 'incomplete', field);
  }
});

test('拒絕重複輪次或證據、未知版本、畸形數值、越界來源及未列欄位', t => {
  const { data, run, file } = probe(t);
  for (const patch of [{ runId: 'R0' }, { evidenceSha256: hash('R0') }, { skillsSha256: hash('unknown') },
    { humanWaitMs: -1 }, { firstMs: 9000 }, { cliCalls: 1.25 }, { totalMs: 0 }, { password: 'forbidden' }]) {
    const saved = data.samples[1];
    data.samples[1] = { ...saved, ...patch };
    assert.throws(run);
    data.samples[1] = saved;
  }
  data.pilots = [{ runId: 'pilot', folder: '../escape' }];
  assert.throws(run);
  assert.throws(() => runQuery(['benchmark', '--file', file, '--file', file]));
  assert.throws(() => runQuery(['benchmark', '--file', file, '--apply', 'x']));
  data.pilots = [];
  data.candidate = data.baseline;
  assert.throws(run);
});

test('量測清單不可重複宣告相同欄位', t => {
  const { file, data } = probe(t);
  fs.writeFileSync(file, JSON.stringify(data).replace('"totalMs":', '"totalMs":1,"totalMs":'));
  assert.throws(() => runQuery(['benchmark', '--file', file], () => {}), /重複鍵/);
});

test('缺檔時不把本機路徑放進回執', t => {
  const { dir, data, file, run } = probe(t);
  assert.throws(() => runQuery(['benchmark', '--file', file]), error => !error.message.includes(dir));
  data.pilots = [{ runId: 'X', folder: 'missing' }];
  assert.throws(run, error => !error.message.includes(dir));
});

test('兩版工程樣本只作描述，驗證計畫、回執與草稿並隱藏本機路徑', t => {
  const { data, run, dir } = probe(t, { version: 1, ...builds, samples: [], pilots: [] });
  for (const [key, build] of Object.entries(builds)) {
    const runId = key, folder = path.join(dir, key);
    fs.mkdirSync(folder);
    data.pilots.push({ runId, folder: key });
    const write = (name, values) => {
      const bytes = JSON.stringify({ runId, ...values });
      fs.writeFileSync(path.join(folder, name + '.json'), bytes);
      return hash(bytes);
    };
    const head = 'c'.repeat(40);
    write('meta', { skills: build.skillsSha256, head, build: hash('site'), pages: 2, pilot: hash('server') });
    const approvedPlanSha256 = write('approved-plan', { contractVersion: 3, groups: [{ groupId: 'daily',
      revision: { head, dirtySha256: null }, scenarios: [], engineeringChecks: [{ id: 'daily-batch' }] }] });
    write('explain', { approvedPlanSha256, profile: { runId, wallClockMs: 300, humanWaitMs: null },
      intervals: { approvalToFirstMs: null } });
    write('wall', { head, finishMs: key === 'baseline' ? 500 : 450, elapsedMs: 350, started: '2026-01-01T00:00:00Z',
      end: '2026-01-01T00:00:00.350Z', usage: { logins: 1, documents: 2 },
      samples: [{ label: 'close-save', exit: 0, startedAt: '2026-01-01T00:00:00.390Z', endedAt: '2026-01-01T00:00:00.449Z' }] });
    write('execute', { status: 'passed', results: [{ kind: 'env', status: 'passed' },
      { kind: 'api', status: 'passed', results: [0, 1].map(index => ({ index, status: 'passed', httpStatus: 201, verifyStatus: 200 })) },
      { kind: 'ui', status: 'passed', items: ['task1', 'task2'].map(id => ({ id, status: 'passed',
        evidence: { session: 'test' } })), timings: { browserReused: false } }] });
    fs.writeFileSync(path.join(folder, 'RUN-REPORT.md'), 'private ' + key);
    write('close-save', { status: 'draft-saved', eligibleForReview: true, reportSha256: hash('private ' + key),
      approvedPlanSha256, counts: { passed: 1, failed: 0, blocked: 0, 'not-run': 0 } });
  }
  const result = run();
  assert.equal(result.status, 'incomplete');
  assert.equal(result.pilots[0].deltaPercent, -10);
  assert.equal(result.pilots[0].candidate.firstMs, null);
  assert.equal(result.cells[0].candidate.shortfall, 20);
  assert.ok(!JSON.stringify(result).includes('private'));
  assert.ok(!JSON.stringify(result).includes(dir));
  const execution = path.join(dir, 'candidate', 'execute.json');
  const bytes = fs.readFileSync(execution, 'utf8');
  fs.writeFileSync(execution, bytes.replace('"status":', '"status":"failed","status":'));
  assert.throws(run, /重複鍵/);
  fs.writeFileSync(execution, bytes);
  for (const [name, tamper] of [
    ['execute', row => { row.results[1].kind = ['api']; }],
    ['execute', row => { row.results[2].items[1].id = 'task1'; }],
    ['execute', row => { delete row.results[2].items[1].id; }],
    ['execute', row => { row.results[2].items[1].evidence.session = 'other'; }],
    ['wall', row => { row.finishMs = 448; }],
    ['wall', row => { row.samples[0].exit = 1; }],
    ['wall', row => { row.elapsedMs = 301; }],
    ['explain', row => { row.intervals.approvalToFirstMs = { token: 'private' }; }],
    ['execute', row => { row.results[1].results[1].verifyStatus = 500; }],
    ['execute', row => { row.results[2].items.pop(); }],
    ['wall', row => { row.runId = 'wrong'; }],
    ['meta', row => { row.build = hash('other'); }],
  ]) {
    const file = path.join(dir, 'candidate', name + '.json');
    const original = fs.readFileSync(file);
    const modified = JSON.parse(original);
    tamper(modified);
    fs.writeFileSync(file, JSON.stringify(modified));
    assert.throws(run);
    fs.writeFileSync(file, original);
  }
  fs.writeFileSync(path.join(dir, 'candidate', 'RUN-REPORT.md'), 'altered');
  assert.throws(run);
});
