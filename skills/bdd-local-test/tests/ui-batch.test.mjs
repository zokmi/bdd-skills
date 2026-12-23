import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { runUiBatches } from '../scripts/lib/ui-batch.mjs';

/** 模擬具名瀏覽器與實際 run-code 回執，確認步驟順序及中止位置。 */
function fixture() {
  const events = [];
  const target = { url: 'http://127.0.0.1:8000/faq', session: 'ui-A', version: 'abc', role: 'anonymous', tenant: 'test' };
  let current = 'about:blank';
  let expanded = false;
  const page = {
    url: () => current,
    locator(selector) {
      return {
        async waitFor({ state }) {
          events.push(state);
          if (selector === 'css=.answer') assert.equal(state, expanded ? 'visible' : 'hidden');
        },
        async click() { events.push('click'); expanded = !expanded; },
        async innerText() { return '答案'; },
      };
    },
  };
  const session = {
    name: target.session,
    async close() { events.push('close'); },
    async run(command, code) {
      assert.equal(command, 'run-code');
      events.push('run');
      const execute = vm.runInNewContext('(' + code + ')');
      return { result: JSON.stringify(await execute(page)) };
    },
  };
  const options = {
    sessionName: target.session,
    async openBlank() { events.push('open'); return session; },
    async ready() { events.push('ready'); return { ...target }; },
    async connect() { events.push('connect'); current = target.url; },
    async verify() { events.push('verify'); return { ...target }; },
    async capture(_, id) { events.push('capture-' + id); return id + '.png'; },
    batches: [
      { id: 'expand', steps: [
        { id: 'open', action: 'click', selector: 'button' },
        { id: 'text', action: 'text', selector: '.answer', expected: '答案' },
      ] },
      { id: 'collapse', steps: [
        { id: 'close', action: 'click', selector: 'button' },
        { id: 'gone', action: 'hidden', selector: '.answer' },
      ] },
    ],
  };
  return { options, events, target, session, page };
}

test('空白啟動與準備重疊，核實後才操作，每段一次 CLI 並共用 session', async () => {
  const { options, events } = fixture();
  const ready = options.ready;
  let release;
  const barrier = new Promise(resolve => { release = resolve; });
  options.ready = async () => { await barrier; return ready(); };
  const pending = runUiBatches(options);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ['open']);
  release();
  const result = await pending;
  assert.equal(result.length, 2);
  assert.deepEqual(result.map(row => row.evidence), ['expand.png','collapse.png']);
  assert.deepEqual(result[0].steps.map(step => step.id), ['open','text']);
  assert.equal(events.filter(x => x === 'run').length, 2);
  assert.ok(events.indexOf('connect') > events.indexOf('ready'));
  assert.equal(events.at(-1), 'close');
});

test('預備失敗時回收空白視窗且不導覽，工作階段或身分不符不點擊', async () => {
  for (const change of [
    f => f.options.ready = () => { throw Error('blocked'); },
    f => f.session.name = 'different',
    f => f.options.verify = () => ({ ...f.target, tenant: 'other' }),
    f => f.options.verify = () => ({ ...f.target, version: 'changed' }),
    f => f.page.url = () => 'https://example.org/',
  ]) {
    const f = fixture();
    change(f);
    await assert.rejects(runUiBatches(f.options));
    assert.ok(!f.events.includes('click'));
    assert.equal(f.events.at(-1), 'close');
    if (!f.events.includes('ready')) assert.ok(!f.events.includes('connect'));
  }
});

test('失敗保留已完成步驟，不執行後段且不回傳畫面內容', async () => {
  const { options, events } = fixture();
  options.batches[0].steps[1].expected = 'private';
  await assert.rejects(runUiBatches(options), error => {
    assert.equal(error.stepId, 'text');
    assert.deepEqual(error.steps.map(r => r.passed), [true, false]);
    assert.doesNotMatch(JSON.stringify(error), /private|答案/);
    return true;
  });
  assert.equal(events.filter(x => x === 'click').length, 1);
  assert.ok(!events.includes('capture-expand'));
});

test('重複 ID、任意程式、無斷言或多餘欄位在開啟前拒絕', async () => {
  for (const change of [
    b => b[1].id = 'expand', b => b[0].steps[1].id = 'open',
    b => b[0].steps[0].action = 'eval', b => b[0].steps.pop(),
    b => b[0].steps[0].code = 'secret',
  ]) {
    const { options, events } = fixture();
    change(options.batches);
    await assert.rejects(runUiBatches(options));
    assert.deepEqual(events, []);
  }
});

test('拒收短缺回執，留證失敗不重跑', async () => {
  const f = fixture();
  f.session.run = async () => ({ result: '[]' });
  await assert.rejects(runUiBatches(f.options));
  assert.ok(!f.events.includes('capture-expand'));
  const second = fixture();
  second.options.capture = async () => { throw Error('capture'); };
  await assert.rejects(runUiBatches(second.options), /capture/);
  assert.equal(second.events.filter(x => x === 'click').length, 1);
  assert.equal(second.events.at(-1), 'close');
});

test('清理失敗仍保留全部已留證段及操作失敗位置', async () => {
  for (const failStep of [false, true]) {
    const { options, session } = fixture();
    session.close = () => { throw Object.freeze(Error('cleanup')); };
    if (failStep) options.batches[1].steps[1].action = 'visible';
    await assert.rejects(runUiBatches(options), error => {
      assert.equal(error.completed.length, failStep ? 1 : 2);
      assert.equal(error.completed[0].evidence, 'expand.png');
      if (failStep) {
        assert.ok(error instanceof AggregateError);
        assert.equal(error.batchId, 'collapse');
        assert.equal(error.stepId, 'gone');
        assert.equal(error.steps[1].passed, false);
      } else assert.match(error.message, /cleanup/);
      return true;
    });
  }
});

test('前段留證後角色漂移立即停止，保留已完成回執', async () => {
  const { options, target, events } = fixture();
  let count = 0;
  options.verify = () => ({ ...target, role: ++count === 3 ? 'member' : target.role });
  await assert.rejects(runUiBatches(options), error => {
    assert.equal(error.completed.length, 1);
    assert.equal(error.completed[0].evidence, 'expand.png');
    return true;
  });
  assert.equal(events.filter(s => s === 'run').length, 1);
  assert.equal(events.at(-1), 'close');
});

test('拒絕不可信網址及錯序回執，例外保留清理失敗資訊', async () => {
  const f = fixture();
  f.target.url = 'http://user:password@localhost/faq';
  await assert.rejects(runUiBatches(f.options), /固定頁面/);
  assert.ok(!f.events.includes('connect'));
  const g = fixture();
  g.session.run = async () => ({ result: '[{"id":"wrong","passed":true}]' });
  g.session.close = () => { throw Error('cleanup'); };
  await assert.rejects(runUiBatches(g.options), error => error instanceof AggregateError && error.errors.length === 2);
});
