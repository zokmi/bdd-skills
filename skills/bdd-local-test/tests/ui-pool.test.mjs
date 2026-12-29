import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import * as ui from '../scripts/lib/ui-cli-batch.mjs';
import { poolFor } from '../scripts/lib/ui-pool.mjs';

test('尚未預熱即可關閉，關閉後禁止再開，池不提供任意命令入口', async () => {
  assert.equal(typeof ui.createUiPool, 'function');
  const pool = ui.createUiPool();
  assert.deepEqual(Object.keys(pool).sort(), ['close', 'warm']);
  await Promise.all([pool.close(), pool.close()]);
  await assert.rejects(pool.warm());
});

test('不支援專屬 Job 時保留單輪派送和該輪授權', async () => {
  const service = new EventEmitter();
  const data = { round: 1 }, grant = () => {};
  const { pool, run } = poolFor(() => {
    queueMicrotask(() => {
      service.emit('message', { supported: false });
      service.emit('exit', 0);
    });
    return service;
  }, (...args) => args);
  assert.deepEqual(await run(data, grant), [data, grant]);
  await pool.close();
  await assert.rejects(run(data, grant));
});

test('專屬工作端中斷不重送、不回退，重複關閉都須回報回收失敗', {
  skip: process.platform !== 'win32',
}, async () => {
  const service = new EventEmitter();
  let requests = 0, fallback = 0;
  service.postMessage = () => {
    requests++;
    service.emit('error', Error('private'));
    service.emit('exit', 1);
  };
  const { pool, run } = poolFor(() => {
    queueMicrotask(() => service.emit('message', { supported: true }));
    return service;
  }, () => fallback++);
  await assert.rejects(run({}), /工作端已停止/);
  await assert.rejects(run({}), /工作端已停止/);
  await assert.rejects(pool.close(), /清理失敗/);
  await assert.rejects(pool.close(), /清理失敗/);
  assert.equal(requests, 1);
  assert.equal(fallback, 0);
});

test('隔離 Chrome 只預熱空白頁，兩輪逐次授權與清除儲存空間', {
  skip: process.platform !== 'win32' || process.env.BDD_UI_POOL_LIVE !== '1',
}, async t => {
  const identity = { version: 'v1', role: 'reader', tenant: 'org1', subject: 'member1' };
  const tokens = [randomUUID(), randomUUID()];
  const issued = [];
  let grants = 0, visits = 0;
  const server = createServer(async (req, res) => {
    const round = issued.length;
    const current = issued.at(-1);
    const runId = 'R' + round;
    res.setHeader('content-type', 'application/json');
    if (req.url === '/_bdd/session' && !req.headers.cookie) {
      const challenge = randomUUID();
      issued.push(challenge);
      res.setHeader('set-cookie', 'sid=' + challenge + '; HttpOnly; Path=/');
      return res.end(JSON.stringify({ challenge }));
    }
    if (req.url === '/_bdd/authorize') {
      let body = '';
      for await (const chunk of req) body += chunk;
      if (req.headers.authorization !== 'Bearer ' + tokens[grants] || req.headers.cookie ||
          JSON.parse(body).challenge !== current || grants + 1 !== round) return res.writeHead(403).end();
      grants++;
      return res.end(JSON.stringify({ runId, ...identity }));
    }
    if (!current || req.headers.cookie !== 'sid=' + current || grants !== round ||
        req.headers.authorization) return res.writeHead(403).end();
    if (req.url === '/_bdd/session') return res.end(JSON.stringify({ runId, ...identity }));
    if (req.url !== '/app') return res.writeHead(404).end();
    visits++;
    res.writeHead(200, { 'content-type': 'text/html', 'x-run': runId, 'x-build': identity.version,
      'x-role': identity.role, 'x-tenant': identity.tenant, 'x-subject': identity.subject });
    res.end('<h1>clean</h1><script>if(localStorage.length || sessionStorage.length)' +
      'document.querySelector("h1").textContent="dirty"; localStorage.flag=sessionStorage.flag="x"</script>');
  });
  server.listen(0, '127.0.0.4');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = 'http://127.0.0.4:' + server.address().port;
  const env = { BDD_UI_ORIGIN: origin, BDD_UI_READ_PATHS: '[]', BDD_UI_ROLE: identity.role,
    BDD_UI_TENANT: identity.tenant, BDD_UI_SUBJECT: identity.subject, BDD_UI_TOKEN: tokens[0] };
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  const spec = {
    url: origin + '/app', version: identity.version, tenant: identity.tenant,
    auth: { role: identity.role, subject: identity.subject, ready: 'h1', readPaths: [] },
    batches: [{ id: 'app', steps: [{ id: 'state', selector: 'h1', action: 'text', expected: 'clean' }] }],
  };
  const pool = ui.createUiPool();
  t.after(() => pool.close());
  await Promise.all([pool.warm(), pool.warm()]);
  assert.equal(issued.length, 0);
  const first = ui.planUiBatch(spec, 'R1', pool).execute();
  const overlap = await ui.planUiBatch(spec, 'R1', pool).execute();
  assert.equal(overlap.status, 'blocked');
  const a = await first;
  assert.equal(a.status, 'passed', a.reason);
  assert.equal(a.timings.browserReused, false);
  assert.ok(a.timings.browserStartMs > 0);
  process.env.BDD_UI_TOKEN = tokens[1];
  const second = ui.planUiBatch(spec, 'R2', pool).execute();
  const closed = pool.close();
  const b = await second;
  await closed;
  assert.equal(b.status, 'passed', b.reason);
  assert.equal(b.timings.browserReused, true);
  t.diagnostic(JSON.stringify({ first: a.timings, second: b.timings }));
  assert.equal(a.timings.browserStartMs, b.timings.browserStartMs);
  assert.notEqual(a.items[0].evidence.session, b.items[0].evidence.session);
  assert.equal(issued.length, 2);
  assert.equal(new Set(issued).size, 2);
  assert.equal(grants, 2);
  assert.equal(visits, 2);
  assert.equal((await ui.planUiBatch(spec, 'R3', pool).execute()).status, 'blocked');
});
