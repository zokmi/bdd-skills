import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import vm from 'node:vm';
import { buildCliSnippet } from '../scripts/lib/routing.mjs';
import { createUiActions, buildUiSnippet } from '../scripts/ui-actions.mjs';

/** 在獨立 VM 安裝正式轉送片段，記錄發送、放行與清理次序。 */
async function fixture() {
  const log = [];
  const page = new EventEmitter();
  const ctx = {
    route: async (_, handler) => { ctx.handler = handler; },
    request: { fetch: async () => {
      log.push('fetch');
      return { dispose: async () => log.push('dispose') };
    } },
  };
  page.context = () => ctx;
  await vm.runInNewContext(buildCliSnippet({ ip: '127.0.0.3', apiPorts: [82] }), { URL })(page);
  const send = async (path = '/save', status = 200) => {
    const req = { url: () => 'http://localhost:82' + path, method: () => 'POST',
      headers: () => ({}), postDataBuffer: () => null, frame: () => ({ page: () => page }) };
    page.emit('request', req);
    await ctx.handler({ request: () => req, abort: async () => log.push('abort'),
      fulfill: async () => {
        log.push('fulfill');
        page.emit('response', { request: () => req, status: () => status });
      } });
  };
  return { page, log, send };
}

const match = req => req.method() === 'POST' && req.url().endsWith('/save');

test('共因只停相依列，復跑保留先前證據、失敗與計時', async () => {
  const { createRowRunner } = await import('../scripts/ui-actions.mjs');
  const plan = [{ id: 'A', requires: ['menu'] }, { id: 'B', requires: ['menu'] },
    { id: 'C' }, { id: 'D' }];
  const calls = [];
  const runner = createRowRunner(plan, async (id, attempt) => {
    calls.push([id, attempt]);
    if (id === 'A' && attempt === 1) return { status: 'blocked', blockedBy: 'menu' };
    return { status: id === 'C' ? 'failed' : 'passed' };
  });
  const first = await runner.run();
  assert.deepEqual(calls, [['A', 1], ['C', 1], ['D', 1]]);
  assert.equal(first.rows[1].status, 'not-run');
  assert.equal(first.rows[1].blockedBy, 'menu');
  const next = await runner.resume(['A']);
  assert.deepEqual(calls.slice(3), [['A', 2], ['B', 1]]);
  assert.deepEqual(next.rows.map(r => r.status), ['passed', 'passed', 'failed', 'passed']);
  assert.equal(first.rows[0].status, 'blocked');
  assert.equal(next.attempts.length, 5);
  assert.ok(next.elapsedMs >= first.elapsedMs && next.attempts.every(r => r.elapsedMs >= 0));
  await assert.rejects(runner.resume(['C']));
  await assert.rejects(runner.run());
});

test('寫入不明或拋錯時停止排程，不自動重送或洩漏錯誤', async () => {
  const { createRowRunner } = await import('../scripts/ui-actions.mjs');
  const plan = [{ id: 'one' }, { id: 'two' }];
  for (const action of [async () => { throw Error('private'); }, async () => ({ status: 'unknown' }),
    async () => ({ status: 'blocked', blockedBy: 'other' })]) {
    const runner = createRowRunner(plan, action);
    const report = await runner.run();
    assert.deepEqual(report.rows.map(r => r.status), ['unknown', 'not-run']);
    assert.doesNotMatch(JSON.stringify(report), /private/);
    await assert.rejects(runner.resume(['one']));
  }
  assert.throws(() => createRowRunner([plan[0], plan[0]], async () => {}));
});

test('代表列仍受阻時不放行後續相依列，單列阻塞不影響其他列', async () => {
  const { createRowRunner } = await import('../scripts/ui-actions.mjs');
  const runner = createRowRunner([{ id: 'one', requires: ['view'] }, { id: 'two', requires: ['view'] },
    { id: 'three' }, { id: 'four' }], async id => {
    if (id === 'one') return { status: 'blocked', blockedBy: 'view' };
    return { status: id === 'three' ? 'blocked' : 'passed' };
  });
  await assert.rejects(runner.resume(['one']));
  const first = runner.run();
  await assert.rejects(runner.run());
  await first;
  const again = await runner.resume(['one']);
  assert.deepEqual(again.rows.map(row => row.status), ['blocked', 'not-run', 'blocked', 'passed']);
  assert.deepEqual(again.rows.map(row => row.attempt), [2, 0, 1, 1]);
});

test('一般表單儲存後重開並核對，拒絕殘留訊號和非成功回應', async () => {
  const { page, send } = await fixture();
  const ui = createUiActions(page);
  let state = 'edit', writes = 0, opens = 0, status = 200;
  const signal = name => ({ isVisible: async () => state === name,
    waitFor: async () => assert.equal(state, name) });
  const form = {
    rows: [{ locator: { fill: async () => {}, inputValue: async () => 'ok' }, value: 'ok' }],
    save: { click: async () => { writes++; state = 'saved'; await send('/save', status); } },
    match, saved: signal('saved'), loaded: signal('loaded'),
    reopen: { click: async () => { opens++; state = 'loaded'; } },
  };
  assert.equal((await ui.saveAndReopen(form)).verified, 1);
  state = 'edit';
  status = 409;
  await assert.rejects(ui.saveAndReopen(form), /409/);
  await assert.rejects(ui.saveAndReopen(form), /已存在/);
  assert.equal(writes, 2);
  assert.equal(opens, 1);
});

test('缺少 slot 支援時不執行延遲操作，重複命中時不採納', async () => {
  const { page, send } = await fixture();
  const ui = createUiActions(page);
  const button = { click: () => Promise.all([send(), send()]) };
  await assert.rejects(ui.clickAndWait(button, match), /重複命中/);
  let clicks = 0;
  const plain = createUiActions({ context: () => ({}) });
  await assert.rejects(plain.clickAndWait({ click: () => clicks++ }, match, { beforeRelease: button }), /slot/);
  assert.equal(clicks, 0);
});

test('CLI 片段共用真實轉送，第二次操作後才放行，無重送', async () => {
  const { page, log, send } = await fixture();
  let pending;
  page.first = { click: async () => { pending = send(); } };
  page.next = { click: async () => log.push('next') };
  const source = buildUiSnippet(async (page, ui) =>
    ui.clickAndWait(page.first, r => r.url().endsWith('/save'), { beforeRelease: page.next }));
  const result = await vm.runInNewContext(source, { setTimeout, clearTimeout })(page);
  await pending;
  assert.equal(result.status, 200);
  assert.deepEqual(log, ['fetch', 'next', 'fulfill', 'dispose']);
  assert.deepEqual(page.eventNames(), []);
});

test('遮罩擋住點擊仍須釋放回應，不影響下一列或洩漏輸入', async () => {
  const { page, log, send } = await fixture();
  const ui = createUiActions(page);
  let pending;
  await assert.rejects(ui.clickAndWait({ click: async () => { pending = send(); } }, match,
    { beforeRelease: { click: async () => { throw Error('private'); } } }), /第二次操作/);
  await pending;
  assert.deepEqual(log, ['fetch', 'fulfill', 'dispose']);
  const result = await ui.clickAndWait({ click: () => send('/save', 409) }, match);
  assert.equal(result.status, 409);
  assert.deepEqual(page.eventNames(), []);
});

test('忽略無關請求，逾時不重點，拒絕非同步比對', async () => {
  const { page, log, send } = await fixture();
  const ui = createUiActions(page);
  await assert.rejects(ui.clickAndWait({ click: () => send('/other') }, match, { timeout: 25 }), /逾時/);
  assert.equal(log.filter(v => v === 'fetch').length, 1);
  await assert.rejects(ui.clickAndWait({ click: () => send() }, async () => true), /比對/);
  assert.deepEqual(page.eventNames(), []);
});

test('選項缺失時整份表單不填，重開比對不回傳欄位值', async () => {
  const ui = createUiActions({});
  let value = '';
  const field = { fill: async v => { value = v; }, inputValue: async () => value };
  const select = { evaluate: async () => false, inputValue: async () => '', selectOption: async () => {} };
  const fields = [{ locator: field, value: 'private' }];
  await assert.rejects(ui.fill([...fields, { locator: select, value: 'X', type: 'select' }]), /欄位 2/);
  assert.equal(value, '');
  await ui.fill(fields);
  await ui.verify(fields);
  value = 'other';
  await assert.rejects(ui.verify(fields), { message: '欄位 1 核對失敗' });
});

test('請求失敗或繞過轉送時拒絕採用，清除事件與暫留', async () => {
  const { page } = await fixture();
  const ui = createUiActions(page);
  const req = { url: () => 'http://localhost:82/save', method: () => 'POST' };
  const holds = page.context()[Symbol.for('bdd-local-test.slot-routes')].current.holds;
  for (const failed of [true, false]) {
    const button = { click: async () => {
      page.emit('request', req);
      if (failed) page.emit('requestfailed', req);
      else page.emit('response', { request: () => req, status: () => 200 });
    } };
    await assert.rejects(ui.clickAndWait(button, match, { beforeRelease: button }),
      failed ? /請求失敗/ : /未經暫留/);
    assert.equal(holds.has(req), false);
    assert.deepEqual(page.eventNames(), []);
  }
});
