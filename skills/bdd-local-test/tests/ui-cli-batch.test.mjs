import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { planUiBatch } from '../scripts/lib/ui-cli-batch.mjs';

/** 建立同一頁的三段操作，讓失敗案例可觀察已完成與未執行區段。 */
function task(url = 'http://127.0.0.1:8080/help') {
  return {
    url, version: 'build-1', tenant: 'public',
    batches: [
      { id: 'initial', steps: [{ id: 'title', action: 'visible', selector: 'h1' }] },
      { id: 'expand', steps: [
        { id: 'toggle', action: 'click', selector: 'details#faq > summary' },
        { id: 'answer', action: 'text', selector: '.answer', expected: '答案' },
        { id: 'shown', action: 'visible', selector: '.answer' },
      ] },
      { id: 'collapse', steps: [
        { id: 'toggle', action: 'click', selector: 'details#faq > summary' },
        { id: 'gone', action: 'hidden', selector: '.answer' },
      ] },
    ],
  };
}

/** 僅監聽本次測試取得的本機空埠，文字及版本皆為虛構值，無資料庫。 */
async function localPage(t, change) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push([req.method, req.url]);
    const headers = {
      'content-type': 'text/html; charset=utf-8', 'x-run': 'R1', 'x-build': 'build-1',
      'x-role': 'anonymous', 'x-tenant': 'public',
    };
    const body = '<body data-bdd-role="anonymous"><h1>說明</h1><details id="faq"><summary>問題</summary>' +
      '<p class="answer">答案</p></details><script>fetch("/unsafe", {method:"POST"})</script></body>';
    const output = change?.(req.method, headers, body);
    res.writeHead(output?.status ?? 200, headers);
    res.end(output?.body ?? body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return { requests, spec: task('http://127.0.0.1:' + server.address().port + '/help') };
}

test('預覽僅回傳段數、步數與操作次數，不會接觸目標', async t => {
  const { requests, spec } = await localPage(t);
  const { summary, execute } = planUiBatch(spec, 'R1');
  assert.deepEqual(summary, { batches: 3, steps: 6, clicks: 2 });
  assert.equal(typeof execute, 'function');
  assert.deepEqual(requests, []);
});

test('預覽完整檢查最後一段，拒絕外部目標、任意程式、私有狀態和可能提交的點擊', () => {
  for (const change of [
    s => { s.url = 'http://127.0.0.1:8080/?key=secret'; },
    s => { s.url = 'http://user:secret@127.0.0.1:8080/'; },
    s => { s.url = 'http://127.0.0.1.example:8080/'; },
    s => { s.url = 'http://127.0.0.1:8080/../'; },
    s => { s.url = 'http://127.0.0.1:22/'; },
    s => { s.url = 'file:///secret'; },
    s => { s.session = 'existing'; },
    s => { s.role = 'admin'; },
    s => { s.tenant = ''; },
    s => { s.version = new Array('secret'); },
    s => { s.batches[2].steps[1].action = 'run-code'; },
    s => { s.batches[2].steps[1].selector = '#x >> text=secret'; },
    s => { s.batches[2].steps[1].code = 'secret'; },
    s => { s.batches[2].steps[0].selector = 'button'; },
    s => { s.batches[2].steps[0].selector = 'details#faq > summary, button'; },
    s => { s.batches[2].steps.pop(); },
    s => { s.batches[2].steps[1].id = 'toggle'; },
    s => { s.batches[2].id = 'initial'; },
    s => { s.batches[2] = null; },
  ]) {
    const spec = task();
    change(spec);
    assert.throws(() => planUiBatch(spec, 'R1'), error => /UI/.test(error.message) && !/secret/.test(error.message));
  }
  assert.throws(() => planUiBatch(task(), ''), /UI/);
});

test('以實際服務逐項比對輪次、候選、角色及租戶，拒絕重導、Cookie 和重送', async t => {
  for (const field of ['x-run', 'x-build', 'x-role', 'x-tenant', 'set-cookie', 'location']) {
    const { requests, spec } = await localPage(t, (method, headers) => {
      headers[field] = 'secret';
      if (field === 'location') return { status: 302 };
    });
    const { execute } = planUiBatch(spec, 'R1');
    spec.url = 'http://example.test/';
    const result = await execute();
    assert.equal(result.status, 'blocked');
    assert.ok(result.items.every(row => row.status === 'not-run'));
    assert.doesNotMatch(JSON.stringify(result), /secret|127\.0\.0\.1|答案/);
    assert.equal((await execute()).status, 'blocked');
    assert.deepEqual(requests, [['HEAD', '/help']]);
  }
});

const live = { skip: process.env.BDD_UI_BATCH_LIVE !== '1' };
test('具名 Playwright CLI 支援原生展開與收合，不發送頁面腳本或額外請求', live, async t => {
  const { requests, spec } = await localPage(t);
  const plan = planUiBatch(spec, 'R1');
  spec.batches[1].steps[1].expected = '變動';
  const result = await plan.execute();
  assert.equal(result.status, 'passed', JSON.stringify(result));
  assert.deepEqual(result.items.map(x => x.status), ['passed', 'passed', 'passed']);
  assert.ok(result.items.every(item => item.evidence && item.steps.every(step => step.status === 'passed')));
  assert.doesNotMatch(JSON.stringify(result), /答案|127\.0\.0\.1|\.answer|faq/);
  assert.equal((await plan.execute()).status, 'blocked');
  assert.deepEqual(requests, [['HEAD', '/help'], ['GET', '/help']]);
});

test('具名 Playwright CLI 停在首個錯誤斷言，保留已核實段落及失敗位置', live, async t => {
  const { requests, spec } = await localPage(t);
  spec.batches[1].steps[1].expected = 'secret"); throw Error("secret';
  const result = await planUiBatch(spec, 'R1').execute();
  assert.equal(result.status, 'failed', JSON.stringify(result));
  assert.deepEqual(result.items.map(x => x.status), ['passed', 'failed', 'not-run']);
  assert.deepEqual(result.items[1].steps, [
    { id: 'toggle', status: 'passed' }, { id: 'answer', status: 'failed' }, { id: 'shown', status: 'not-run' },
  ]);
  assert.doesNotMatch(JSON.stringify(result), /secret|答案/);
  assert.deepEqual(requests, [['HEAD', '/help'], ['GET', '/help']]);
});

test('具名 Playwright CLI 再驗文件及 DOM 身分，前置通過也不能忽略漂移', live, async t => {
  for (const fault of ['header', 'dom', 'redirect']) {
    const { requests, spec } = await localPage(t, (method, headers, body) => {
      if (method === 'HEAD') return;
      if (fault === 'dom') return { body: body.replace('anonymous', 'secret') };
      if (fault === 'redirect') {
        headers.location = '/secret';
        return { status: 302 };
      }
      headers['x-tenant'] = 'secret';
    });
    const result = await planUiBatch(spec, 'R1').execute();
    assert.equal(result.status, 'blocked');
    assert.ok(result.items.every(row => row.status !== 'passed'));
    assert.doesNotMatch(JSON.stringify(result), /secret/);
    assert.deepEqual(requests, [['HEAD', '/help'], ['GET', '/help']]);
  }
});
