import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { batchCommand } from '../scripts/lib/run-batch.mjs';
import { parseQueryOptions, runQuery } from '../scripts/lib/run-query.mjs';

test('缺少批次清單時指出必要選項，不先讀取派工目錄', () => {
  assert.throws(() => runQuery(['batch', '--dir', 'missing', '--run-id', 'R1']), /--file/);
});

const status = { id: 'state', action: 'status', args: ['--brief'] };

/** 建立獨立的查詢清單，攔截標準輸出以確認只在完成驗證後發布整批結果。 */
function fixture(t, operations = [status]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-run-batch-'));
  const file = path.join(dir, '查詢清單.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const manifest = { version: 1, runId: 'R1', operations };
  fs.writeFileSync(file, JSON.stringify(manifest));
  const args = ['--dir', dir, '--run-id', 'R1', '--file', file];
  const context = { report: { runId: 'R1', approvedPlanSha256: 'a'.repeat(64) }, verify: t.mock.fn() };
  const inspect = t.mock.fn(() => context);
  const lines = [];
  t.mock.method(console, 'log', line => lines.push(line));
  return { dir, file, manifest, args, context, inspect, lines };
}

test('六種查詢依序使用同一份快照並保留 JSON 與報告文字', t => {
  const operations = [
    status,
    { id: 'ready', action: 'next', args: ['--group', 'product'] },
    { id: 'recover', action: 'resume', args: ['--preview', '--brief'] },
    { id: 'time', action: 'timing', args: ['--stats'] },
    { id: 'worker', action: 'summary', args: ['--role', 'worker', '--group', 'product'] },
    { id: 'line', action: 'report', args: [] },
  ];
  const { dir, args, context, inspect, lines } = fixture(t, operations);
  const query = t.mock.fn(action => ({ output: action === 'report' ? '報告' : { action }, code: 0 }));
  assert.equal(batchCommand(args, inspect, query, parseQueryOptions), 0);
  assert.deepEqual(inspect.mock.calls.map(call => call.arguments), [[dir, 'R1']]);
  assert.equal(context.verify.mock.callCount(), 1);
  assert.equal(lines.length, 1);
  const receipt = JSON.parse(lines[0]);
  assert.equal(receipt.schemaVersion, 1);
  assert.equal(receipt.runId, 'R1');
  assert.equal(receipt.approvedPlanSha256, 'a'.repeat(64));
  assert.equal(receipt.status, 'ok');
  assert.deepEqual(receipt.counts, { total: 6, succeeded: 6, failed: 0 });
  assert.equal(receipt.results.length, 6);
  for (const [index, { id, action, args: options }] of operations.entries()) {
    const [name, argv, snapshot] = query.mock.calls[index].arguments;
    assert.equal(name, action);
    assert.deepEqual(argv, ['--dir', dir, '--run-id', 'R1', ...options]);
    assert.equal(snapshot, context);
    const { elapsedMs, ...result } = receipt.results[index];
    assert.ok(Number.isFinite(elapsedMs) && elapsedMs >= 0 && elapsedMs <= receipt.elapsedMs);
    assert.deepEqual(result, { id, action, code: 0, output: action === 'report' ? '報告' : { action } });
  }
});

test('逐筆保留重審、例外與後續成功結果，整批取最高結束碼', t => {
  const { args, context, inspect, lines } = fixture(t, [
    status, { id: 'missing', action: 'next', args: ['--group', 'missing'] },
    { id: 'last', action: 'report', args: [] },
  ]);
  context.report.issue = 'review-required';
  /** 模擬讀取既有快照時，只有指定組別不存在。 */
  function query(action) {
    if (action === 'next') throw Error('Unknown group: missing');
    if (action === 'status') return { output: { issue: 'review-required' }, code: 1 };
    return { output: '報告', code: 0 };
  }
  assert.equal(batchCommand(args, inspect, query, parseQueryOptions), 2);
  const receipt = JSON.parse(lines[0]);
  assert.equal(receipt.status, 'failed');
  assert.deepEqual(receipt.counts, { total: 3, succeeded: 1, failed: 2 });
  assert.deepEqual(receipt.results.map(row => row.code), [1, 2, 0]);
  assert.equal(receipt.results[0].output.issue, 'review-required');
  assert.equal(receipt.results[0].error, 'review-required');
  assert.match(receipt.results[1].error, /Unknown group: missing/);
  assert.equal(receipt.results[2].output, '報告');
  assert.equal(context.verify.mock.callCount(), 1);
});

test('單筆需重審時批次仍以結束碼 1 回報', t => {
  const { args, context, inspect, lines } = fixture(t);
  context.report.issue = 'plan-changed';
  assert.equal(batchCommand(args, inspect, () => ({ output: context.report, code: 1 }), parseQueryOptions), 1);
  assert.equal(JSON.parse(lines[0]).results[0].error, 'plan-changed');
});

test('在讀取快照前拒絕無效清單、跨輪、重複選項及非一般檔案', t => {
  const { dir, file, manifest, args, inspect, lines } = fixture(t);
  const query = t.mock.fn();
  for (const invalid of [
    null, [], { ...manifest, runId: 'R2' }, { ...manifest, version: 2 },
    { ...manifest, operations: [] }, { ...manifest, operations: {} }, { ...manifest, command: 'init' },
  ]) {
    fs.writeFileSync(file, JSON.stringify(invalid));
    assert.throws(() => batchCommand(args, inspect, query, parseQueryOptions));
  }
  fs.writeFileSync(file, '{');
  assert.throws(() => batchCommand(args, inspect, query, parseQueryOptions), /JSON/);
  fs.writeFileSync(file, JSON.stringify(manifest));
  for (const bad of [
    [...args, '--file', file], [...args, '--dir', dir], [...args, '--run-id=R1'],
    [...args, '--apply'], [...args.slice(0, -1), dir], args.slice(2), ['--dir', dir, '--file', file],
  ]) assert.throws(() => batchCommand(bad, inspect, query, parseQueryOptions));
  assert.equal(inspect.mock.callCount(), 0);
  assert.equal(query.mock.callCount(), 0);
  assert.deepEqual(lines, []);
});

test('末項無效時整份拒絕，禁止寫入、遞迴、動態命令和切換查詢範圍', t => {
  const { file, manifest, args, inspect, lines } = fixture(t);
  const query = t.mock.fn();
  const next = { id: 'ready', action: 'next', args: [] };
  for (const invalid of [
    null, status, { ...next, id: ' ' }, { ...next, args: 'foo' }, { ...next, args: [1] },
    { ...next, shell: 'echo' }, { ...next, runId: 'R2' },
    ...['claim', 'begin-write', 'finish', 'init', 'batch', 'constructor', 'toString', 'run status', 'resume']
      .map(action => ({ ...next, action })),
    ...[['--apply'], ['--dir', 'elsewhere'], ['--run-id=R2'], ['--run-id', 'R1'], ['--file=x'],
      ['--brief', '--brief'], ['--preview'], ['--limit', '0'], ['--', 'claim']].map(args => ({ ...next, args })),
  ]) {
    fs.writeFileSync(file, JSON.stringify({ ...manifest, operations: [status, invalid] }));
    assert.throws(() => batchCommand(args, inspect, query, parseQueryOptions), /2/);
  }
  assert.equal(inspect.mock.callCount(), 0);
  assert.equal(query.mock.callCount(), 0);
  assert.deepEqual(lines, []);
});

test('發表前重新核對快照和共用登記，任一變動均不輸出部分結果', t => {
  const { args, context, dir, inspect, lines } = fixture(t);
  const query = t.mock.fn(() => ({ output: {}, code: 0 }));
  context.verify = () => { throw Error('Run changed during query'); };
  assert.throws(() => batchCommand(args, inspect, query, parseQueryOptions), /Run changed/);
  context.verify = t.mock.fn();
  context.registry = { dir, sequence: 1, previous: '0'.repeat(64) };
  assert.throws(() => batchCommand(args, inspect, query, parseQueryOptions), /Registry changed/);
  assert.equal(query.mock.callCount(), 2);
  assert.deepEqual(lines, []);
});
