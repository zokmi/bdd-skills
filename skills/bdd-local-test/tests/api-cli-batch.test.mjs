import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import test from 'node:test';
import { planApiBatch } from '../scripts/lib/api-cli-batch.mjs';

const health = { path: '/health', status: 200 };

/** 在獨立 slot 的隨機埠收集真實請求，測試結束即釋放監聽。 */
async function listen(t, respond) {
  const calls = [];
  const server = http.createServer((req, res) => {
    calls.push({ method: req.method, path: req.url, auth: req.headers.authorization, port: req.socket.remotePort });
    respond(req, res);
  });
  server.listen(0, '127.0.0.4');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { target: 'http://127.0.0.4:' + server.address().port, calls };
}

test('只在執行時依序 GET，同一批重用連線並比對指定 JSON 欄位與負向狀態碼', async t => {
  const { target, calls } = await listen(t, (req, res) => {
    if (req.url === '/denied') return res.writeHead(403).end();
    res.end(JSON.stringify({ items: [{ label: '一般', active: false, note: null }], total: 1, token: 'private' }));
  });
  const spec = { target, role: 'none', requests: [
    { path: '/items', status: 200, json: [
      { path: ['items', '0', 'label'], equals: '一般' },
      { path: ['items', '0', 'active'], equals: false },
      { path: ['items', '0', 'note'], equals: null },
      { path: ['total'], equals: 1 },
    ] },
    { path: '/denied', status: 403 },
  ] };
  const plan = planApiBatch(spec);
  assert.deepEqual(plan.summary, { target, role: 'none', method: 'GET', count: 2 });
  assert.deepEqual(calls, []);
  spec.requests[0].path = '/changed';
  spec.requests[0].json[0].path[0] = 'other';
  spec.requests[1].status = 200;
  const receipt = await plan.execute();
  assert.deepEqual(calls.map(({ method, path, auth }) => [method, path, auth]),
    [['GET', '/items', undefined], ['GET', '/denied', undefined]]);
  assert.equal(calls[0].port, calls[1].port);
  assert.equal(receipt.status, 'passed');
  assert.deepEqual(receipt.results.map(({ elapsedMs, ...result }) => {
    assert.ok(Number.isFinite(elapsedMs) && elapsedMs >= 0);
    return result;
  }), [
    { index: 0, status: 'passed', httpStatus: 200 },
    { index: 1, status: 'passed', httpStatus: 403 },
  ]);
  assert.doesNotMatch(JSON.stringify(receipt), /private|一般|items/);
});

test('完整預檢限制目標與角色，拒絕未定義選項及尾筆越權，不回顯輸入', async t => {
  const { target, calls } = await listen(t, (_req, res) => res.end());
  const base = { target, role: 'none', requests: [health] };
  for (const invalid of [
    null, [], {}, { ...base, token: 'sensitive' }, { ...base, evidenceDir: 'sensitive' },
    { ...base, role: '../sensitive' }, { ...base, role: null }, { ...base, role: '' },
    { ...base, requests: [] }, { ...base, requests: {} },
    ...['http://127.0.0.1', 'http://127.2', 'http://127.0.0.255', 'http://localhost',
      'https://example.org', 'file://127.0.0.2', 'http://sensitive@127.0.0.2',
      'http://127.0.0.4:0', target + '/other', target + '?token=sensitive', target + '#sensitive',
    ].map(value => ({ ...base, target: value })),
  ]) assert.throws(() => planApiBatch(invalid), error => !error.message.includes('sensitive'));

  for (const item of [
    null, {}, { ...health, method: 'POST' }, { ...health, role: 'admin' }, { ...health, body: {} },
    { ...health, headers: { authorization: 'sensitive' } }, { ...health, output: 'sensitive' },
    ...['//127.0.0.4:9/', 'http://127.0.0.3/', '/\\127.0.0.3', '/a\nb', '/a/../b',
      '/%2e%2e/', '/#x', '/?token=sensitive', '/?to%6ben=sensitive', 'health', null,
    ].map(path => ({ ...health, path })),
    ...[100, 302, 600, '200', 200.1].map(status => ({ ...health, status })),
    ...[[], null, {}, [null], [{}], [{ path: ['x'] }], [{ path: 'x', equals: 1 }],
      [{ path: [0], equals: true }], [{ path: ['x'], equals: {} }], [{ path: ['x'], equals: Infinity }],
      [{ path: ['password'], equals: 'sensitive' }], [{ path: ['x'], equals: 'Bearer sensitive' }],
      [{ path: ['x'], equals: true, script: 'sensitive' }],
    ].map(json => ({ ...health, json })),
  ]) {
    assert.throws(() => planApiBatch({ ...base, requests: [health, item] }),
      error => error.message.includes('2') && !error.message.includes('sensitive'));
  }
  assert.deepEqual(calls, []);
});

test('失敗時保留前項結果與失敗位置，後續不再送出，也不洩漏實際值或預期值', async t => {
  const { target, calls } = await listen(t, (req, res) => {
    if (req.url === '/owners?page=1') return res.end('{"id":1,"name":"private"}');
    res.end();
  });
  const receipt = await planApiBatch({ target, role: 'none', requests: [
    health,
    { path: '/owners?page=1', status: 200, json: [
      { path: ['id'], equals: 1 }, { path: ['name'], equals: 'expected' },
    ] },
    { path: '/later', status: 200 },
  ] }).execute();
  assert.equal(receipt.status, 'failed');
  assert.deepEqual(calls.map(call => call.path), ['/health', '/owners?page=1']);
  assert.deepEqual(receipt.results.map(row => row.status), ['passed', 'failed', 'not-run']);
  const { elapsedMs, ...failure } = receipt.results[1];
  assert.ok(Number.isFinite(elapsedMs) && elapsedMs >= 0);
  assert.deepEqual(failure, { index: 1, status: 'failed', httpStatus: 200, reason: 'json-mismatch', assertionIndex: 1 });
  assert.deepEqual(receipt.results[2], { index: 2, status: 'not-run' });
  assert.doesNotMatch(JSON.stringify(receipt), /owners|private|expected|later/);
});

test('狀態碼與 JSON 斷言必須逐項符合，不可把非 JSON 文字、缺欄或型別錯誤當成成功', async t => {
  const { target } = await listen(t, (req, res) => {
    if (req.url === '/bad') return res.end('ordinary');
    if (req.url === '/string') return res.end('"ordinary"');
    if (req.url === '/error') return res.writeHead(500).end();
    res.end('{"value":1}');
  });
  for (const [endpoint, path, equals, reason] of [
    ['/error', [], null, 'status-mismatch'],
    ['/bad', [], 'ordinary', 'invalid-json'],
    ['/string', [], 'ordinary', undefined],
    ['/string', ['length'], 8, 'json-mismatch'],
    ['/missing', ['absent'], null, 'json-mismatch'],
    ['/type', ['value'], '1', 'json-mismatch'],
  ]) {
    const requests = [{ path: endpoint, status: 200, json: [{ path, equals }] }];
    const receipt = await planApiBatch({ target, role: 'none', requests }).execute();
    assert.equal(receipt.status, reason ? 'failed' : 'passed');
    assert.equal(receipt.results[0].reason, reason);
  }
});

test('重導與中途斷線逐項標為阻塞，禁止重試、追蹤或繼續下一筆', async t => {
  const destination = await listen(t, (_req, res) => res.end());
  const { target, calls } = await listen(t, (req, res) => {
    if (req.url === '/redirect') return res.writeHead(302, { location: destination.target + '/private' }).end();
    res.destroy();
  });
  for (const [path, reason, status] of [['/redirect', 'redirect', 302], ['/offline', 'request-error', undefined]]) {
    const requests = [{ path, status: 200 }, health];
    const receipt = await planApiBatch({ target, role: 'none', requests }).execute();
    assert.equal(receipt.status, 'blocked');
    assert.deepEqual(receipt.results.map(row => row.status), ['blocked', 'not-run']);
    assert.equal(receipt.results[0].reason, reason);
    assert.equal(receipt.results[0].httpStatus, status);
    assert.ok(receipt.results[0].elapsedMs >= 0);
    assert.doesNotMatch(JSON.stringify(receipt), /private|ECONNRESET/);
  }
  assert.deepEqual(calls.map(call => call.path), ['/redirect', '/offline']);
  assert.deepEqual(destination.calls, []);
});

test('只有可信環境同時綁定目標與角色才送出憑證，匿名與後續批次不沿用', async t => {
  const { target, calls } = await listen(t, (_req, res) => res.end());
  const names = ['BDD_API_ORIGIN', 'BDD_API_ROLE', 'BDD_API_TOKEN'];
  const original = names.map(name => process.env[name]);
  /** 僅更換本測試程序使用的三個變數，離開時還原。 */
  function setAuth(values) {
    for (const [index, name] of names.entries()) {
      if (values[index] === undefined) delete process.env[name];
      else process.env[name] = values[index];
    }
  }
  t.after(() => setAuth(original));
  setAuth([]);
  const plan = planApiBatch({ target, role: 'reader', requests: [health, health] });
  const token = 'example-only';
  for (const input of [
    [], [target, 'reader'], [target, 'reader', 'bad token'], [target, 'writer', token],
    ['http://127.0.0.3', 'reader', token], [target.replace('http:', 'https:'), 'reader', token],
    ['http://127.0.0.4', 'reader', token],
  ]) {
    setAuth(input);
    const receipt = await plan.execute();
    assert.equal(receipt.status, 'blocked');
    assert.equal(receipt.reason, 'auth-unavailable');
    assert.deepEqual(receipt.results, [{ index: 0, status: 'not-run' }, { index: 1, status: 'not-run' }]);
  }
  assert.deepEqual(calls, []);
  setAuth([target, 'reader', token]);
  const receipt = await plan.execute();
  assert.equal(receipt.status, 'passed');
  assert.doesNotMatch(JSON.stringify([receipt, plan.summary]), /example-only|Bearer/);
  await planApiBatch({ target, role: 'none', requests: [health] }).execute();
  assert.deepEqual(calls.map(call => call.auth), ['Bearer example-only', 'Bearer example-only', undefined]);
  setAuth([]);
  assert.equal((await plan.execute()).status, 'blocked');
  assert.equal(calls.length, 3);
});

test('批次執行 HTTPS 必須啟用伺服器驗證，傳輸失敗不回顯底層訊息', async t => {
  const target = 'https://127.0.0.4:8443';
  const transport = t.mock.method(https, 'request', () => { throw Error('private transport error'); });
  const receipt = await planApiBatch({ target, role: 'none', requests: [health] }).execute();
  assert.equal(transport.mock.callCount(), 1);
  assert.equal(transport.mock.calls[0].arguments[1].agent.options.rejectUnauthorized, true);
  assert.equal(receipt.status, 'blocked');
  assert.doesNotMatch(JSON.stringify(receipt), /private/);
});

test('查詢欄位不可夾帶方法覆寫、登入憑證或工作階段', () => {
  const target = 'http://127.0.0.4:8080';
  for (const key of ['_method', 'X-Http-Method-Override', 'SessionId', 'auth', 'access_token', 'ApiKey']) {
    const requests = [{ path: '/order?page=2&' + key + '=DELETE', status: 200 }];
    assert.throws(() => planApiBatch({ target, role: 'none', requests }));
  }
});

test('末筆查詢指定身分或租戶時，預覽拒絕整批且不送出任何請求', async t => {
  const { target, calls } = await listen(t, (_req, res) => res.end());
  for (const key of ['role', 'Ro_LE', 'role-id', 'account', 'Account.Name', 'subject', 'tenant',
    'Te.N_ant-Id', 'user_id', 'userName', 'identity', 'principal', 'impersonate', 'as-user']) {
    const requests = [health, { path: '/orders?page=2&' + key + '=admin', status: 200 }];
    assert.throws(() => planApiBatch({ target, role: 'none', requests }), /API 第 2 項/, key);
  }
  assert.deepEqual(calls, []);
});
