import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import { planApiBatch } from '../scripts/lib/api-cli-batch.mjs';

const options = { runId: 'R1', allowWrite: true, dir: 'private' };
const scope = { tenant: 'T1', subject: 'S1', databaseTarget: 'test1', resource: 'tasks' };
const session = { ...scope, role: 'writer', runId: 'R1', writeAuthorized: true };
const write = { ...scope, group: 'G1', claimId: 'C1' };

/** 建立可分別比對回執鍵與資料內容的測試操作。 */
function task(key, title = '測試資料') {
  return { method: 'POST', path: '/tasks', status: 201, key, body: { key, title },
    verify: { path: '/tasks/' + key, status: 200, json: [
      { path: ['key'], equals: key }, { path: ['title'], equals: title },
    ] } };
}

/** 在隔離 slot 記錄請求與登記順序，使用假的測試權杖並於離開時還原。 */
async function fixture(t, respond = () => {}) {
  const events = [], calls = [], commits = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    for await (const data of req) raw += data;
    const { method, url, headers } = req;
    events.push(method + ' ' + url);
    calls.push({ method, url, headers, raw });
    respond(req, res);
    if (res.writableEnded || res.destroyed) return;
    if (url === '/_bdd/session') return res.end(JSON.stringify(session));
    if (method === 'POST') return res.writeHead(201).end(JSON.stringify({ key: JSON.parse(raw).key }));
    res.end(JSON.stringify({ key: url.split('/').at(-1), title: '測試資料', note: '內部資訊' }));
  });
  server.listen(0, '127.0.0.4');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const target = 'http://127.0.0.4:' + server.address().port;
  const env = { BDD_API_ORIGIN: target, BDD_API_ROLE: 'writer', BDD_API_TOKEN: 'example-only',
    BDD_API_WRITE_SCOPE: JSON.stringify({ ...scope, paths: ['/tasks'] }) };
  for (const [key, value] of Object.entries(env)) {
    const original = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }
  const spec = { target, role: 'writer', write: { ...write }, requests: [task('task1'), task('task2')] };
  const claim = {
    /** 模擬獨占登記，保存開始時刻供核對是否在送出前。 */
    begin(operation) { events.push('begin ' + operation); },
    /** 記錄已驗證的雜湊與結案時刻。 */
    commit(operation, proof) {
      events.push('commit ' + operation);
      commits.push(proof);
    },
  };
  /** 以測試登記替身隔離檔案系統，保留完整的 HTTP 流程。 */
  function plan(input = spec, flags = options) {
    return planApiBatch(input, flags, () => claim);
  }
  return { spec, calls, events, commits, claim, plan, env };
}

test('逐筆核實授權後才登記，POST 與 GET 使用快照，驗證回查後才結案', async t => {
  const { spec, calls, events, commits, plan } = await fixture(t);
  const batch = plan();
  assert.deepEqual(events, []);
  assert.deepEqual(batch.summary, { target: spec.target, role: 'writer', method: 'POST', count: 2 });
  spec.requests[0].body.title = '改寫';
  spec.requests[0].verify.json[1].path[0] = 'note';
  spec.write.subject = 'changed';
  const receipt = await batch.execute();
  assert.equal(receipt.status, 'passed');
  assert.deepEqual(receipt.results.map(row => [row.status, row.httpStatus, row.verifyStatus]),
    [['passed', 201, 200], ['passed', 201, 200]]);
  const operations = calls.filter(call => call.method === 'POST').map(call => call.headers['idempotency-key']);
  for (const op of operations) assert.match(op, /^[0-9a-f]{64}$/);
  assert.notEqual(operations[0], operations[1]);
  assert.deepEqual(events, operations.flatMap((op, i) => [
    'GET /_bdd/session', 'begin ' + op, 'POST /tasks', 'GET /tasks/task' + (i + 1), 'commit ' + op,
  ]));
  assert.ok(calls.every(call => call.headers.authorization === 'Bearer example-only'));
  assert.ok(calls.filter(call => call.method === 'GET').every(call => !call.headers['idempotency-key']));
  assert.equal(calls[1].raw, '{"key":"task1","title":"測試資料"}');
  assert.deepEqual(commits[0], {
    requestHash: createHash('sha256').update(calls[1].raw).digest('hex'),
    verificationHash: createHash('sha256').update('{"key":"task1","title":"測試資料","note":"內部資訊"}').digest('hex'),
  });
  assert.doesNotMatch(JSON.stringify([receipt, batch.summary]), /example-only|測試資料|內部資訊|task1|T1|S1/);
});

test('預檢整批才綁定執行權，拒絕混用讀寫、重複鍵、覆寫欄位及無關回查', async t => {
  const { spec, calls } = await fixture(t);
  const second = task('task2');
  let bound = 0;
  /** 無效規格應在讀取登記前停止。 */
  function preview(data, flags = options) {
    return planApiBatch(data, flags, () => { bound++; });
  }
  for (const flags of [{}, { ...options, allowWrite: false }, { ...options, allowWrite: 'true' },
    { ...options, dir: '' }, { ...options, runId: '' }]) {
    assert.throws(() => preview(spec, flags));
  }
  const get = { path: '/tasks', status: 200 };
  assert.throws(() => preview({ target: spec.target, role: 'none', requests: [get] }));
  assert.throws(() => preview({ ...spec, role: 'none' }));
  for (const bad of [null, {}, { ...write, claimId: '' }, { ...write, resource: null }, { ...write, auth: true }]) {
    assert.throws(() => preview({ ...spec, write: bad }));
  }
  for (const bad of [
    get, task('task1', 'changed'), task('..'), task('a?b'), task('a/b'), task('a%2fb'),
    { ...second, method: 'PATCH' }, { ...second, status: 200 }, { ...second, headers: {} },
    { ...second, body: { key: 'else' } }, { ...second, body: { key: 'task2', nested: [{ tenantId: 'evil' }] } },
    ...['accessToken', '_method', 'user_id', 'subject', 'x-http-method-override', 'ownerId', 'constructor', 'Key']
      .map(field => ({ ...second, body: { key: 'task2', [field]: 'evil' } })),
    ...['/tasks?foo=1', '//else', '/a/../tasks', '/tasks/', '/%74asks'].map(path =>
      ({ ...second, path, verify: { ...second.verify, path: path + '/task2' } })),
    ...[undefined, { ...second.verify, path: '/tasks/else' }, { ...second.verify, status: 201 },
      { ...second.verify, json: [{ path: ['key'], equals: 'else' }] },
      { ...second.verify, json: [{ path: ['title'], equals: '測試資料' }] },
    ].map(verify => ({ ...second, verify })),
  ]) assert.throws(() => preview({ ...spec, requests: [spec.requests[0], bad] }),
    error => !error.message.includes('evil'));
  assert.equal(bound, 0);
  assert.deepEqual(calls, []);
});

test('受信環境缺件、角色或來源不符、清單末筆不在寫入範圍時完全不連線', async t => {
  const { spec, plan, events, env } = await fixture(t);
  const batch = plan();
  for (const override of [
    { BDD_API_ROLE: 'reader' }, { BDD_API_ORIGIN: 'http://127.0.0.4' }, { BDD_API_TOKEN: '' },
    { BDD_API_WRITE_SCOPE: 'invalid' },
    ...['resource', 'tenant', 'subject', 'databaseTarget', 'paths'].map(name =>
      ({ BDD_API_WRITE_SCOPE: JSON.stringify({ ...scope, paths: ['/tasks'], [name]: 'other' }) })),
  ]) {
    Object.assign(process.env, env, override);
    const result = await batch.execute();
    assert.equal(result.status, 'blocked');
    assert.deepEqual(result.results.map(row => row.status), ['not-run', 'not-run']);
  }
  Object.assign(process.env, env);
  spec.requests[1].path = '/other';
  spec.requests[1].verify.path = '/other/task2';
  assert.equal((await plan().execute()).status, 'blocked');
  assert.deepEqual(events, []);
});

test('每次 POST 前都要重新核對伺服器身分，失效時不開始下一筆', async t => {
  let responses = 0;
  const { plan, events, commits } = await fixture(t, (req, res) => {
    if (req.url === '/_bdd/session' && ++responses === 2) {
      res.end(JSON.stringify({ ...session, writeAuthorized: false }));
    }
  });
  const result = await plan().execute();
  assert.deepEqual(result.results.map(row => row.status), ['passed', 'blocked']);
  assert.equal(events.filter(event => event.startsWith('begin')).length, 1);
  assert.equal(events.at(-1), 'GET /_bdd/session');
  assert.equal(commits.length, 1);
});

test('執行權登記衝突時不送 POST，改內容或改執行權都不能改變同資源的操作鍵', async t => {
  const { plan, spec, claim, calls } = await fixture(t);
  const keys = [];
  claim.begin = operation => { keys.push(operation); throw Error('private'); };
  for (const title of ['before', 'after']) {
    const result = await plan({ ...spec, write: { ...write, claimId: title }, requests: [task('task1', title)] }).execute();
    assert.equal(result.status, 'blocked');
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
  assert.deepEqual(calls.map(call => call.method), ['GET', 'GET']);
});

test('會話須逐欄吻合且無重複 JSON 鍵，失敗時不得登記或寫入', async t => {
  let raw;
  const { plan, events } = await fixture(t, (_req, res) => res.end(raw));
  const batch = plan();
  for (raw of [
    'private', '{"tenant":"other",' + JSON.stringify(session).slice(1),
    ...Object.keys(session).map(name => JSON.stringify({ ...session, [name]: 'other' })),
  ]) {
    assert.equal((await batch.execute()).status, 'blocked');
    assert.deepEqual(events.splice(0), ['GET /_bdd/session']);
  }
});

for (const [name, stage, reply] of [
  ['POST 斷線', 'POST', res => res.destroy()],
  ['POST 重導', 'POST', res => res.writeHead(307, { Location: '/private' }).end()],
  ['POST 鍵不同', 'POST', res => res.writeHead(201).end('{"key":"private"}')],
  ['POST 狀態不同', 'POST', res => res.writeHead(200).end('{"key":"task1"}')],
  ['回查失聯', 'GET', res => res.destroy()],
  ['回查重導', 'GET', res => res.writeHead(302, { Location: '/private' }).end()],
  ['回查資料錯誤', 'GET', res => res.end('{"key":"task1","title":"private"}')],
  ['回查錯鍵', 'GET', res => res.end('{"key":"private","title":"測試資料"}')],
  ['回查重複鍵', 'GET', res => res.end('{"key":"private","key":"task1","title":"測試資料"}')],
  ['結案失敗', 'commit'],
]) test(name + '保留待查且不會重試、繼續或回顯原文', async t => {
  const { plan, calls, claim, commits } = await fixture(t, (req, res) => {
    if (req.url !== '/_bdd/session' && req.method === stage) reply(res);
  });
  if (stage === 'commit') claim.commit = () => { throw Error('private'); };
  const receipt = await plan().execute();
  assert.equal(receipt.status, 'blocked');
  assert.deepEqual(receipt.results.map(row => row.status), ['blocked', 'not-run']);
  assert.equal(receipt.results[0].pending, true);
  assert.deepEqual(calls.map(call => call.url), stage === 'POST'
    ? ['/_bdd/session', '/tasks'] : ['/_bdd/session', '/tasks', '/tasks/task1']);
  assert.deepEqual(commits, []);
  assert.doesNotMatch(JSON.stringify(receipt), /private|example-only|測試資料|task1/);
});
