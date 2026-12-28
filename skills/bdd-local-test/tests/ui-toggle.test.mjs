import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { runUiScenarios } from '../scripts/lib/ui-batch.mjs';
import { maskLocator } from './evidence-mask-fixture.mjs';
import { createUiPreparation, finishUiPreparation, acknowledgeUiAgent } from '../scripts/lib/ui-preparation.mjs';

/** 執行合併腳本的隔離頁面，分別注入儲存、DOM、遮罩及回執錯誤。 */
function fixture(t, fault) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'toggle-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = { session: 'faq', url: 'http://127.0.0.1:5010/faq', version: 'v', tenant: 'public', role: 'anonymous' };
  const ticket = createUiPreparation(root, { runId: 'run', groupId: 'group', attempt: 1, session: 'faq', version: 'v' });
  finishUiPreparation(ticket, 'ready');
  acknowledgeUiAgent(ticket, 'ready');
  fs.mkdirSync(path.join(root, '.bdd/run/evidence'), { recursive: true });
  fs.writeFileSync(path.join(root, '.bdd/config.json'), JSON.stringify({ mask: { selectors: ['.mask'] } }));
  const log = [];
  let opened = false, runs = 0, clicked = false;
  const page = {
    url: () => target.url,
    context: () => ({ pages: () => [1], cookies: () => fault === 'cookie' && clicked ? [{}] : [] }),
    evaluate: () => fault === 'storage' && clicked ? 1 : 0,
    locator(selector) {
      if (selector === 'css=.mask') return maskLocator({ visible: () => fault !== 'mask' });
      return {
        first() { return this; }, filter() { return this; },
        count: () => Number(selector === 'css=.answer' && opened),
        isVisible: () => true,
        waitFor() {}, blur() {},
        elementHandle() {
          return { evaluate: () => fault !== 'swapped', click: () => this.click(), dispose() {} };
        },
        evaluate: () => (fault === 'dom' && clicked || fault === 'between' && runs === 2 ? 'b' : 'a').repeat(64),
        click() {
          if (!opened) log.push('open'); else log.push('restore');
          clicked = true;
          if (!(opened && fault === 'stuck')) opened = !opened;
        },
        innerText: () => opened && fault !== 'assert' ? 'answer' : '',
      };
    },
    screenshot(opts) {
      assert.ok(opened);
      log.push('shot');
      fs.writeFileSync(opts.path, Buffer.from(fault === 'format' ? '00' : '89504e470d0a1a0a00000000', 'hex'));
    },
  };
  const session = {
    name: 'faq',
    async run(cmd, source) {
      assert.equal(cmd, 'run-code');
      if (++runs === 2) assert.ok(fs.existsSync(path.join(root, '.bdd/run/evidence/one.png')));
      const result = await vm.runInNewContext('(' + source + ')')(page);
      return { result: fault === 'receipt' ? '{}' : JSON.stringify(result) };
    },
    close() { log.push('close'); },
  };
  const options = {
    sessionName: 'faq', preparation: ticket, openBlank: () => session, ready: () => target, connect() {},
    localToggle: { scope: '.faq', initialAbsent: '.answer' },
    evidence: { root, visible: 'h1', absent: '.member', verifyHost: () => target,
      options: async id => {
        if (fault === 'prepare' && id === 'two') throw Error('prepare');
        return { filename: '.bdd/run/evidence/' + id + '.png' };
      } },
    scenarios: ['one','two'].map(id => ({ id, batches: [{ id, steps: [
      { id: 'empty', action: 'hidden', selector: '.answer' },
      { id: 'expand', action: 'click', selector: 'button' },
      { id: 'read', action: 'text', selector: '.answer', expected: 'answer' },
    ] }] })),
  };
  return { options, log, count: () => runs };
}

test('每案一次命令，先展開、取證再收合，發布後才操作下一案', async t => {
  const f = fixture(t);
  const rows = await runUiScenarios(f.options);
  assert.equal(f.count(), 2);
  assert.deepEqual(f.log, ['open','shot','restore','open','shot','restore','close']);
  assert.deepEqual(rows.map(row => row.scenarioId), ['one','two']);
  assert.ok(rows.every(row => row.restored && row.baseline === 'a'.repeat(64)));
});

test('局部重設、遮罩、檔案或回執不符時不發布、不重試', async t => {
  for (const fault of ['cookie','storage','dom','stuck','format','receipt','mask','assert','swapped']) {
    const f = fixture(t, fault);
    await assert.rejects(runUiScenarios(f.options), e => e.completed?.length === 0 && (fault !== 'assert' || e.stepId === 'read'));
    assert.equal(f.count(), 1);
    assert.equal(f.log.at(-1), 'close');
    assert.deepEqual(fs.readdirSync(path.join(f.options.evidence.root, '.bdd/run/evidence')), []);
    if (fault === 'assert' || fault === 'mask') assert.ok(!f.log.includes('shot'));
    if (fault === 'swapped') assert.ok(!f.log.includes('restore'));
  }
});

test('案間狀態改變或下案預備失敗不得點擊，仍可取回已發布證據', async t => {
  for (const fault of ['between','prepare']) {
    const f = fixture(t, fault);
    await assert.rejects(runUiScenarios(f.options), e => e.completed?.[0]?.id === 'one');
    assert.equal(f.log.filter(x => x === 'open').length, 1);
    assert.deepEqual(fs.readdirSync(path.join(f.options.evidence.root, '.bdd/run/evidence')), ['one.png']);
  }
});

test('多段、多次點擊、缺核對條件及混合重設均拒絕啟動', async t => {
  for (const change of [
    o => o.scenarios[0].batches.push(o.scenarios[1].batches[0]),
    o => o.scenarios[0].batches[0].steps[0].action = 'click',
    o => o.localToggle.scope = '',
    o => o.inlineChecks = {},
    o => o.reset = () => true,
    o => delete o.evidence,
  ]) {
    const f = fixture(t);
    change(f.options);
    await assert.rejects(runUiScenarios(f.options));
    assert.deepEqual(f.log, []);
  }
});
