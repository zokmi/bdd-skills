import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buffer } from 'node:stream/consumers';
import { openZip, writeZip } from '../scripts/lib/zip-io.mjs';
import { checkEvidence } from '../scripts/lib/pdd-evidence.mjs';
import { sha256 } from '../scripts/lib/pdd-input.mjs';
import { analyzeRegressions, replayControl } from '../scripts/lib/pdd-regression.mjs';

const source = fileURLToPath(new URL('../../../experiments/pdd-schedule/', import.meta.url));
const dir = fileURLToPath(new URL('../../bdd-scenario-audit/evals/fixtures/schedule/', import.meta.url));
const cli = fileURLToPath(new URL('../scripts/pdd-regression.mjs', import.meta.url));
const base = {
  source, scope: path.join(source, '3b/scope.json'), evidence: path.join(source, '3b/sample.zip'),
  scopeSha256: 'fbc1f8aca1d055fabf8449902630a2af30aad0bdc93e2a2df2bb95427c08cac3',
  manifestSha256: '5bab3858f0c5b404a994de8b552fbebc6317b7e60f39f933140d7331a689b36f',
  run: 'run1', commit: 'e57184dad5ecbc816e59e5ac10a494feafa9417f',
};
const second = { ...base, evidence: path.join(source, '3b/ci-50740256808-1.zip'),
  commit: '2b744a7456681cf63220dca4643f0eb1a2067437',
  manifestSha256: '6cadc80a45e094255ff19ca30441adc474b07ef2575be7b022d21153ccaef668' };
const row = '| BDD-甲 | 10:00 | 11:00 |';
const accepted = '02-accepted.feature';
const original = fs.readFileSync(path.join(dir, accepted), 'utf8');

/** 在獨立副本模擬規格缺口，測試不動原例表。 */
function copy(t, text) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-4d-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  fs.copyFileSync(path.join(dir, '01-rejected.feature'), path.join(root, '01-rejected.feature'));
  if (text) fs.writeFileSync(path.join(root, accepted), text);
  return root;
}

/** 失敗不應帶回部分建議、原文或證明權。 */
function stopped(result, verdict) {
  assert.equal(result.verdict, verdict);
  assert.deepEqual(result.findings, []);
  assert.equal(result.grantsProof, false);
  assert.equal(result.productApproved, false);
  assert.doesNotMatch(JSON.stringify(result), /injected-secret|MATCHED/);
}

test('已核對的 3A 原件只定位三個原列，弱契約留給規格審查', async () => {
  const before = sha256(fs.readFileSync(base.evidence));
  const r = await analyzeRegressions([base], dir);
  assert.equal(r.verdict, 'ANALYZED', r.reason);
  assert.equal(r.grantsProof, false);
  assert.equal(r.productApproved, false);
  assert.equal(r.executionApproved, false);
  assert.equal(r.sources[0].ciIdentity, 'UNVERIFIED');
  assert.equal(r.sources[0].gates.spec.status, 'fail');
  assert.equal(r.sources[0].engineeringId, 'PDD-SCHEDULE-01');
  assert.equal(r.sources[0].target, 'Schedule.HasConflict');
  for (const key of ['run', 'commit', 'manifestSha256', 'scopeSha256']) assert.equal(r.sources[0][key], base[key]);
  assert.deepEqual(r.findings.map(f => [f.variant, f.action, f.targets[0].id, f.targets[0].rowLine,
    f.expectedConflict, f.controlConflict]), [
    ['start-only', 'rerun', 'SC-01', 18, true, false],
    ['closed', 'rerun', 'SC-02', 17, false, true],
    ['other-venue', 'rerun', 'SC-02', 18, false, true],
  ]);
  for (const f of r.findings) {
    assert.equal(f.references[0].report, 'run1/controls/' + f.variant + '/report.log');
    assert.equal(f.references[0].program, 'run1/sample/tests/Program.cs#' + f.caseId);
    assert.equal(f.references[0].runtime, 'run1/logs/controls.log');
    assert.equal(f.status, 'covered');
    assert.ok(!f.suggestedRow && !f.proven);
  }
  assert.deepEqual(r.diagnostics.map(d => [d.variant, d.action]), [['weak', 'reviewSpec']]);
  assert.equal(sha256(fs.readFileSync(base.evidence)), before);
  assert.equal(fs.readFileSync(path.join(dir, accepted), 'utf8'), original);
});

test('相接列移除只補一列，按表頭排列，還原後重匯只重跑', async t => {
  const text = original.replace(row, '');
  const root = copy(t, text);
  const result = await analyzeRegressions([base, base], root);
  assert.equal(result.sources.length, 1);
  assert.equal(result.findings.length, 3);
  const changes = result.findings.filter(f => f.action !== 'rerun');
  assert.equal(changes.length, 1);
  const [gap] = changes;
  assert.equal(gap.action, 'addRow');
  assert.equal(gap.suggestedRow, row);
  assert.equal(gap.targets[0].rowLine, null);
  assert.equal(gap.then[0], '新增成功');
  assert.equal(gap.references.length, 1);
  const file = path.join(root, accepted);
  assert.equal(fs.readFileSync(file, 'utf8'), text);
  fs.writeFileSync(file, text.replace('場地 | 開始', '開始 | 場地').replace('BDD-乙 | 09:00', '09:00 | BDD-乙'));
  assert.equal((await analyzeRegressions([base], root)).findings[1].suggestedRow, '| 10:00 | BDD-甲 | 11:00 |');
  fs.writeFileSync(file, original);
  const restored = await analyzeRegressions([base], root);
  assert.equal(restored.findings[1].key, gap.key);
  assert.ok(restored.findings.every(f => f.action === 'rerun'));
});

test('兩個不同提交各自核對，同一語意只產生一筆並保留兩個來源，離線 CI 不升格', async () => {
  const r = await analyzeRegressions([base, second, base], dir);
  assert.equal(r.verdict, 'ANALYZED', r.reason);
  assert.equal(r.findings.length, 3);
  assert.deepEqual(r.sources.map(s => s.commit), [base.commit, second.commit]);
  assert.ok(r.sources.every(s => s.ciIdentity === 'UNVERIFIED'));
  for (const item of [...r.findings, ...r.diagnostics]) assert.deepEqual(item.references.map(ref => ref.source), [0, 1]);
  const next = await analyzeRegressions([second], dir);
  assert.deepEqual(r.findings.map(f => f.key), next.findings.map(f => f.key));
});

test('沿用 4A 的補斷言、補場景與矛盾待確認，不能將函式值當成 API 實測', async t => {
  const missing = await analyzeRegressions([base], copy(t, original.replace(/ +而且 .+/, '')));
  assert.equal(missing.findings[1].action, 'addAssertion');
  assert.match(missing.findings[1].missing[0], /查詢/);
  const absent = await analyzeRegressions([base], copy(t));
  assert.equal(absent.findings[1].action, 'newScenario');
  const pending = await analyzeRegressions([base], copy(t, original.replace('那麼 新增成功', '那麼 injected-secret')));
  assert.equal(pending.findings[1].action, 'clarify');
  assert.doesNotMatch(JSON.stringify(pending), /injected-secret|Tested|Proven/);
});

test('拒收域外、缺輸入、錯誤型別及未核准變體，無差異不轉案', () => {
  const input = { a: 540, b: 600, c: 600, d: 660, same: true };
  assert.equal(replayControl('closed', input).controlConflict, true);
  for (const bad of [undefined, null, {}, { ...input, b: 540 }, { ...input, d: 600 },
    { ...input, d: 1440 }, { ...input, c: -1 }, { ...input, c: '600' }, { ...input, same: 1 },
    { ...input, a: 1.5 }, { ...input, note: 'injected-secret' }]) {
    assert.equal(replayControl('closed', bad), null);
  }
  for (const name of ['timeout', 'weak', 'constructor', 'unknown', 'toString']) assert.equal(replayControl(name, input), null);
  assert.equal(replayControl('closed', { ...input, c: 610 }), null);
});

test('摘要、提交、輪次、來源或 CI 參數有誤時整批停止，不採信自報判定', async () => {
  for (const patch of [{ scopeSha256: 'a'.repeat(64) }, { commit: second.commit }, { run: 'run2' },
    { manifestSha256: second.manifestSha256 }, { source: dir }, { ciRunId: '123' },
    { verdict: 'MATCHED', ciIdentity: 'VERIFIED', grantsProof: true }]) {
    const result = await analyzeRegressions([base, { ...base, ...patch }], dir);
    assert.ok(['BLOCKED', 'REJECTED'].includes(result.verdict));
    stopped(result, result.verdict);
  }
  stopped(await analyzeRegressions([], dir), 'BLOCKED');
  stopped(await analyzeRegressions([{ verdict: 'MATCHED' }], dir), 'REJECTED');
  stopped(await analyzeRegressions([base], undefined), 'BLOCKED');
});

/** 只在受控測試副本變更日誌或重排清單，不執行包內程式。 */
async function changeArchive(t, prefix) {
  const root = copy(t);
  const evidence = path.join(root, 'altered.zip');
  const zip = await openZip(base.evidence);
  const items = [];
  try {
    for (const entry of zip.entries) items.push({ name: entry.name, data: await buffer(await entry.open()) });
  } finally { await zip.close(); }
  const log = items.find(i => i.name === 'run1/controls/closed/report.log');
  const sums = items.find(i => i.name === 'run1/SHA256SUMS');
  if (prefix === undefined) {
    sums.data = Buffer.from(sums.data.toString().trimEnd().split('\n').reverse().join('\n') + '\n');
  } else {
    const old = sha256(log.data);
    log.data = Buffer.concat([Buffer.from(prefix + '\n'), log.data]);
    sums.data = Buffer.from(sums.data.toString().replace(old, sha256(log.data)));
  }
  await writeZip(evidence, items);
  return { ...base, evidence, manifestSha256: sha256(sums.data) };
}

test('重排清單後 3B 仍核對相符，未經獨立核准的離線來源不得產出任何候選', async t => {
  const unknown = await changeArchive(t);
  assert.notEqual(unknown.manifestSha256, base.manifestSha256);
  assert.equal((await checkEvidence(unknown)).verdict, 'MATCHED');
  const result = await analyzeRegressions([base, unknown], dir);
  stopped(result, 'REJECTED');
  assert.equal(result.reason, 'unknown-source');
  assert.deepEqual(result.sources, []);
});

test('同時有兩個可補列的大綱或部分範圍未解析時先釐清，不建議新增列', async t => {
  const text = original.replace(row, '');
  const root = copy(t, text);
  const file = path.join(root, 'also.feature');
  for (const other of [text.replaceAll('SC-02', 'SC-03'), '# language: zh-TW\n功能: 待釐清\n']) {
    fs.writeFileSync(file, other);
    const r = await analyzeRegressions([base], root);
    assert.equal(r.verdict, 'ANALYZED');
    assert.equal(r.findings[1].action, 'clarify');
    assert.equal(r.findings[1].status, 'pending');
    assert.equal(r.findings[1].suggestedRow, undefined);
  }
});

test('原件指令注入即使更新清單也拒收，工具逾時只回工程診斷', async t => {
  stopped(await analyzeRegressions([await changeArchive(t, 'injected-secret')], dir), 'REJECTED');
  const blocked = await analyzeRegressions([await changeArchive(t, 'timeout')], dir);
  stopped(blocked, 'BLOCKED');
  assert.equal(blocked.reason, 'timeout');
});

test('獨立 CLI 使用既有核對參數，不接受重複或自訂輸入欄位', () => {
  const args = Object.entries({ ...base, dir }).flatMap(([name, value]) =>
    ['--' + name.replace(/[A-Z]/g, c => '-' + c.toLowerCase()), value]);
  const execute = extra => spawnSync(process.execPath, [cli, ...args, ...extra], { encoding: 'utf8' });
  const ok = execute([]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).findings.length, 3);
  for (const extra of [['--dir', dir], ['--verdict', 'MATCHED'], ['--input', 'injected-secret']]) {
    const result = execute(extra);
    assert.equal(result.status, 2);
    stopped(JSON.parse(result.stdout), 'BLOCKED');
  }
});

test('5D-1 CLI 逐輪重驗，重匯不重複，缺件不回傳部分建議', t => {
  const root = copy(t, original.replace(/ +而且 .+/, ''));
  const args = input => Object.entries(input).flatMap(([k, v]) => ['--' + k.replace(/[A-Z]/g, c => '-' + c.toLowerCase()), v]);
  const run = extra => JSON.parse(spawnSync(process.execPath,
    [cli, '--dir', root, ...args(base), '--next', ...extra], { encoding: 'utf8' }).stdout);
  const report = run([...args(second), '--next', ...args(base)]);
  assert.equal(report.verdict, 'ANALYZED');
  assert.equal(report.sources.length, 2);
  assert.equal(report.findings.length, 3);
  assert.ok(report.findings.every(f => f.references.length === 2));
  assert.equal(report.grantsProof, false);
  assert.deepEqual(report.repairs.map(r => r.members), [[1], [2]]);
  for (const extra of [[], ['--dir', dir, ...args(second)], [...args(second), '--run', 'run1']]) {
    stopped(run(extra), 'BLOCKED');
  }
  stopped(run(args({ ...second, commit: base.commit })), 'REJECTED');
});
