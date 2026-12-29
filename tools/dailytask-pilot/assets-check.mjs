import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as service from './service.mjs';
import { randomUUID } from 'node:crypto';

test('叢集建立失敗仍等正在讀取的首屏檔案收尾', async () => {
  const env = { DT_PILOT_GRANT: randomUUID(), DT_PILOT_ORIGIN: 'http://127.0.0.4:5601',
    DT_PILOT_RUN: 'r1', DT_PILOT_BUILD: 'build-1' };
  const calls = [];
  await assert.rejects(service.runPilot(env, {
    loadPage: async () => '<script src="/_next/static/script.js"></script>',
    async loadAsset() {
      calls.push('start');
      await new Promise(resolve => setImmediate(resolve));
      calls.push('finish');
    },
    harness: { async startCluster() { calls.push('cluster'); throw Error('cluster'); } },
  }), /cluster/);
  assert.deepEqual(calls, ['start', 'cluster', 'finish']);
});

test('快取命中仍須持有本輪授權 Cookie', async () => {
  const url = '/_next/static/first.js', origin = new URL('http://127.0.0.4:5601');
  const grant = randomUUID(), assets = new Map([[url, Buffer.from('test')]]);
  const handler = service.createHandler({ origin, grant, assets, runId: 'R1', version: 'build-1' });
  const res = {
    setHeader(name, value) { if (name === 'Set-Cookie') this.cookie = value.split(';')[0]; },
    writeHead(status) { this.status = status; return this; },
    end(body) { this.body = body; },
  };
  const headers = { host: origin.host };
  const req = { method: 'GET', url, headers, socket: { remoteAddress: '127.0.0.1' } };
  await handler(req, res);
  assert.equal(res.status, 401);
  await handler({ ...req, url: '/_bdd/session' }, res);
  const body = res.body;
  headers.cookie = res.cookie;
  await handler(req, res);
  assert.equal(res.status, 401);
  await handler({ ...req, method: 'POST', url: '/_bdd/authorize',
    headers: { ...headers, authorization: 'Bearer ' + grant },
    async *[Symbol.asyncIterator]() { yield Buffer.from(body); } }, res);
  assert.equal(res.status, 200);
  await handler(req, res);
  assert.equal(res.status, 200);
  assert.equal(res.body.toString(), 'test');
});

test('預讀僅限此建置首屏的 Next 靜態腳本與樣式，同一路徑只讀一次', async () => {
  const html = ['/_next/static/a.js', '/_next/static/t/b.css', '/_next/static/a.js', '/pilot-browser.js',
    '/_next/static/../secret.js', '/_next/static/admin.txt', '/_bdd/session', 'https://invalid.example/test.js',
    '/_next/static/%2e/test.js'].map(url => '<script src="' + url + '"></script>').join('');
  const calls = [];
  const cache = await service.warmAssets(html, async path => { calls.push(path); return Buffer.from(path); });
  assert.deepEqual(calls, ['/_next/static/a.js', '/_next/static/t/b.css']);
  assert.deepEqual([...cache.keys()], calls);
  assert.equal(cache.get(calls[0]).toString(), calls[0]);
  assert.equal((await service.warmAssets('')).size, 0);
});

test('單次預讀有上限，無法讀取或過大的檔案維持按需讀取', async () => {
  const html = Array.from({ length: 48 }, (_, i) => '<link href="/_next/static/' + i + '.css">').join('');
  let reads = 0;
  const cache = await service.warmAssets(html, async path => {
    reads++;
    if (path.endsWith('/0.css')) throw Error('unavailable');
    if (path.endsWith('/1.css')) return Buffer.alloc(1024 * 1024 + 1);
    return Buffer.from('ok');
  });
  assert.equal(reads, 32);
  assert.equal(cache.size, 30);
  assert.equal(cache.has('/_next/static/0.css'), false);
  assert.equal(cache.has('/_next/static/1.css'), false);
});
