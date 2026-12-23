import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { contractExample } from './contract-example.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sendHandoff, receiveHandoff, runEngineeringBatch } from '../scripts/lib/run-handoff.mjs';

const cli = fileURLToPath(new URL('../scripts/bdd.mjs', import.meta.url));
/** 建立只含代碼的兩組派工，不使用真實業務資料。 */
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'batch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const assignment = { ...contractExample('assignment'), runId: 'R', groupId: 'A', scenarios: [],
    approvedPlan: { path: 'approved-plan.json', sha256: 'a'.repeat(64) },
    browser: { tool: null, isolationId: null, chromiumArg: null },
    environment: { uiUrl: null, apiUrl: null, databaseTarget: null, writeAuthorized: false, confirmationBasis: '純工程' },
    resources: [], dataScope: [], engineeringChecks: ['X', 'Y'].map(id => ({ id, path: 'file', action: '測試', expected: '通過', evidence: '原件' })) };
  const file = path.join(dir, 'assignment.json');
  fs.writeFileSync(file, JSON.stringify(assignment));
  const group = { groupId: 'A', attempt: 1, assignmentSha256: createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
    environmentRefs: ['api'], fixtureRefs: [], engineeringChecks: ['X', 'Y'] };
  const other = { ...group, groupId: 'B', fixtureRefs: ['seed'], engineeringChecks: [] };
  const data = { version: 1, runId: 'R', groups: [group, other] };
  const run = (...args) => spawnSync(process.execPath, [cli, 'run', 'handoff', '--dir', dir, '--run-id', 'R', ...args], { encoding: 'utf8' });
  /** 交給正式 CLI 驗證整批。 */
  function batch() {
    const file = path.join(dir, 'input.json');
    fs.writeFileSync(file, JSON.stringify(data));
    return run('--batch', file);
  }
  return { dir, data, run, batch, file };
}

test('批次各組只讀自己的摘要，送出、接收、讀取和正式操作可分段', async t => {
  const { run, batch, file } = fixture(t);
  const sent = batch();
  assert.equal(sent.status, 0, sent.stderr);
  const { tickets } = JSON.parse(sent.stdout);
  assert.equal(tickets.length, 2);
  assert.equal(batch().status, 2);
  const ticket = tickets[0];
  sendHandoff(ticket);
  assert.throws(() => sendHandoff(ticket));
  const summary = receiveHandoff(ticket, file);
  assert.deepEqual(summary.environmentRefs, ['api']);
  assert.deepEqual(summary.fixtureRefs, []);
  assert.ok(!JSON.stringify(summary).includes('seed'));
  const calls = [];
  const result = await runEngineeringBatch(summary, async refs => calls.push(refs), async ids => {
    calls.push(ids);
    return [{ id: 'Y', passed: false }, { id: 'X', passed: true }];
  });
  assert.deepEqual(calls, [['api'], ['X', 'Y']]);
  assert.deepEqual(result.map(r => r.passed), [true, false]);
  await assert.rejects(runEngineeringBatch(summary, () => calls.push('repeat'), () => []), /已使用/);
  assert.equal(calls.length, 2);
  const [a,b] = JSON.parse(run().stdout).groups;
  assert.equal(a.groupId, 'A');
  assert.equal(a.steps.engineering.failed, 1);
  for (const key of ['dispatchToSendMs','sendToReceiveMs','readMs','readToFirstMs']) {
    assert.ok(Number.isFinite(a[key]) && a[key] >= 0);
    assert.equal(b[key], null);
  }
  assert.equal(a.dispatchToFirstMs, a.dispatchToSendMs + a.sendToReceiveMs + a.readMs + a.readToFirstMs);
});

test('準備失敗時不啟動工程程序，保留失敗區間且不洩漏錯誤訊息', async t => {
  const { batch, file, run } = fixture(t);
  const [ticket] = JSON.parse(batch().stdout).tickets;
  assert.throws(() => receiveHandoff(ticket, file));
  sendHandoff(ticket);
  const summary = receiveHandoff(ticket, file);
  let calls = 0;
  await assert.rejects(runEngineeringBatch(summary, () => { throw Error('private-error'); }, () => calls++), /private-error/);
  assert.equal(calls, 0);
  const row = JSON.parse(run().stdout).groups.find(item => item.groupId === 'A');
  assert.equal(row.steps.planning.failed, 1);
  assert.equal(row.firstAt, null);
  for (const name of fs.readdirSync(ticket.workerDir)) {
    assert.doesNotMatch(fs.readFileSync(path.join(ticket.workerDir, name), 'utf8'), /private-error/);
  }
});

test('不可合併有寫入權限或變更順序的工程批次', t => {
  const { batch, data, file } = fixture(t);
  const original = JSON.parse(fs.readFileSync(file));
  for (const [i, mutate] of [(a) => a.environment.writeAuthorized = true, (a) => a.engineeringChecks.reverse()].entries()) {
    const changed = structuredClone(original);
    changed.attempt = i + 1;
    mutate(changed);
    fs.writeFileSync(file, JSON.stringify(changed));
    data.groups = [{ ...data.groups[0], attempt: changed.attempt,
      assignmentSha256: createHash('sha256').update(fs.readFileSync(file)).digest('hex') }];
    const [ticket] = JSON.parse(batch().stdout).tickets;
    sendHandoff(ticket);
    assert.throws(() => receiveHandoff(ticket, file), /純工程/);
  }
});

test('批次先核對全組，拒絕重複、錯輪、非代碼和未列欄位', t => {
  const { dir, batch, data } = fixture(t);
  const original = structuredClone(data);
  for (const change of [
    d => d.groups[1].groupId = 'A', d => d.groups[0].attempt = 0, d => d.runId = 'X',
    d => d.groups[1].secret = 'abc', d => d.groups[0].assignmentSha256 = 'bad',
    d => d.groups[1].environmentRefs = ['../outside'], d => d.groups[0].engineeringChecks.push('X'),
    d => d.groups[0].fixtureRefs = ['db'], d => d.groups = [],
  ]) {
    Object.assign(data, structuredClone(original));
    change(data);
    assert.equal(batch().status, 2);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['assignment.json', 'input.json']);
  }
});

test('核對摘要綁定，拒絕篡改或錯組，未知與缺漏結果不推定成功', async t => {
  const { batch, file, data } = fixture(t);
  const [a,b] = JSON.parse(batch().stdout).tickets;
  sendHandoff(a);
  assert.throws(() => receiveHandoff({ ...a, groupId: 'B' }, file));
  assert.throws(() => receiveHandoff(a, path.join(path.dirname(file), 'input.json')), /原件/);
  let summary = receiveHandoff(a, file);
  assert.throws(() => receiveHandoff(a, file));
  for (const rows of [[], [{ id:'X', passed:true }, { id:'X', passed:true }], [{ id:'X', passed:true }, { id:'Z', passed:true }]]) {
    await assert.rejects(runEngineeringBatch(summary, async () => {}, async () => rows), /結果/);
    const next = JSON.parse(fs.readFileSync(file));
    next.attempt++;
    fs.writeFileSync(file, JSON.stringify(next));
    data.groups = [{ ...data.groups[0], attempt: next.attempt,
      assignmentSha256: createHash('sha256').update(fs.readFileSync(file)).digest('hex') }];
    const [retry] = JSON.parse(batch().stdout).tickets;
    sendHandoff(retry);
    summary = receiveHandoff(retry, file);
  }
  sendHandoff(b);
  fs.appendFileSync(path.join(b.workerDir, 'brief.json'), ' ');
  assert.throws(() => receiveHandoff(b, file));
});
