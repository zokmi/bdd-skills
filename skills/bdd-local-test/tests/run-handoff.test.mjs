import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { measureWorker, recordTransition, summarizeWorker, workerCommand } from '../scripts/lib/run-handoff.mjs';

/** 建立獨立派工目錄並透過正式 CLI 操作。 */
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../scripts/bdd.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, 'run', 'handoff', '--dir', dir, '--run-id', 'R', ...args], { encoding: 'utf8' });
  const dispatch = (...args) => run('--dispatch', '--group', 'G', '--attempt', '1', ...args);
  const sent = dispatch();
  assert.equal(sent.status, 0, sent.stderr);
  const worker = JSON.parse(sent.stdout).workerDir;
  const previous = process.env.BDD_HANDOFF_DIR;
  process.env.BDD_HANDOFF_DIR = worker;
  t.after(() => {
    if (previous === undefined) delete process.env.BDD_HANDOFF_DIR;
    else process.env.BDD_HANDOFF_DIR = previous;
  });
  return { dir, worker, run, dispatch, cli };
}

test('保留原派工，首次工具呼叫與正式操作分計，不複製操作內容', async t => {
  const { worker, run, dispatch, cli } = fixture(t);
  assert.equal(dispatch().status, 2);
  assert.equal(run('--run-id', 'X').status, 2);
  const result = spawnSync(process.execPath, [cli, 'scenario-gaps', '--inventory', '--dir',
    fileURLToPath(new URL('../../bdd-scenario-audit/evals/fixtures/schedule/', import.meta.url))]);
  assert.equal(result.status, 0);
  let row = JSON.parse(run().stdout).groups[0];
  assert.ok(Number.isFinite(row.dispatchToWorkerMs));
  assert.equal(row.workerToFirstMs, null);
  assert.equal(row.steps.planning.count, 1);
  let calls = 0;
  await assert.rejects(measureWorker('engineering', () => { calls++; throw Error('secret'); }), /secret/);
  assert.equal(calls, 1);
  assert.equal(await measureWorker('engineering', () => 'secret'), 'secret');
  row = JSON.parse(run().stdout).groups[0];
  assert.equal(row.steps.engineering.failed, 1);
  assert.equal(row.steps.engineering.count, 2);
  assert.ok(row.steps.engineering.firstSuccessAt >= row.steps.engineering.firstAt);
  assert.ok(row.steps.engineering.firstSuccessMs >= 0);
  assert.equal(row.dispatchToFirstMs, row.dispatchToWorkerMs + row.workerToFirstMs);
  assert.equal(row.readyToClaimMs, null);
  for (const file of fs.readdirSync(worker)) assert.doesNotMatch(fs.readFileSync(path.join(worker, file), 'utf8'), /secret/);
});

test('登記簿以同輪同組同次領取為準，時間倒置不推算', t => {
  const { run } = fixture(t);
  const claim = { runId: 'R', groupId: 'G', attempt: 1, readyAt: '2026-01-01T00:00:00Z',
    at: '2026-01-01T00:00:01Z', startedAt: '2026-01-01T00:00:03Z', firstAt: '2026-01-01T00:00:06Z' };
  recordTransition({ ...claim, attempt: 2 });
  assert.equal(JSON.parse(run().stdout).groups[0].readyToClaimMs, null);
  recordTransition(claim);
  const row = JSON.parse(run().stdout).groups[0];
  assert.equal(row.readyToClaimMs, 1000);
  assert.equal(row.claimToStartMs, 2000);
  assert.equal(row.startToFirstMs, 3000);
  assert.equal(row.dispatchToFirstMs, null);
  assert.ok(row.gaps.includes('dispatchToFirstMs'));
});

test('計時位置失效不改操作回傳，也不建立派工外檔案', async t => {
  const { dir, worker, run } = fixture(t);
  process.env.BDD_HANDOFF_DIR = dir;
  assert.equal(await measureWorker('login', () => 42), 42);
  assert.equal(fs.readdirSync(dir).length, 1);
  fs.writeFileSync(path.join(worker, 'dispatch.json'), '{}');
  assert.equal(run().status, 2);
});

test('誤用其他組或輪次的目錄時照常執行，工具活動不混入', async t => {
  const { run } = fixture(t);
  const from = new Date().toISOString();
  for (const args of [['summary', '--run-id', 'X'], ['start', '--group=other'], ['summary', '--group', 'G', '--group', 'X']]) {
    assert.equal(await workerCommand('run', args, () => 0, from), 0);
  }
  assert.deepEqual(JSON.parse(run().stdout).groups[0].steps, {});
  await workerCommand('run', ['summary', '--run-id=R', '--group', 'G'], () => 0, from);
  assert.equal(JSON.parse(run().stdout).groups[0].steps.tool.count, 1);
});

test('登入失敗按退出碼記錄，不會把保存帳號或還原狀態視為登入', async t => {
  const { run } = fixture(t);
  const from = new Date().toISOString();
  assert.equal(await workerCommand('test-account', ['login'], () => 1, from), 1);
  await workerCommand('test-account', ['save'], () => 0, from);
  await workerCommand('project-ui', ['login'], () => 0, from);
  await workerCommand('project-ui', ['save'], () => 0, from);
  await measureWorker('restore', () => true);
  const { steps, firstSource } = JSON.parse(run().stdout).groups[0];
  assert.equal(steps.login.count, 2);
  assert.equal(steps.login.failed, 1);
  assert.equal(steps.restore.count, 1);
  assert.equal(firstSource, null);
});

test('重疊操作去重，未知事件不採計', () => {
  const at = ms => new Date(ms).toISOString();
  const rows = [0, 5].map(ms => ({ kind: 'browserStart', from: at(ms), to: at(ms + 10), failed: false }));
  const result = summarizeWorker({ groupId: 'G', attempt: 1, at: at(0) }, rows);
  assert.equal(result.steps.browserStart.ms, 15);
  assert.equal(result.steps.browserStart.count, 2);
  assert.equal(result.steps.browserStart.firstSuccessMs, 10);
  const failed = summarizeWorker({ at: at(0) }, [{ ...rows[0], failed: true }]);
  assert.equal(failed.steps.browserStart.firstSuccessAt, null);
  assert.equal(failed.steps.browserStart.firstSuccessMs, null);
  const pre = summarizeWorker({ at: at(0) }, [...rows, { kind: 'apiAction', from: at(21), to: at(22), failed: false }]);
  assert.equal(pre.unobservedBeforeFirstMs, 6);
  assert.throws(() => summarizeWorker({}, [{ kind: '__proto__' }]));
});
