import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadApprovedPlan } from '../scripts/lib/parallel-plan.mjs';
import { runQuery } from '../scripts/lib/run-query.mjs';
import { contractExample } from './contract-example.mjs';
import { snapshotFixture } from './fixture-snapshot.mjs';

/** 保存受控的測試原件，回傳檔案位元組的雜湊。 */
function save(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const bytes = JSON.stringify(value);
  fs.writeFileSync(file, bytes);
  return createHash('sha256').update(bytes).digest('hex');
}

const feature = 'orders.feature';
let seed;
/** 建立兩個可實際核對的情境，後續案例各自還原獨立副本。 */
function checkout(repo) {
  if (seed) {
    seed.restore(repo);
    return seed.revision;
  }
  fs.mkdirSync(repo);
  /** 測試用 Git 僅操作暫存目錄。 */
  const git = (...args) => execFileSync('git', args, { cwd: repo, windowsHide: true, encoding: 'utf8' }).trim();
  git('init', '-q', '--template=');
  fs.appendFileSync(path.join(repo, '.git', 'config'), '[core]\n\tautocrlf = false\n[maintenance]\n\tauto = false\n');
  fs.writeFileSync(path.join(repo, feature), '@OR-01\nScenario: Create\n@OR-02\nScenario: Read\n');
  fs.writeFileSync(path.join(repo, 'build.mjs'), 'export const version = 1;\n');
  git('add', '-f', feature, 'build.mjs');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'seed');
  const revision = { head: git('rev-parse', 'HEAD'), dirtySha256: null };
  seed = { revision, restore: snapshotFixture(repo) };
  return revision;
}

/** 呼叫同步入口，確認每次只回傳一份不含斷言原文的回執。 */
function query(root, ...args) {
  const rows = [];
  const code = runQuery(['plan', '--dir', root, '--run-id', 'R1', ...args], row => rows.push(row));
  assert.equal(rows.length, 1);
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE-TEXT/);
  assert.equal(rows[0].schemaVersion, 1);
  assert.ok(rows[0].elapsedMs >= 0);
  return { code, row: rows[0] };
}

/** 使用原始選測格式，刻意不提供已核准狀態。 */
function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-run-plan-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const repo = path.join(root, 'checkout');
  const revision = checkout(repo);
  const planFile = path.join(root, 'approved-plan.json');
  const selection = path.join(root, 'selection.json');
  const checks = [{ id: 'build', path: 'build.mjs', action: '檢查建置', expected: 'PRIVATE-TEXT', evidence: '紀錄' }];
  const batch = { repo, issueScope: 'batch', issue: '123', runId: 'R1', level: 'TARGETED', bddStatus: 'PENDING',
    staticPassed: true, revision, head: revision.head, base: revision.head, paths: ['build.mjs'], selected: [],
    engineeringChecks: checks };
  const assertions = [{ requirement: '建立訂單', action: '建立', expected: 'PRIVATE-TEXT', method: 'API', evidence: '紀錄' }];
  const groups = ['create', 'read'].map((groupId, i) => ({ groupId, revision, repo,
    scenarios: [{ feature, id: 'OR-0' + (i + 1), kind: i ? 'regression' : 'changed', assertions }] }));
  const plan = { contractVersion: 3, scope: 'non-batch', runId: 'R1', groups };
  return { root, repo, plan, planFile, selection, batch, options: ['--selection', selection, '--group', 'G1'] };
}

test('多組 v3 在派工前可送審，唯讀預覽不得核准，也不得推定無相依', t => {
  const { root, plan, planFile } = fixture(t);
  const hash = save(planFile, plan);
  fs.mkdirSync(path.join(root, 'groups'));
  const before = fs.readdirSync(root);
  for (const args of [[], ['--preview']]) {
    const { code, row } = query(root, ...args);
    assert.equal(code, 0);
    assert.equal(row.runId, 'R1');
    assert.equal(row.approvedPlanSha256, hash);
    assert.equal(row.status, 'review-required');
    assert.equal(row.next, 'review-plan');
    assert.deepEqual(row.groups.map(g => g.scenarios[0].id), ['OR-01', 'OR-02']);
    assert.deepEqual(row.groups[0].revision, plan.groups[0].revision);
    assert.equal(row.groups[0].dependsOn, null);
    assert.ok(row.gaps.length > 0);
  }
  assert.deepEqual(fs.readdirSync(root), before);
  assert.equal(fs.readFileSync(planFile, 'utf8'), JSON.stringify(plan));
});

test('待補斷言時仍核對情境和候選，回執不帶入原件中的其他欄位', t => {
  const { root, repo, batch, selection, options } = fixture(t);
  batch.selected = [{ feature, scenarios: [{ ids: ['OR-01'], title: 'PRIVATE-TEXT' }] }];
  batch.revision = { ...batch.revision, note: 'PRIVATE-TEXT' };
  save(selection, batch);
  const { row } = query(root, ...options);
  assert.equal(row.issue, 'missing-assertions');
  assert.deepEqual(Object.keys(row.groups[0].revision).sort(), ['dirtySha256', 'head']);
  fs.appendFileSync(path.join(repo, 'build.mjs'), 'changed');
  assert.equal(query(root, ...options).row.issue, 'candidate-changed');
});

test('核對已有派工的完整相依與就緒缺口，拒絕混輪或部分派工', t => {
  const { root, plan, planFile } = fixture(t);
  const approvedPlan = { path: planFile, sha256: save(planFile, plan) };
  const state = { contractVersion: 1, runId: 'R1', approvedPlanSha256: approvedPlan.sha256, review: 'PASS',
    observedAt: new Date(Date.now() - 10000).toISOString(), validUntil: new Date(Date.now() + 600000).toISOString(), groups: [] };
  for (const { groupId, repo, scenarios, revision } of plan.groups) {
    const a = contractExample('assignment');
    Object.assign(a, { runId: 'R1', groupId, scenarios, approvedPlan, outputDir: path.join(root, 'groups', groupId),
      dependsOn: groupId === 'read' ? ['create'] : [], resources: [], dataScope: [] });
    Object.assign(a.target, { head: revision.head, repo, workDir: repo });
    a.browser.isolationId = groupId;
    const assignmentSha256 = save(path.join(a.outputDir, 'coordination', 'attempt-1', 'assignment.json'), a);
    state.groups.push({ groupId, attempt: 1, assignmentSha256, activity: 'idle', stageReady: true, authorized: true,
      role: a.account.role, serviceVersion: a.target.serviceVersion, preconditionsVerified: true });
    if (groupId === 'create') assert.notEqual(query(root).code, 0);
  }
  const stateFile = path.join(root, 'run-state.json');
  save(stateFile, state);
  const { code, row } = query(root);
  assert.equal(code, 0);
  assert.equal(row.groups[0].status, 'ready');
  assert.deepEqual(row.groups[1].dependsOn, ['create']);
  assert.equal(row.groups[1].reason, 'dependency');
  save(stateFile, { ...state, approvedPlanSha256: '0'.repeat(64) });
  assert.equal(query(root).row.issue, 'plan-changed');
  save(stateFile, { ...state, runId: 'R2' });
  assert.notEqual(query(root).code, 0);
});

test('工程選測只在指定輸出時排他建立原件，預覽與存檔使用同一雜湊', t => {
  const { root, batch, selection, options, planFile } = fixture(t);
  const hash = save(selection, batch);
  const preview = query(root, ...options);
  assert.equal(preview.code, 0);
  assert.equal(preview.row.written, false);
  assert.equal(fs.existsSync(planFile), false);
  const { code, row } = query(root, ...options, '--output', planFile);
  assert.equal(code, 0);
  assert.equal(row.written, true);
  assert.equal(row.status, 'review-required');
  assert.equal(row.selections[0].sha256, hash);
  assert.deepEqual(row.groups[0].engineeringChecks, [{ id: 'build', path: 'build.mjs' }]);
  const plan = loadApprovedPlan(planFile);
  assert.equal(plan.contractVersion, 3);
  assert.equal(plan.reference.sha256, row.approvedPlanSha256);
  assert.equal(preview.row.approvedPlanSha256, row.approvedPlanSha256);
  assert.deepEqual(plan.selections, [{ path: selection, sha256: hash }]);
  assert.deepEqual(plan.groups[0].engineeringChecks, batch.engineeringChecks);
  assert.notEqual(query(root, ...options, '--output', planFile).code, 0);
  assert.equal(query(root).code, 0);
  fs.appendFileSync(selection, ' ');
  assert.notEqual(query(root).code, 0);
});

test('一般選測必須補齊同輪同版逐案斷言，不能自行推定 kind 或漏掉 ID', t => {
  const { root, plan, planFile, batch, selection, options } = fixture(t);
  delete batch.engineeringChecks;
  batch.selected = [{ feature, scenarios: [{ ids: ['OR-01'] }, { ids: ['OR-02'] }] }];
  const selectionSha256 = save(selection, batch);
  const file = path.join(root, 'assertions.json');
  const scenarios = plan.groups.flatMap(g => g.scenarios);
  const table = { runId: 'R1', selectionSha256, scenarios };
  const missing = query(root, ...options, '--output', planFile);
  assert.equal(missing.code, 1);
  assert.equal(missing.row.issue, 'missing-assertions');
  assert.deepEqual(missing.row.groups[0].scenarios.map(s => s.id), ['OR-01', 'OR-02']);
  for (const change of [{ runId: 'R2' }, { selectionSha256: '0'.repeat(64) }, { scenarios: scenarios.slice(1) },
    { scenarios: [scenarios[0], scenarios[0]] }, { scenarios: [scenarios[0], { ...scenarios[1], kind: undefined }] }]) {
    save(file, { ...table, ...change });
    assert.notEqual(query(root, ...options, '--assertions', file, '--output', planFile).code, 0);
  }
  assert.equal(fs.existsSync(planFile), false);
  save(file, table);
  assert.equal(query(root, ...options, '--assertions', file, '--output', planFile).code, 0);
  assert.deepEqual(loadApprovedPlan(planFile).groups[0].scenarios, scenarios);
});

test('拒絕歷史版本、混輪、錯誤選測狀態及工作樹漂移', t => {
  const { root, repo, plan, planFile, batch, selection, options } = fixture(t);
  for (const change of [{ runId: 'R2' }, { bddStatus: 'BLOCKED' }, { staticPassed: false }]) {
    save(selection, { ...batch, ...change });
    assert.notEqual(query(root, ...options, '--output', planFile).code, 0);
    assert.equal(fs.existsSync(planFile), false);
  }
  save(selection, batch);
  fs.appendFileSync(path.join(repo, 'build.mjs'), 'changed');
  assert.notEqual(query(root, ...options, '--output', planFile).code, 0);
  assert.equal(fs.existsSync(planFile), false);
  save(planFile, plan);
  assert.notEqual(query(root).code, 0);
  fs.writeFileSync(path.join(repo, 'build.mjs'), 'export const version = 1;\n');
  for (const change of [{ runId: 'R2' }, { contractVersion: 2, scope: undefined }]) {
    save(planFile, { ...plan, ...change });
    assert.notEqual(query(root).code, 0);
  }
});

test('禁止預覽寫入、工作端操作、重複選項、污染候選或佔用其他原件', t => {
  const { root, repo, selection, batch, options, planFile } = fixture(t);
  save(selection, batch);
  for (const args of [['--preview', '--output', planFile], ['--run-id', 'R1'], ['--preview', '--preview'],
    ['--group', 'G2'], ['--output', path.join(root, 'run-state.json')], ['--output', path.join(repo, 'approved-plan.json')]]) {
    assert.notEqual(query(root, ...options, ...args).code, 0);
  }
  assert.notEqual(query(repo, ...options, '--output', path.join(repo, 'approved-plan.json')).code, 0);
  const old = process.env.BDD_HANDOFF_DIR;
  try {
    process.env.BDD_HANDOFF_DIR = root;
    assert.notEqual(query(root, ...options, '--output', planFile).code, 0);
  } finally {
    if (old === undefined) delete process.env.BDD_HANDOFF_DIR;
    else process.env.BDD_HANDOFF_DIR = old;
  }
  assert.deepEqual(fs.readdirSync(root).sort(), ['checkout', 'selection.json']);
  assert.equal(fs.existsSync(path.join(repo, 'approved-plan.json')), false);
  save(path.join(root, 'run-state.json'), { runId: 'R2' });
  assert.notEqual(query(root, ...options, '--output', planFile).code, 0);
  assert.equal(fs.existsSync(planFile), false);
});
