import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { runUiScenarios } from '../scripts/lib/ui-batch.mjs';
import { maskLocator } from './evidence-mask-fixture.mjs';
import { createUiPreparation, finishUiPreparation, acknowledgeUiAgent } from '../scripts/lib/ui-preparation.mjs';

/** 在隔離的假頁面執行實際產生的命令，記錄重設、點擊及取證。 */
function fixture(t, mode = 'ok') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-inline-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = { session: 'faq', url: 'http://127.0.0.1:5010/faq', version: 'v1', tenant: 'public', role: 'anonymous' };
  const ticket = createUiPreparation(root, { runId: 'run', groupId: 'faq', attempt: 1, session: 'faq', version: 'v1' });
  finishUiPreparation(ticket, 'ready');
  acknowledgeUiAgent(ticket, 'ready');
  fs.mkdirSync(path.join(root, '.bdd/run/evidence'), { recursive: true });
  fs.writeFileSync(path.join(root, '.bdd/config.json'), JSON.stringify({ mask: { selectors: ['.user'] } }));
  const log = [];
  let reset = false, taken = false, restoredLate = false;
  const page = {
    url: () => mode === 'wrong' ? target.url + '/other' : target.url,
    context: () => ({
      pages: () => mode === 'extra' ? [1,2] : [1],
      cookies: () => mode === 'cookies' ? [{}] : [],
    }),
    evaluate: async () => {
      await Promise.resolve();
      if (mode === 'late' && reset) restoredLate = true;
      return mode === 'storage' ? 1 : 0;
    },
    locator(selector) {
      if (selector === 'css=.user') return maskLocator({ visible: () => mode !== 'hidden' });
      return {
        isVisible() { return mode !== 'hidden'; },
        count() {
          if (selector === 'css=.member') return Number(mode === 'member' || (mode === 'after' && reset));
          return Number(selector === 'css=.open' && (restoredLate || mode === 'initial' || (mode === 'dirty' && reset)));
        },
        waitFor() {}, click() { log.push('click'); },
        first() { return this; }, filter() { return this; },
      };
    },
    reload() {
      log.push('reload');
      reset = true;
      return { ok: () => mode !== 'http', url: () => target.url, request: () => ({ redirectedFrom: () => mode === 'redirect' ? {} : null }),
        headers: () => ({ 'x-run': mode === 'missing' ? undefined : 'slot', 'x-build': mode === 'version' ? 'other' : 'rev' }),
        serverAddr: () => ({ ipAddress: mode === 'ip' ? '127.0.0.2' : '127.0.0.1' }) };
    },
    screenshot(opts) {
      taken = true;
      log.push('image');
      fs.writeFileSync(opts.path, Buffer.from('89504e470d0a1a0a00000000', 'hex'));
    },
  };
  const session = {
    name: 'faq',
    async run(command, source) {
      assert.equal(command, 'run-code');
      log.push('run');
      const value = await vm.runInNewContext('(' + source + ')')(page);
      if (mode==='receipt' && value?.receipt) value.receipt.token='wrong';
      if (mode==='steps' && value?.steps) value.steps.pop();
      return { result: JSON.stringify(value) };
    },
    close() { log.push('close'); },
  };
  const options = {
    sessionName: 'faq', preparation: ticket, ready: () => ({ ...target }), openBlank: () => session, connect() {},
    inlineChecks: { initialAbsent: '.open', verifyReload(s, receipt, id) {
      return s === session && id === 'two' && receipt.run === 'slot' && receipt.build === 'rev' && receipt.ip === '127.0.0.1';
    } },
    evidence: { root, visible: 'h1', absent: '.member', options: id => ({ filename: '.bdd/run/evidence/' + id + '.png' }),
      verifyHost: () => ({ ...target, version: mode === 'host' && taken ? 'wrong' : 'v1' }) },
    scenarios: ['one','two'].map(id => ({ id, batches: [{ id, steps: [
      { id: 'click', action: 'click', selector: 'button' }, { id: 'title', action: 'visible', selector: 'h1' },
    ] }] })),
  };
  return { options, log };
}

test('合併唯讀斷言與取證，每案各一命令且重載另核對，點擊仍分開', async t=>{
  for(const click of [true,false]){
    const {options,log}=fixture(t);
    options.evidence.combine=true;
    if(!click)for(const s of options.scenarios)s.batches[0].steps.shift();
    const result=await runUiScenarios(options);
    assert.equal(log.filter(x=>x==='run').length,click?5:3);
    assert.equal(log.filter(x=>x==='image').length,2);
    for(const row of result){
      assert.equal(row.steps.length,click?2:1);
      assert.ok(row.evidence.timing.shotMs>=0 && row.evidence.timing.commandMs>=0);
    }
  }
});

test('合併命令缺步驟、錯置取證回執或宿主漂移不得發布或重送',async t=>{
  for(const fault of ['receipt','steps','host']){
    const {options,log}=fixture(t,fault);
    options.evidence.combine=true;
    for(const s of options.scenarios)s.batches[0].steps.shift();
    await assert.rejects(runUiScenarios(options),e=>e.completed.length===0);
    assert.equal(log.filter(x=>x==='run').length,1);
    assert.deepEqual(fs.readdirSync(path.join(options.evidence.root,'.bdd/run/evidence')),[]);
  }
});

test('案內多段只在換案重設', async t => {
  const { options, log } = fixture(t);
  options.scenarios[0].batches.push({ ...options.scenarios[0].batches[0], id: 'detail' });
  const result = await runUiScenarios(options);
  assert.deepEqual(result.map(row => row.id), ['one','detail','two']);
  assert.equal(log.filter(e => e === 'run').length, 7);
  assert.equal(log.filter(e => e === 'reload').length, 1);
  assert.equal(log.at(-1), 'close');
});

test('頁面、登入、額外分頁與標題不符時不執行點擊', async t => {
  for (const mode of ['wrong','member','extra','hidden','initial']) {
    const { options, log } = fixture(t, mode);
    await assert.rejects(runUiScenarios(options), e => e.completed?.length === 0);
    assert.deepEqual(log, ['run','close']);
  }
});

test('儲存核對期間延遲恢復展開狀態時不能進入下一案', async t => {
  const { options, log } = fixture(t, 'late');
  await assert.rejects(runUiScenarios(options), e => e.completed?.length === 1);
  assert.equal(log.filter(e => e === 'click').length, 1);
  assert.equal(log.filter(e => e === 'image').length, 1);
});

test('殘留儲存、重載異常及版本漂移保留前案，不執行下一案', async t => {
  for (const mode of ['cookies','storage','dirty','http','version','ip','after','redirect','missing']) {
    const { options, log } = fixture(t, mode);
    await assert.rejects(runUiScenarios(options), e => e.completed?.[0]?.scenarioId === 'one');
    assert.equal(log.filter(e => e === 'click').length, 1);
    assert.equal(log.filter(e => e === 'image').length, 1);
    if (['cookies','storage'].includes(mode)) assert.ok(!log.includes('reload'));
    assert.equal(log.at(-1), 'close');
  }
});

test('不能混用自訂核對或漏掉宿主與重載核對', async t => {
  const { options, log } = fixture(t);
  for (const change of [{ verify() {} }, { reset() {} }, { evidence: undefined }, { inlineChecks: {} },
    { inlineChecks: { ...options.inlineChecks, initialAbsent: '' } }]) {
    await assert.rejects(runUiScenarios({ ...options, ...change }));
  }
  assert.deepEqual(log, []);
});

test('發布前宿主漂移拒絕留證', async t => {
  const { options, log } = fixture(t, 'host');
  await assert.rejects(runUiScenarios(options), e => e.completed?.length === 0);
  assert.ok(!fs.existsSync(path.join(options.evidence.root, '.bdd/run/evidence/one.png')));
  assert.equal(log.at(-1), 'close');
});

test('非本機端點不得導覽，重載回呼沒有明確放行不得接續', async t => {
  const remote = fixture(t);
  const ready = remote.options.ready;
  remote.options.ready = () => ({ ...ready(), url: 'https://example.org/faq' });
  await assert.rejects(runUiScenarios(remote.options), /本機/);
  assert.deepEqual(remote.log, ['close']);
  const local = fixture(t);
  local.options.inlineChecks.verifyReload = () => undefined;
  await assert.rejects(runUiScenarios(local.options), /未確認/);
  assert.equal(local.log.filter(x => x === 'click').length, 1);
});
