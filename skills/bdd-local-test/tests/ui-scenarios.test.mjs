import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createUiPreparation, finishUiPreparation, acknowledgeUiAgent } from '../scripts/lib/ui-preparation.mjs';
import { runUiScenarios } from '../scripts/lib/ui-batch.mjs';

/** 建立兩個獨立匿名情境，記錄工作階段生命週期。 */
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-group-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = { session: 'faq', version: 'v1', role: 'anonymous', tenant: 'public', url: 'http://localhost/faq' };
  const ticket = createUiPreparation(root, { runId: 'run', groupId: 'group', attempt: 1, session: 'faq', version: 'v1' });
  const log = [];
  const session = {
    name: 'faq',
    run() { log.push('run'); return { result: '[{"id":"title","passed":true}]' }; },
    close() { log.push('close'); },
  };
  const options = {
    sessionName: 'faq', preparation: ticket, timeoutMs: 3000,
    openBlank() { log.push('open'); return session; },
    ready() { log.push('ready'); return target; },
    connect() { log.push('connect'); },
    verify() { return target; },
    reset() { log.push('reset'); return true; },
    capture(s, id) { log.push(id); return id + '.png'; },
    scenarios: ['one', 'two'].map(id => ({ id, batches: [
      { id, steps: [{ id: 'title', action: 'visible', selector: 'h1' }] },
    ] })),
  };
  return { options, ticket, target, log };
}

test('環境與代理任一方先就緒均只預開空白頁，兩情境共用一次啟動', async t => {
  for (const [first, last] of [[finishUiPreparation, acknowledgeUiAgent], [acknowledgeUiAgent, finishUiPreparation]]) {
    const { ticket, options, log } = fixture(t);
    first(ticket, 'ready');
    const pending = runUiScenarios(options);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(log, ['open']);
    last(ticket, 'ready');
    const rows = await pending;
    assert.deepEqual(log, ['open','ready','connect','run','one','reset','run','two','close']);
    assert.deepEqual(rows.map(r => r.scenarioId), ['one','two']);
  }
});

test('代理拒絕、偽造或重複回執不能放行，未接手逾時回收', async t => {
  for (const mode of ['blocked','invalid','timeout']) {
    const { ticket, options, log } = fixture(t);
    finishUiPreparation(ticket, 'ready');
    if (mode === 'blocked') {
      acknowledgeUiAgent(ticket, 'blocked');
      assert.throws(() => acknowledgeUiAgent(ticket, 'ready'));
    }
    if (mode === 'invalid') {
      assert.throws(() => acknowledgeUiAgent({ ...ticket, session: 'wrong' }, 'ready'));
      fs.writeFileSync(path.join(ticket.dir, 'agent.json'), '{"status":"ready","nonce":"wrong"}');
    }
    await assert.rejects(runUiScenarios({ ...options, timeoutMs: 30 }));
    assert.deepEqual(log, ['open','close']);
  }
});

test('拒絕身分漂移、未核實的重設並保留前案證據', async t => {
  for (const mode of ['changed','failed','before']) {
    const { ticket, options, log, target } = fixture(t);
    finishUiPreparation(ticket, 'ready');
    acknowledgeUiAgent(ticket, 'ready');
    if (mode === 'before') options.capture = () => { target.tenant = 'other'; return 'one.png'; };
    options.reset = () => {
      log.push('reset');
      if (mode === 'changed') target.role = 'admin';
      return mode !== 'failed';
    };
    await assert.rejects(runUiScenarios(options), e => e.completed.length === 1 && e.completed[0].scenarioId === 'one');
    assert.equal(log.filter(v => v === 'run').length, 1);
    assert.equal(log.includes('reset'), mode !== 'before');
    assert.equal(log.at(-1), 'close');
  }
});

test('同一票據不可二次啟動，單案內的多段不重設', async t => {
  const { ticket, options, log } = fixture(t);
  finishUiPreparation(ticket, 'ready');
  acknowledgeUiAgent(ticket, 'ready');
  options.scenarios[0].batches.push({ ...options.scenarios[0].batches[0], id: 'detail' });
  const pending = runUiScenarios(options);
  await assert.rejects(runUiScenarios(options), { code: 'EEXIST' });
  const rows = await pending;
  assert.deepEqual(rows.map(row => row.scenarioId), ['one','one','two']);
  assert.equal(log.filter(event => event === 'reset').length, 1);
  assert.equal(log.filter(event => event === 'open').length, 1);
});

test('環境回執不能代替代理回執，代理拒絕無須等待建置完成', async t => {
  for (const copy of [true, false]) {
    const { ticket, options, log } = fixture(t);
    if (copy) {
      finishUiPreparation(ticket, 'ready');
      fs.copyFileSync(path.join(ticket.dir, 'finished.json'), path.join(ticket.dir, 'agent.json'));
    } else acknowledgeUiAgent(ticket, 'blocked');
    await assert.rejects(runUiScenarios(options), copy ? /回執不符/ : /前置阻塞/);
    assert.deepEqual(log, ['open','close']);
  }
});

test('重用只接受匿名、獨立識別碼、有效票據與重設回呼', async t => {
  const { ticket, options, log, target } = fixture(t);
  for (const change of [{ preparation: undefined }, { reset: undefined }, { scenarios: [] },
    { scenarios: [options.scenarios[0],options.scenarios[0]] },
    { scenarios: [options.scenarios[0],{ ...options.scenarios[0], id: 'other' }] }]) {
    await assert.rejects(runUiScenarios({ ...options, ...change }));
  }
  assert.deepEqual(log, []);
  finishUiPreparation(ticket, 'ready');
  acknowledgeUiAgent(ticket, 'ready');
  target.role = 'member';
  await assert.rejects(runUiScenarios(options));
  assert.deepEqual(log, ['open','ready','close']);
});

test('合併取證不接受雙重設定，實際主機版本漂移時不截圖', async t => {
  const { ticket, options, log, target } = fixture(t);
  const evidence = {
    root: ticket.dir, visible: 'h1', absent: '.user',
    options: () => ({ filename: '.bdd/run/evidence/one.png' }),
    verifyHost: () => ({ ...target, version: 'other' }),
  };
  await assert.rejects(runUiScenarios({ ...options, evidence }), /合併取證/);
  delete options.capture;
  await assert.rejects(runUiScenarios({ ...options, evidence: { ...evidence, absent: '' } }), /合併取證/);
  assert.deepEqual(log, []);
  fs.mkdirSync(path.join(ticket.dir, '.bdd/run/evidence'), { recursive: true });
  fs.writeFileSync(path.join(ticket.dir, '.bdd/config.json'), JSON.stringify({ mask: { selectors: ['.mask'] } }));
  finishUiPreparation(ticket, 'ready');
  acknowledgeUiAgent(ticket, 'ready');
  await assert.rejects(runUiScenarios({ ...options, evidence }), /目標或身分已改變/);
  assert.deepEqual(log, ['open','ready','connect','run','close']);
});
