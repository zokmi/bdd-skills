import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createUiPreparation, finishUiPreparation, waitForUiPreparation } from '../scripts/lib/ui-preparation.mjs';
import { runUiBatches } from '../scripts/lib/ui-batch.mjs';

/** 每個測試使用新的私有準備目錄。 */
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-pre-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scope = { runId: 'R1', groupId: 'faq', attempt: 1, session: 'faq-a', version: 'v1' };
  return { dir, scope, ticket: createUiPreparation(dir, scope) };
}

test('代理可先等待或稍後接續，不得以同輪舊回執覆蓋結果', async t => {
  const { dir, scope, ticket } = fixture(t);
  const pending = waitForUiPreparation(ticket, 2000);
  finishUiPreparation(ticket, 'ready');
  assert.equal((await pending).status, 'ready');
  assert.equal((await waitForUiPreparation(ticket)).status, 'ready');
  assert.throws(() => finishUiPreparation(ticket, 'blocked'));
  assert.throws(() => createUiPreparation(dir, scope));
});

test('空白頁開啟失敗立即取消票據等候，不再呼叫就緒核實', async t => {
  const { ticket } = fixture(t);
  let checks = 0;
  const pending = assert.rejects(runUiBatches({
    sessionName: ticket.session, preparation: ticket, timeoutMs: 5000,
    openBlank() { throw Error('open failed'); },
    ready() { checks++; }, connect() {}, verify() {}, capture() {},
    batches: [{ id: 'faq', steps: [{ id: 'title', action: 'visible', selector: 'h1' }] }],
  }), /open failed/);
  await new Promise(resolve => setImmediate(resolve));
  finishUiPreparation(ticket, 'ready');
  await pending;
  assert.equal(checks, 0);
});

test('版本、組別、次數、工作階段錯誤及逾時均不放行', async t => {
  const { ticket } = fixture(t);
  await assert.rejects(waitForUiPreparation(ticket, 10), /逾時/);
  finishUiPreparation(ticket, 'ready');
  for (const change of [{ version: 'v2' }, { session: 'other' }, { attempt: 2 }, { groupId: 'B' }, { runId: 'R2' }, { nonce: 'wrong' }]) {
    await assert.rejects(waitForUiPreparation({ ...ticket, ...change }));
  }
});

test('預啟動只開空白頁，未放行不核實，版本漂移不導覽', async t => {
  const { ticket } = fixture(t);
  const log = [];
  const worker = runUiBatches({
    sessionName: ticket.session, preparation: ticket, timeoutMs: 2000,
    openBlank(name) { log.push('blank'); return { name, close: () => log.push('close') }; },
    ready() { log.push('verify'); return { url: 'http://localhost/', session: ticket.session, version: 'different', role: 'anon', tenant: 'local' }; },
    connect: () => log.push('connect'), verify: () => {}, capture: () => {},
    batches: [{ id: 'a', steps: [{ id: 'a', action: 'visible', selector: 'h1' }] }],
  });
  assert.deepEqual(log, ['blank']);
  finishUiPreparation(ticket, 'ready');
  await assert.rejects(worker, /前置核對/);
  assert.deepEqual(log, ['blank','verify','close']);
});

test('準備失敗停止等待，拒絕額外欄位與偽造的完成訊號', async t => {
  const { ticket, scope, dir } = fixture(t);
  assert.throws(() => createUiPreparation(dir, { ...scope, groupId: 'G', password: 'no' }));
  assert.throws(() => finishUiPreparation(ticket, 'unknown'));
  finishUiPreparation(ticket, 'blocked');
  await assert.rejects(waitForUiPreparation(ticket), /阻塞/);
  fs.writeFileSync(path.join(ticket.dir, 'finished.json'), JSON.stringify({ status: 'ready' }));
  await assert.rejects(waitForUiPreparation(ticket));
});
