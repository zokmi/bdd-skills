import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createUiPreparation, finishUiPreparation, acknowledgeUiAgent, waitForUiPreparation } from '../scripts/lib/ui-preparation.mjs';
import { EventEmitter } from 'node:events';
import { runDaily } from '../scripts/lib/daily-run.mjs';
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

test('環境先就緒時以目錄事件喚醒，無關事件未放行，確認代理原件並釋放監聽', async t => {
  const {dir,ticket}=fixture(t);
  const watcher=new EventEmitter();
  let closed=0;
  watcher.close=()=>closed++;
  t.mock.method(fs,'watch',()=>watcher);
  finishUiPreparation(ticket,'ready');
  let done=false;
  const pending=runDaily({dir,runId:ticket.runId},async()=>{
    await waitForUiPreparation(ticket,2000,undefined,true);
    done=true;
  });
  watcher.emit('change','rename','other.tmp');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(done,false);
  acknowledgeUiAgent(ticket,'ready');
  watcher.emit('change','rename','agent.json');
  const {profile}=await pending;
  assert.equal(closed,1);
  assert.ok(Number.isFinite(profile.agentReceiptMs));
});

test('無監聽或漏通知仍定期檢查，監聽錯誤及取消都會清理', async t => {
  const {ticket}=fixture(t);
  const watcher=new EventEmitter();
  let closed=0;
  watcher.close=()=>closed++;
  t.mock.method(fs,'watch',()=>watcher);
  const controller=new AbortController();
  const task=waitForUiPreparation(ticket,2000,controller.signal,true);
  controller.abort();
  await assert.rejects(task,{name:'AbortError'});
  assert.equal(closed,1);
  const pending=waitForUiPreparation(ticket,2000,undefined,true);
  watcher.emit('error',Error('unavailable'));
  finishUiPreparation(ticket,'ready');
  acknowledgeUiAgent(ticket,'blocked');
  await assert.rejects(pending,/阻塞/);
  assert.equal(closed,2);
});

test('無法建立檔案監聽時退回輪詢，回執到齊才放行',async t=>{
  const {ticket}=fixture(t);
  t.mock.method(fs,'watch',()=>{throw Error('unsupported');});
  const task=waitForUiPreparation(ticket,2000,undefined,true);
  acknowledgeUiAgent(ticket,'ready');
  finishUiPreparation(ticket,'ready');
  assert.deepEqual(await task,{status:'ready'});
});

test('建立監聽的空檔收到兩份回執仍會核對，替換票據時停止',async t=>{
  for(const change of [false,true]){
    const {ticket}=fixture(t);
    const watcher=new EventEmitter();
    watcher.close=()=>{};
    const mock=t.mock.method(fs,'watch',()=>{
      finishUiPreparation(ticket,'ready');
      acknowledgeUiAgent(ticket,'ready');
      if(change) fs.writeFileSync(path.join(ticket.dir,'start.json'),JSON.stringify({...ticket,attempt:2}));
      return watcher;
    });
    const task=waitForUiPreparation(ticket,2000,undefined,true);
    if(change) await assert.rejects(task,/身分不符/);
    else assert.deepEqual(await task,{status:'ready'});
    mock.mock.restore();
  }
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
