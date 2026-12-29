import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../scripts/cli.mjs', import.meta.url));

/** 完整驗證 CLI 行為，僅連線到本次在隔離槽開啟的模擬服務。 */
async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v6 工作流程 '));
  const file = path.join(dir, 'manifest.json');
  const calls = [];
  const ids = new Map([['old', '01']]);
  const flags = { drop: false, denied: false };
  const server = http.createServer(async (req, res) => {
    let bytes = '';
    for await (const chunk of req) bytes += chunk;
    const input = bytes && JSON.parse(bytes);
    calls.push(req.url);
    if (req.url === '/home') {
      if (req.headers.authorization) return res.writeHead(403).end();
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'x-run': 'R1',
        'x-build': 'v6', 'x-role': 'anonymous', 'x-tenant': 'local' });
      return res.end('<body data-bdd-role="anonymous"><h1>可預約場館</h1></body>');
    }
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/health') return res.end('{"ready":true}');
    if (req.headers.authorization !== 'Bearer private-test-value') return res.writeHead(403).end();
    if (req.url === '/fixtures/session') {
      return res.end(JSON.stringify({ ...scope, subject: 'owner1', authorized: !flags.denied, fixtureOwner: true }));
    }
    if (req.url === '/fixtures/lookup') {
      const rows = input.items.map(item => ({ ...item, authorized: true, subject: 'owner1', tenant: 'local',
        target: 'db1', role: 'admin', evidence: 'proof', ...(ids.has(item.alias)
          ? { status: 'found', id: ids.get(item.alias), state: 'ready', visible: true }
          : { status: 'missing' }) }));
      return res.end(JSON.stringify(rows.reverse()));
    }
    if (req.url === '/fixtures/create') {
      if (flags.drop) return req.socket.destroy();
      if (!req.headers['idempotency-key'] || input.missingEvidence !== 'proof') return res.writeHead(409).end();
      ids.set(input.item.alias, '02');
      return res.writeHead(201).end('{"id":"02","evidence":"created"}');
    }
    res.writeHead(404).end();
  });
  t.after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  server.listen(0, '127.0.0.4');
  await once(server, 'listening');
  const target = 'http://127.0.0.4:' + server.address().port;
  const scope = { environment: 'test', databaseTarget: 'db1', role: 'admin', account: 'user1',
    tenant: 'local', url: target + '/', api: target + '/fixtures/', dataScope: ['venues'], writeAuthorized: true };
  const old = { resourceId: 'venues', alias: 'old', type: 'venue', owner: 'agent', requiredState: 'ready' };
  const fixture = { project: 'demo', scope, requests: [old, { ...old, alias: 'new' }, old] };
  const api = { target, role: 'none', requests: [{ path: '/health', status: 200 }] };
  /** 保存受測計畫，每次只在測試目錄內變更。 */
  const save = (kind, spec) => fs.writeFileSync(file, JSON.stringify({ version: 1, runId: 'R1', kind, spec }));
  const env = { ...process.env, BDD_FIXTURE_TOKEN: 'private-test-value', BDD_FIXTURE_ORIGIN: target };
  delete env.BDD_HANDOFF_DIR;
  /** 直接測試 npm bin 指向的模組，遇到失敗仍核對結束碼與 JSON。 */
  async function run(command, ...args) {
    const argv = [cli, ...command.split(' '), '--file', file, '--run-id', 'R1', '--dir', dir, ...args];
    const result = await promisify(execFile)(process.execPath, argv, { cwd: dir, env, windowsHide: true })
      .catch(error => error);
    const output = result.stdout || result.stderr;
    assert.doesNotMatch(output, /private-test-value/);
    return { code: result.code ?? 0, data: JSON.parse(output) };
  }
  return { dir, file, calls, flags, ids, fixture, api, save, run, env };
}

test('驗證候選和啟動服務的子程序皆不應繼承批次憑證', async () => {
  const { childEnvironment } = await import('../scripts/lib/child-environment.mjs');
  const original = { PATH: 'bin', BDD_API_TOKEN: 'test', BDD_UI_TOKEN: 'test', bdd_fixture_token: 'test' };
  Object.assign(original, { BDD_ROUND_2_API_TOKEN: 'next', bdd_round_8_ui_token: 'later', BDD_ROUND_3_FIXTURE_TOKEN: 'next' });
  assert.deepEqual(childEnvironment(original), { PATH: 'bin' });
  assert.equal(original.BDD_UI_TOKEN, 'test');
});

test('工作樹內輸出前的 Git 檢查不繼承本輪和後續輪次權杖', async t => {
  const { default: child } = await import('node:child_process');
  const { syncBuiltinESMExports } = await import('node:module');
  const { isIgnoredPath } = await import('../scripts/lib/gitignore.mjs');
  const keys = ['BDD_API_TOKEN', 'BDD_SERVICE_NEXT_TOKEN', 'BDD_ROUND_2_UI_TOKEN'];
  const old = keys.map(key => process.env[key]);
  const mock = t.mock.method(child, 'spawnSync', (cmd, args, options) => {
    assert.equal(cmd, 'git');
    assert.ok(args.includes('check-ignore'));
    assert.equal(options.windowsHide, true);
    for (const key of keys) assert.equal(options.env[key], undefined);
    return { status: 1, stdout: '' };
  });
  try {
    syncBuiltinESMExports();
    for (const key of keys) process.env[key] = 'canary';
    assert.equal(isIgnoredPath('.', 'RUN-REPORT.md'), false);
    assert.equal(mock.mock.callCount(), 1);
    for (const key of keys) assert.equal(process.env[key], 'canary');
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
    keys.forEach((key, i) => {
      if (old[i] === undefined) delete process.env[key];
      else process.env[key] = old[i];
    });
  }
});

test('具名登入預覽可用，跨角色組合與誤加寫入旗標必須在送出前拒絕', async t => {
  const { save, api, calls, run } = await setup(t);
  const ui = { url: api.target + '/home', version: 'v6', tenant: 'local',
    auth: { role: 'reader', subject: 'pilot', ready: 'h1', readPaths: [] },
    batches: [{ id: 'screen', steps: [{ id: 'ready', action: 'contains', selector: 'h1', expected: '場館' }] }] };
  save('workflow', { api: { ...api, role: 'reader' }, ui });
  assert.equal((await run('run execute')).code, 0);
  assert.equal((await run('run execute', '--allow-write')).code, 2);
  save('workflow', { api: { ...api, role: 'other' }, ui });
  assert.equal((await run('run execute')).code, 2);
  assert.deepEqual(calls, []);
});

test('測資預覽不連線，預設唯讀，明確授權才去重補建並重查整批', async t => {
  const { save, fixture, calls, run } = await setup(t);
  save('fixture', fixture);
  const cmd = 'fixture batch';
  const read = await run(cmd);
  assert.equal(read.code, 0);
  assert.equal(read.data.status, 'preview');
  assert.deepEqual(calls, []);
  const missing = await run(cmd, '--apply', read.data.token);
  assert.equal(missing.code, 1);
  assert.equal(missing.data.results[0].missing.length, 1);
  assert.equal(calls.includes('/fixtures/create'), false);
  const write = await run(cmd, '--allow-create');
  assert.notEqual(read.data.token, write.data.token);
  const created = await run(cmd, '--allow-create', '--apply', write.data.token);
  assert.equal(created.code, 0, JSON.stringify(created.data));
  assert.deepEqual(created.data.results[0].rows.map(r => r.id), ['01', '02', '01']);
  assert.equal(created.data.results[0].counts.fixtureReused, 2);
  assert.equal(calls.filter(x => x === '/fixtures/create').length, 1);
  assert.equal(calls.filter(x => x === '/fixtures/lookup').length, 3);
});

test('測資提交斷線時查回並保留標記，跨程序重跑不得重送', async t => {
  const { save, fixture, calls, run, flags } = await setup(t);
  save('fixture', fixture);
  flags.drop = true;
  const cmd = 'fixture batch';
  const preview = await run(cmd, '--allow-create');
  for (let i = 0; i < 2; i++) {
    const receipt = await run(cmd, '--allow-create', '--apply', preview.data.token);
    assert.equal(receipt.code, 1);
    assert.equal(receipt.data.status, 'blocked');
    assert.equal(receipt.data.results[0].reason, 'verify-write');
  }
  assert.equal(calls.filter(x => x === '/fixtures/create').length, 1);
  assert.ok(calls.filter(x => x === '/fixtures/lookup').length >= 2);
});

test('測資同鍵條件互斥及缺憑證綁定不連線，派工登記不得改由前置批次直接寫入', async t => {
  const { save, env, calls, fixture, run, dir } = await setup(t);
  const cmd = 'fixture batch';
  save('fixture', { ...fixture, requests: [...fixture.requests, { ...fixture.requests[0], owner: 'other' }] });
  assert.equal((await run(cmd)).code, 2);
  save('fixture', fixture);
  const preview = await run(cmd, '--allow-create');
  env.BDD_FIXTURE_ORIGIN = 'http://127.0.0.4:1';
  const args = ['--allow-create', '--apply', preview.data.token];
  assert.equal((await run(cmd, ...args)).data.results[0].reason, 'fixture-identity');
  env.BDD_FIXTURE_ORIGIN = new URL(fixture.scope.api).origin;
  fs.writeFileSync(path.join(dir, 'run-state.json'), '{}');
  assert.equal((await run(cmd, ...args)).code, 2);
  assert.deepEqual(calls, []);
});

test('流程先檢查整份清單，跨輪、變更、重複參數或非法操作均不執行', async t => {
  const { save, fixture, calls, run, api } = await setup(t);
  const cmd = 'run execute';
  save('workflow', { fixture, api });
  const preview = await run(cmd);
  assert.equal(preview.code, 0);
  assert.equal((await run(cmd, '--run-id', 'R2')).code, 2);
  save('workflow', { fixture, api, script: 'unsafe' });
  assert.equal((await run(cmd)).code, 2);
  save('workflow', { fixture, api: { ...api, requests: [] } });
  assert.equal((await run(cmd)).code, 2);
  save('workflow', { api });
  assert.equal((await run(cmd, '--apply', preview.data.token)).code, 2);
  assert.deepEqual(calls, []);
});

test('環境借用後依序查補、驗證 API，準備失敗時不執行後續批次', async t => {
  const { save, fixture, calls, run, api, flags } = await setup(t);
  const cmd = 'run execute';
  save('workflow', { fixture, api });
  const service = ['--', '--url', api.target + '/health', '--expect', 'ready', '--verified', 'native'];
  const preview = await run(cmd, '--allow-create', ...service);
  assert.equal(preview.code, 0, JSON.stringify(preview.data));
  assert.deepEqual(calls, []);
  const args = ['--allow-create', '--apply', preview.data.token, ...service];
  flags.denied = true;
  const blocked = await run(cmd, ...args);
  assert.equal(blocked.code, 1, JSON.stringify(blocked.data));
  assert.deepEqual(blocked.data.results.map(r => r.status), ['passed', 'blocked', 'not-run']);
  assert.ok(Date.parse(blocked.data.results[0].endedAt) <= Date.parse(blocked.data.results[1].startedAt));
  assert.ok(Date.parse(blocked.data.results[1].startedAt) <= Date.parse(blocked.data.results[1].endedAt));
  assert.equal(blocked.data.results[2].startedAt, undefined);
  assert.equal(calls.at(-1), '/fixtures/session');
  flags.denied = false;
  const ok = await run(cmd, ...args);
  assert.equal(ok.code, 0, JSON.stringify(ok.data));
  assert.equal(ok.data.results[0].receipt.ownership, 'borrowed');
  assert.deepEqual(ok.data.results.map(r => r.kind), ['env', 'fixture', 'api']);
  assert.equal(calls.at(-1), '/health');
});

test('僅準備、唯讀 API 與 UI 的入口分離，預覽不寫檔，失敗不開啟下一個工作階段', async t => {
  const { run, fixture, api, save, calls, dir } = await setup(t);
  const ui = { url: api.target + '/home', version: 'v6', tenant: 'local',
    batches: [{ id: 'home', steps: [{ id: 'title', action: 'visible', selector: 'h1' }] }] };
  save('ui', ui);
  assert.equal((await run('ui batch')).data.stages[0].kind, 'ui');
  save('api', api);
  assert.equal((await run('api batch')).data.stages[0].kind, 'api');
  save('workflow', { fixture });
  assert.equal((await run('run prepare')).data.stages[0].kind, 'fixture');
  api.requests[0].status = 404;
  save('workflow', { api, ui });
  assert.equal((await run('run prepare')).code, 2);
  const cmd = 'run execute';
  const preview = await run(cmd, '--save-profile');
  assert.equal(fs.existsSync(path.join(dir, 'profile.json')), false);
  assert.deepEqual(calls, []);
  const result = await run(cmd, '--save-profile', '--apply', preview.data.token);
  assert.equal(result.code, 1);
  assert.deepEqual(result.data.results.map(row => row.status), ['failed', 'not-run']);
  assert.equal(result.data.profile.spanCount, 1);
  assert.equal((await run(cmd, '--save-profile', '--apply', preview.data.token)).code, 2);
  assert.deepEqual(calls, ['/health']);
});

test('拒絕跨來源、跨租戶、無效工作端或重複 JSON 鍵，整份清單不得提早查補', async t => {
  const { save, fixture, calls, run, api, env, dir, file } = await setup(t);
  const cmd = 'run execute';
  const ui = { url: api.target + '/home', version: 'v6', tenant: 'other',
    batches: [{ id: 'home', steps: [{ id: 'title', action: 'visible', selector: 'h1' }] }] };
  save('workflow', { fixture, api, ui });
  assert.equal((await run(cmd)).code, 2);
  save('workflow', { fixture, api: { ...api, target: 'http://127.0.0.3:5555' } });
  assert.equal((await run(cmd)).code, 2);
  save('workflow', { fixture, api });
  const preview = await run(cmd);
  env.BDD_HANDOFF_DIR = dir;
  assert.equal((await run(cmd, '--apply', preview.data.token)).code, 2);
  delete env.BDD_HANDOFF_DIR;
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"version":1', '"version":1,"version":1'));
  assert.equal((await run(cmd)).code, 2);
  assert.deepEqual(calls, []);
});

if (process.env.BDD_V6_WORKFLOW_LIVE === '1') {
  test('安裝版 bdd 串接環境、前置查補、API、具名 UI 與耗時查回', { timeout: 180000 }, async t => {
    const { dir, file, env, api, fixture, save, calls } = await setup(t);
    const ui = { url: api.target + '/home', version: 'v6', tenant: 'local',
      batches: [{ id: 'home', steps: [{ id: 'title', action: 'text', selector: 'h1', expected: '可預約場館' }] }] };
    save('workflow', { fixture, api, ui });
    /** 僅經由 PATH 中的 bdd，使用參數陣列保留含空白路徑。 */
    async function invoke(args) {
      const options = { cwd: dir, env, windowsHide: true };
      const { stdout } = process.platform === 'win32'
        ? await promisify(execFile)('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command',
          '$items = ConvertFrom-Json $env:BDD_TEST_ARGS; bdd @items; exit $LASTEXITCODE'],
        { ...options, env: { ...env, BDD_TEST_ARGS: JSON.stringify(args) } })
        : await promisify(execFile)('bdd', args, options);
      return JSON.parse(stdout);
    }
    const common = ['--dir', dir, '--run-id', 'R1'];
    const args = ['run', 'execute', ...common, '--allow-create', '--save-profile', '--file', file];
    const service = ['--', '--url', api.target + '/health', '--expect', 'ready', '--verified', 'native'];
    const preview = await invoke([...args, ...service]);
    assert.equal(calls.length, 0);
    const receipt = await invoke([...args, '--apply', preview.token, ...service]);
    assert.deepEqual(receipt.results.map(r => r.status), ['passed', 'passed', 'passed', 'passed']);
    assert.equal(calls.filter(s => s === '/fixtures/create').length, 1);
    assert.equal(calls.filter(s => s === '/home').length, 2);
    const analysis = await invoke(['run', 'explain', ...common]);
    assert.equal(analysis.profile.spanCount, 4);
    assert.equal(analysis.profile.counts.fixtureReused, 2);
    t.diagnostic(JSON.stringify(receipt.results.map(({ kind, elapsedMs }) => ({ kind, elapsedMs }))));
  });
}

const serviceIdentity = { runId: 'R1', version: 'daily-60281bb', databaseTarget: 'daily',
  instance: 'e764bf50-c570-40f3-aa6d-b6dc489cc8df' };

/** 組合僅供本輪借用的服務參數。 */
function reuseArgs(url, identity = serviceIdentity, verified = 'native') {
  return ['--url', url, '--expect', 'ready', '--verified', verified, '--reuse', JSON.stringify(identity)];
}

/** 以獨立的臨時埠記錄所有連線，連額外的 TCP 預檢也要能辨識。 */
async function reuseServer(t, reply) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push([req.method, req.url, req.headers.authorization, req.headers.cookie]);
    reply(res);
  });
  let connections = 0;
  server.on('connection', () => connections++);
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  server.listen(0, '127.0.0.4');
  await once(server, 'listening');
  return { url: 'http://127.0.0.4:' + server.address().port + '/health', requests, connections: () => connections };
}

/** 固定一份唯讀清單，逐筆等待同管線的回執。 */
async function sessionFixture(t) {
  const { sessionCommand } = await import('../scripts/lib/run-session.mjs');
  const service = await reuseServer(t, res => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ...serviceIdentity, ready: true }));
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-flow-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'test.json');
  const target = new URL(service.url).origin;
  const api = { target, role: 'none', requests: [{ path: '/health', status: 200 }] };
  fs.writeFileSync(file, JSON.stringify({ version: 1, runId: serviceIdentity.runId, kind: 'workflow', spec: { api } }));
  const args = ['--dir', dir, '--run-id', serviceIdentity.runId, '--workflow', 'test.json', '--', ...reuseArgs(service.url)];
  /** 以標準輸入傳入封包，不經 shell 注入參數。 */
  async function send(actions, options = args) {
    const rows = [];
    async function* packets() {
      for (const build of actions) {
        const packet = build(rows);
        yield Buffer.from(JSON.stringify({ action: 'execute', seq: rows.length + 1, ...packet }) + '\n');
      }
    }
    const code = await sessionCommand(options, packets(), row => rows.push(row));
    return { code, rows };
  }
  return { service, file, args, send };
}

/** 只在臨時目錄啟動測試服務，四次健康查詢後或逾時自行結束。 */
async function coldSession(t) {
  const fixture = await sessionFixture(t);
  const { file, args } = fixture;
  const registry = process.env.BDD_RUN_REGISTRY_DIR;
  process.env.BDD_RUN_REGISTRY_DIR = path.join(path.dirname(file), 'registry');
  t.after(() => {
    if (registry === undefined) delete process.env.BDD_RUN_REGISTRY_DIR;
    else process.env.BDD_RUN_REGISTRY_DIR = registry;
  });
  const host = '127.0.0.4';
  const portProbe = http.createServer().listen(0, host);
  await once(portProbe, 'listening');
  const { port } = portProbe.address();
  await new Promise(resolve => portProbe.close(resolve));
  const origin = 'http://' + host + ':' + port;
  const queue = [{ ...serviceIdentity, origin }, { ...serviceIdentity, runId: 'R2',
    origin: 'http://' + host + ':' + (port === 51233 ? 51234 : 51233), instance: 'bdf5a326-6398-4384-af5f-6ea3667685ea' }];
  const program = "const [{origin,...identity}]=JSON.parse(process.env.BDD_PREWARM_QUEUE);" +
    "let count=0;const server=require('node:http').createServer((req,res)=>{" +
    "res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({ready:true,...identity}));" +
    "if(++count===4)server.close()});server.listen(" + port + ",'127.0.0.4');setTimeout(()=>process.exit(),20000).unref()";
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  manifest.spec.api.target = origin;
  fs.writeFileSync(file, JSON.stringify(manifest));
  return { ...fixture, cold: ['--prepare', ...args.slice(0, args.indexOf('--') + 1),
    '--mode', 'native', '--native', JSON.stringify([process.execPath, '-e', program]), '--cpu-limit', '0',
    '--url', origin + '/health', '--expect', 'ready', '--timeout', '15', '--prewarm', JSON.stringify(queue)] };
}

test('同管線冷啟動只允許登記後啟動一次，預覽與套用仍核對首輪身分', async t => {
  const { cold, send } = await coldSession(t);
  const { code, rows } = await send([() => ({ action: 'init' }), () => ({ action: 'prepare' }), () => ({}),
    result => ({ apply: result[2].result.token }), () => ({ action: 'prepare' })], cold);
  assert.equal(rows[1].result.ownership, 'owned');
  assert.equal(rows[1].result.prewarm.firstRunId, serviceIdentity.runId);
  assert.equal(rows[2].result.status, 'preview');
  assert.equal(rows[3].result.status, 'passed');
  assert.equal(rows[3].result.results[0].receipt.ownership, 'borrowed');
  assert.deepEqual(rows[3].result.results[0].receipt.identity, serviceIdentity);
  assert.equal(rows[4].error, 'session-stopped');
  assert.equal(code, 2);
});

test('同管線冷啟動拒絕跨輪、缺清單、非佇列、封包插入命令或越過準備', async t => {
  const { cold, args, send, service } = await coldSession(t);
  await assert.rejects(send([], ['--prepare', ...args]));
  await assert.rejects(send([], cold.slice(0, -2)));
  await assert.rejects(send([], cold.map(value => value === serviceIdentity.runId ? 'other' : value)));
  await assert.rejects(send([], cold.filter(value => !['test.json', '--workflow'].includes(value))));
  await assert.rejects(send([], cold.filter(value => value !== '--prepare')));
  assert.equal((await send([() => ({ action: 'prepare' })], cold)).code, 2);
  assert.equal((await send([() => ({})], cold)).code, 2);
  const invalid = await send([() => ({ action: 'init' }), () => ({ action: 'prepare', native: 'injected' })], cold);
  assert.equal(invalid.rows[1].error, 'session-stopped');
  assert.equal(service.connections(), 0);
});

for (const next of ['execute', 'EOF']) {
  test('同管線冷啟動登記後不得跳過準備直接 ' + next, async t => {
    const { cold, send, service } = await coldSession(t);
    const packets = [() => ({ action: 'init' })];
    if (next !== 'EOF') packets.push(() => ({ action: next }));
    const { code, rows } = await send(packets, cold);
    assert.equal(rows[0].code, 0);
    assert.deepEqual(rows[1], { seq: 2, code: 2, error: 'session-stopped' });
    assert.equal(code, 2);
    assert.equal(service.connections(), 0);
  });
}

test('同管線執行只在預覽確認後查證與操作，各階段回執獨立，禁止重送', async t => {
  const { service, send } = await sessionFixture(t);
  let before;
  const apply = rows => ({ apply: rows[0].result.token });
  const { code, rows } = await send([() => ({}), current => {
    before = service.connections();
    return apply(current);
  }, apply]);
  assert.equal(before, 0);
  assert.equal(rows[0].result.status, 'preview');
  assert.equal(rows[1].result.status, 'passed');
  assert.deepEqual(rows[1].result.results.map(x => x.kind), ['env', 'api']);
  assert.equal(rows[2].error, 'session-stopped');
  assert.equal(code, 2);
  assert.equal(service.requests.length, 2);
});

test('同管線執行拒絕越權參數、失效清單、跳過預覽與工作目錄外檔案', async t => {
  const { service, file, args, send } = await sessionFixture(t);
  for (const packet of [{ file: '../test.json' }, { allowWrite: true }, { apply: 'a'.repeat(64) }, { token: 'secret' }]) {
    assert.equal((await send([() => packet])).code, 2);
  }
  const changed = await send([() => ({}), rows => {
    fs.appendFileSync(file, ' ');
    return { apply: rows[0].result.token };
  }]);
  assert.equal(changed.rows[0].result.status, 'preview');
  assert.equal(changed.rows[1].error, 'session-stopped');
  for (const bad of ['../test.json', 'sub/test.json', file, '--preview']) {
    await assert.rejects(send([], args.map(x => x === 'test.json' ? bad : x)));
  }
  await assert.rejects(send([], args.slice(0, 6)));
  await assert.rejects(send([], [...args, '--native', '[]']));
  await assert.rejects(send([], [...args.slice(0, 4), '--allow-write']));
  assert.equal(service.connections(), 0);
});

test('同管線只有寫入旗標而未開始指定派工時，預覽即拒絕且不連線', async t => {
  const { service, file, args, send } = await sessionFixture(t);
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  const write = { tenant: 'T1', subject: 'S1', databaseTarget: serviceIdentity.databaseTarget,
    resource: 'tasks', group: 'G1', claimId: 'C1' };
  const key = 'T123';
  manifest.spec.api = { ...manifest.spec.api, role: 'writer', write, requests: [{
    method: 'POST', path: '/tasks', status: 201, key, body: { key, title: '本輪' },
    verify: { path: '/tasks/' + key, status: 200, json: [
      { path: ['key'], equals: key }, { path: ['title'], equals: '本輪' },
    ] },
  }] };
  fs.writeFileSync(file, JSON.stringify(manifest));
  const { workflowCommand } = await import('../scripts/lib/workflow-cli.mjs');
  const command = ['execute', '--dir', path.dirname(file), '--run-id', manifest.runId, '--file', file,
    '--preview', '--allow-write', '--', ...reuseArgs(service.url)];
  for (const started of [new Map(), new Map([['C1', 'G2']]), new Map([['C2', 'G1']])]) {
    await assert.rejects(workflowCommand('run', command, { started }), /本管線已開始/);
  }
  const { code, rows } = await send([() => ({})], ['--allow-write', ...args]);
  assert.equal(code, 2);
  assert.equal(rows[0].error, 'session-stopped');
  assert.equal(service.connections(), 0);
});

test('預熱只接受指定的原生服務及首輪健康端點，隔離外部佇列', async () => {
  const { environmentOptions } = await import('../scripts/lib/env-prepare.mjs');
  const { childEnvironment } = await import('../scripts/lib/child-environment.mjs');
  const origin = 'http://127.0.0.4:51234';
  const queue = [{ ...serviceIdentity, origin }, { ...serviceIdentity, runId: 'R2-next',
    origin: 'http://127.0.0.4:51235', instance: 'bdf5a326-6398-4384-af5f-6ea3667685ea' }];
  const args = ['--mode', 'native', '--url', origin + '/health', '--expect', 'ready',
    '--native', '["demo"]', '--prewarm', JSON.stringify(queue)];
  assert.deepEqual(environmentOptions(args).prewarm, queue);
  assert.deepEqual(childEnvironment({ BDD_PREWARM_QUEUE: 'fake', bdd_prewarm_queue: 'other', PATH: 'bin' }), { PATH: 'bin' });
  for (const invalid of [
    [...args, '--probe'], [...args, '--verified', 'native'], args.slice(2),
    args.map(v => v === 'native' ? 'auto' : v), args.map(v => v === 'ready' ? 'other' : v),
    args.map(v => v === origin + '/health' ? queue[1].origin + '/health' : v),
    [...args, '--prewarm', '[]'], [...args.slice(0, -1), '[{"grant":"private-test"}]'],
  ]) assert.throws(() => environmentOptions(invalid), e => !e.message.includes('private-test'));
});

test('預熱首輪查證只用剩餘啟動時間，未收到回應時釋放監聽埠', async t => {
  const { prepareEnvironment } = await import('../scripts/lib/env-prepare.mjs');
  const { checkPort } = await import('../../bdd-environment-prepare/scripts/port-release.mjs');
  const host = '127.0.0.4';
  const server = http.createServer().listen(0, host);
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  const origin = 'http://' + host + ':' + port;
  const queue = [{ ...serviceIdentity, origin }, { ...serviceIdentity, runId: 'R2-next',
    origin: 'http://' + host + ':' + (port === 51235 ? 51236 : 51235), instance: 'bdf5a326-6398-4384-af5f-6ea3667685ea' }];
  const program = "let first=true;require('node:http').createServer((req,res)=>{" +
    "if(first){first=false;res.end('ready')}}).listen(" + port + ",'127.0.0.4');setTimeout(()=>process.exit(),20000)";
  // 模擬第一個成功回應已用掉 9.9 秒。第二次查證保留真實的中止訊號與連線。
  let now = Date.now();
  const request = globalThis.fetch, timeout = AbortSignal.timeout, budgets = [];
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async (...args) => {
    const response = await request(...args);
    if (response.ok) now += 9900;
    return response;
  });
  t.mock.method(AbortSignal, 'timeout', ms => {
    budgets.push(ms);
    return timeout(ms);
  });
  await assert.rejects(prepareEnvironment(['--mode', 'native', '--url', origin + '/health', '--expect', 'ready',
    '--native', JSON.stringify([process.execPath, '-e', program]), '--prewarm', JSON.stringify(queue),
    '--timeout', '10', '--max-timeout', '10', '--cpu-limit', '0']), /無法核實/);
  t.mock.restoreAll();
  assert.equal((await checkPort(host, port, undefined, 3000)).occupied, false);
  assert.equal(budgets.at(-1), 100);
});

test('嚴格借用在預覽只解析身分，每次執行只查一次健康狀態且無釋放權', async t => {
  const { environmentOptions, prepareEnvironment } = await import('../scripts/lib/env-prepare.mjs');
  const service = await reuseServer(t, res => {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ...serviceIdentity, ready: true }));
  });
  for (const mode of ['native', 'docker', 'podman', 'external']) {
    const args = reuseArgs(service.url, serviceIdentity, mode);
    const before = service.connections();
    assert.deepEqual(environmentOptions(args).reuse, serviceIdentity);
    assert.equal(service.connections(), before);
    const result = await prepareEnvironment(args);
    assert.equal(result.mode, mode);
    assert.equal(result.ownership, 'borrowed');
    assert.equal(result.reused, true);
    assert.deepEqual(result.identity, serviceIdentity);
    assert.equal(Object.hasOwn(result, 'resource'), false);
    assert.equal(result.attempts, 1);
    assert.deepEqual(result.status, [200]);
    assert.ok(result.totalMs >= result.readyMs && result.readyMs >= 0);
    assert.equal(service.connections(), before + 1);
    assert.deepEqual(service.requests.at(-1), ['GET', '/health', undefined, undefined]);
  }
  assert.equal(service.requests.length, 4);
});

test('嚴格借用拒絕額外旗標、非標準隔離網址、重複或無效身分，錯誤不回顯參數', async () => {
  const { environmentOptions } = await import('../scripts/lib/env-prepare.mjs');
  const url = 'http://127.0.0.2:51234/health';
  const args = reuseArgs(url);
  const json = args.at(-1);
  assert.deepEqual(environmentOptions(args).reuse, serviceIdentity);
  for (const invalid of [
    ...['/other', '/x/../health', '/health?private-test', '/health#', '/health/']
      .map(path => reuseArgs(url.replace('/health', path))),
    ...['127.0.0.1', '127.0.0.255', '127.0.0.02', '127.2', 'localhost', 'private-test@127.0.0.2']
      .map(host => reuseArgs(url.replace('127.0.0.2', host))),
    ...['0', '80', '06500', '65536'].map(port => reuseArgs(url.replace('51234', port))),
    reuseArgs(url.replace('http:', 'https:')), reuseArgs(url, serviceIdentity, 'auto'),
    args.filter(item => !['--verified', 'native'].includes(item)),
    args.map(item => item === 'ready' ? 'ok' : item),
    ...[['--mode', 'native'], ['--probe'], ['--path', '/health'], ['--timeout', '1'], ['--dir', '.'],
      ['--native', '[]'], ['--verified', 'native'], ['--reuse', json], ['--private-test'], ['--']]
      .map(extra => [...args, ...extra]),
    ...['', 'null', '[]', '{"private-test":', json.replace('{', '{"run\\u0049d":"private-test",')]
      .map(raw => [...args.slice(0, -1), raw]),
    ...[{ runId: undefined }, { version: 'private-test/value' }, { runId: 'a'.repeat(97) },
      { databaseTarget: 1 }, { more: 'private-test' }, { instance: [serviceIdentity.instance] },
      { instance: serviceIdentity.instance.replace('-40f3', '-30f3') },
      { instance: serviceIdentity.instance.replace('-aa6d', '-0a6d') }]
      .map(value => reuseArgs(url, { ...serviceIdentity, ...value })),
  ]) assert.throws(() => environmentOptions(invalid), error => !error.message.includes('private-test'), JSON.stringify(invalid));
});

test('嚴格借用拒絕回應漂移、重新導向、混淆標頭、重複鍵、超量和斷線，不重試或洩漏原文', async t => {
  const { prepareEnvironment } = await import('../scripts/lib/env-prepare.mjs');
  const ready = { ready: true, ...serviceIdentity };
  const json = JSON.stringify(ready);
  const type = { 'Content-Type': 'application/json' };
  let reply;
  const service = await reuseServer(t, res => reply(res));
  for (const invalid of [
    ...[{ ready: false }, { ready: 'true' }, { runId: 'R2' }, { version: 'other' }, { databaseTarget: 'other' },
      { instance: serviceIdentity.instance.replace('e764', 'd764') }, { instance: undefined }, { extra: 'private-test' }]
      .map(item => ({ body: JSON.stringify({ ...ready, ...item }) })),
    { status: 302, headers: { ...type, Location: '/private-test' } },
    { status: 200, headers: { ...type, Location: '/private-test' } }, { status: 503 },
    { headers: {} }, { headers: { 'Content-Type': 'application/jsonp' } },
    { headers: { 'Content-Type': ['application/json', 'text/plain'] } },
    { headers: { 'Content-Type': 'application/json; charset=latin1' } },
    { headers: { ...type, 'Set-Cookie': 'private-test=1' } },
    { body: json.replace('{', '{"ready":false,') }, { body: '{"private-test":' },
    { body: json.padEnd(4097) }, { drop: true },
  ]) {
    const { status = 200, headers = type, body = json, drop } = invalid;
    const count = service.connections();
    reply = res => {
      if (drop) return res.destroy();
      res.writeHead(status, headers);
      res.write(body.slice(0, 8));
      res.end(body.slice(8));
    };
    await assert.rejects(prepareEnvironment(reuseArgs(service.url)), error => !error.message.includes('private-test'),
      JSON.stringify(invalid));
    assert.equal(service.connections(), count + 1);
    assert.equal(service.requests.length, count + 1);
    assert.equal(service.requests.at(-1)[1], '/health');
  }
});

test('嚴格借用收到未結束的回應也會逾時中止', { timeout: 10000 }, async t => {
  const { prepareEnvironment } = await import('../scripts/lib/env-prepare.mjs');
  const service = await reuseServer(t, res => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{');
  });
  await assert.rejects(prepareEnvironment(reuseArgs(service.url)));
  assert.equal(service.connections(), 1);
});
