import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { MessageChannel } from 'node:worker_threads';
import test from 'node:test';
import { planUiBatch } from '../scripts/lib/ui-cli-batch.mjs';
import { dynamicGrant, runDynamic } from '../scripts/lib/ui-dynamic.mjs';

/** 建立同一個租戶與角色的兩段唯讀操作。 */
function task(origin = 'http://127.0.0.4:8080') {
  return {
    url: origin + '/account', version: 'build-1', tenant: 'org1',
    auth: { role: 'reader', subject: 'member1', ready: 'h1', readPaths: ['/rpc/read'] },
    batches: [
      { id: 'initial', steps: [{ id: 'title', action: 'contains', selector: 'h1', expected: '報表' }] },
      { id: 'expand', steps: [
        { id: 'open', action: 'click', selector: 'button#show' },
        { id: 'data', action: 'text', selector: '#result', expected: '一筆' },
      ] },
    ],
  };
}

/** 隔離本程序的測試授權設定，結束時還原。 */
function credentials(t, origin) {
  const settings = {
    BDD_UI_TOKEN: 'canary-' + randomUUID(), BDD_UI_ORIGIN: origin, BDD_UI_ROLE: 'reader',
    BDD_UI_SUBJECT: 'member1', BDD_UI_TENANT: 'org1', BDD_UI_READ_PATHS: '["/rpc/read"]',
  };
  for (const [key, value] of Object.entries(settings)) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  return settings;
}

test('登入唯讀授權設定格式錯誤不得回顯來源', t => {
  credentials(t, 'http://127.0.0.4:8080');
  process.env.BDD_UI_READ_PATHS = 'sensitive-invalid';
  assert.throws(() => dynamicGrant(task()), error => !error.message.includes('sensitive'));
});

test('動態預覽只回傳數量並拒絕跨槽、額外機密、任意腳本、危險選擇器與不明路徑', () => {
  assert.deepEqual(planUiBatch(task(), 'R1').summary, { batches: 2, steps: 3, clicks: 1 });
  for (const change of [
    s => { s.batches[1].steps[1] = { id: 'hidden', action: 'hidden', selector: '#old' }; },
    s => { s.batches[1].steps.splice(1, 0, { id: 'again', action: 'click', selector: 'button#show' }); },
    s => { s.url = 'http://127.0.0.1:8080/'; },
    s => { s.auth.token = 'canary'; },
    s => { s.auth.role = 'anonymous'; },
    s => { s.auth.subject = ''; },
    s => { s.auth.ready = 'h1 >> secret'; },
    s => { s.auth.readPaths = ['/rpc/../write']; },
    s => { s.auth.readPaths = ['/_bdd/authorize']; },
    s => { s.auth.readPaths = ['/rpc/a?query']; },
    s => { s.auth.readPaths = ['/rpc/a', '/rpc/a']; },
    s => { s.batches[0].steps[0].expected = ' '; },
    s => { s.batches[1].steps[0].selector = '#submit'; },
    s => { s.batches[1].steps[1].action = 'run-code'; },
  ]) {
    const spec = task();
    change(spec);
    assert.throws(() => planUiBatch(spec, 'R1'), /UI 批次計畫不符/);
  }
});

test('只有登入後第二段起可指定同源文件或重新載入同一頁，最後一段也須檢查', () => {
  const spec = task();
  spec.batches[1].visit = '/app/today/';
  spec.batches.push({ id: 'reload', visit: '/app/today/', steps: spec.batches[0].steps });
  assert.deepEqual(planUiBatch(spec, 'R1').summary, { batches: 3, steps: 4, clicks: 1 });
  for (const visit of [undefined, null, true, '', 'today', '//127.0.0.4:8080/app', 'http://127.0.0.4:8080/account',
    'https://example.test/', '/app//today/', '/app/../today', '/app/./today', '/app/%2e', '/app?q', '/#a',
    '/\\app', '/_bdd', '/_BdD/session', '/_bdd/authorize', '/%5fbdd/', '/' + 'a'.repeat(512)]) {
    spec.batches[2].visit = visit;
    assert.throws(() => planUiBatch(spec, 'R1'), /UI 批次計畫不符/);
  }
  spec.batches[2].visit = '/';
  spec.batches[0].visit = '/account';
  assert.throws(() => planUiBatch(spec, 'R1'), /UI 批次計畫不符/);
  delete spec.batches[0].visit;
  spec.batches[2].url = '/other';
  assert.throws(() => planUiBatch(spec, 'R1'), /UI 批次計畫不符/);
  const anonymous = { url: spec.url, tenant: 'org1', version: 'build-1', batches: ['first', 'second'].map(id =>
    ({ id, steps: [{ id: 'title', action: 'visible', selector: 'h1' }] })) };
  assert.doesNotThrow(() => planUiBatch(anonymous, 'R1'));
  anonymous.batches[1].visit = '/app/today/';
  assert.throws(() => planUiBatch(anonymous, 'R1'), /UI 批次計畫不符/);
});

test('預覽拒絕單條合法但組裝後超長的路徑，並計入實際輪次長度', () => {
  const spec = task();
  spec.auth.readPaths = Array.from({ length: 32 }, (_, i) => ('/rpc/' + i).padEnd(256, 'x'));
  assert.throws(() => planUiBatch(spec, 'R'), /UI 批次計畫不符/);
  // 不綁定原始碼換行格式，找出短輪次可接受、長輪次會超限的邊界。
  for (let size = 255; size >= 128; size--) {
    spec.auth.readPaths = spec.auth.readPaths.map(path => path.slice(0, size));
    try { planUiBatch(spec, 'R'); } catch { continue; }
    assert.throws(() => planUiBatch(spec, 'R'.repeat(96)), /UI 批次計畫不符/);
    return;
  }
  assert.fail('未找到可接受的短輪次清單');
});

test('預覽依 JSON 跳脫後的長度檢查最後一段，保留等長的一般文字', () => {
  const spec = task();
  spec.batches[1].steps = Array.from({ length: 6 }, (_, i) =>
    ({ id: 'data' + i, action: 'text', selector: '#result', expected: 'a'.repeat(512) }));
  assert.doesNotThrow(() => planUiBatch(spec, 'R1'));
  for (const step of spec.batches[1].steps) step.expected = '\u0000'.repeat(512);
  assert.throws(() => planUiBatch(spec, 'R1'), /UI 批次計畫不符/);
});

test('拒絕任何未獨立授權的角色、使用者、租戶、服務、資料路徑或空白憑證', async t => {
  const settings = credentials(t, 'http://127.0.0.4:8080');
  for (const key of Object.keys(settings)) {
    process.env[key] = key === 'BDD_UI_READ_PATHS' ? '["/other"]' : ' ';
    const result = await planUiBatch(task(), 'R1').execute();
    assert.equal(result.reason, 'authorization');
    assert.ok(result.items.every(item => item.status === 'not-run'));
    process.env[key] = settings[key];
  }
});

test('宿主拒絕無效的挑戰碼、重導、重複鍵及其他使用者的回應，沒有授權重送', async t => {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    if (requests.length === 1) return res.writeHead(307, { location: '/redirect' }).end();
    if (requests.length === 3) return res.writeHead(200, { 'Content-Type': 'application/json' }).end(
      '{"runId":"R1","version":"build-1","tenant":"org1","role":"other","r\\u006fle":"reader","subject":"member1"}');
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      runId: 'R1', version: 'build-1', tenant: 'org1', role: 'reader', subject: 'other',
    }));
  });
  server.listen(0, '127.0.0.4');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = 'http://127.0.0.4:' + server.address().port;
  credentials(t, origin);
  const target = { ...task(origin), runId: 'R1' };
  await assert.rejects(dynamicGrant(target)('bad'));
  assert.deepEqual(requests, []);
  await assert.rejects(dynamicGrant(target)(randomUUID()));
  await assert.rejects(dynamicGrant(target)(randomUUID()));
  await assert.rejects(dynamicGrant(target)(randomUUID()));
  assert.deepEqual(requests, ['/_bdd/authorize', '/_bdd/authorize', '/_bdd/authorize']);
});

/** 以固定 CLI 回覆驗證宿主核對順序、命令長度和關閉責任。 */
function replay(t, { batches, ...spec }, replies, cleanupError = false) {
  const { port1, port2 } = new MessageChannel();
  t.after(() => { port1.close(); port2.close(); });
  port1.once('message', () => port1.postMessage(true));
  const output = [randomUUID(), ...replies];
  const calls = [];
  let closed = 0;
  const budgets = [];
  const session = {
    name: 'isolated',
    runCode: async (code, units) => {
      budgets.push(units);
      calls.push(code);
      return { result: JSON.stringify(output.shift()) };
    },
    close: async () => { closed++; if (cleanupError) throw Error('cleanup'); },
  };
  t.after(() => assert.equal(closed, 1));
  const result = runDynamic({
    batches, target: { ...spec, runId: 'R1' }, open: () => session, setPhase: () => {}, port: port2,
  });
  return { calls, result, budgets };
}

/** 讓第二份文件在核對身分的途中發出唯讀查詢，不依賴機器或網路快慢。 */
async function concurrentRead(t, fault) {
  const { batches, ...target } = task();
  batches[1] = { id: 'reload', visit: '/account', steps: batches[0].steps };
  const { port1, port2 } = new MessageChannel();
  t.after(() => { port1.close(); port2.close(); });
  port1.once('message', () => port1.postMessage(true));
  const origin = new URL(target.url).origin;
  const cookie = { name: 'test', value: randomUUID(), httpOnly: true };
  const identity = { runId: 'R1', version: target.version, tenant: target.tenant, role: 'reader', subject: 'member1' };
  let url = 'about:blank', intercept, release, rpc, clock = 0;
  let sessions = 0, documents = 0, checks = 0;
  /** 僅模擬核准的導覽和唯讀請求，在等待查詢時才放行傳輸。 */
  function dispatch(main) {
    const address = main ? target.url : origin + '/rpc/read';
    const headers = main ? { 'content-type': 'text/html', 'x-run': 'R1', 'x-build': target.version,
      'x-tenant': target.tenant, 'x-role': 'reader', 'x-subject': 'member1' } : {};
    const response = { status: () => 200, url: () => address, ok: () => fault !== 'denied', headers: () => headers };
    return intercept({
      request: () => ({ method: () => main ? 'GET' : 'POST', isNavigationRequest: () => main,
        frame: () => page, resourceType: () => main ? 'document' : 'fetch', url: () => address,
        redirectedFrom: () => null, headers: () => ({}) }),
      fetch: () => main ? response : new Promise(resolve => { release = () => resolve(response); }),
      fulfill: async () => {},
    });
  }
  const context = {
    pages: () => [page], cookies: () => sessions ? [cookie] : [],
    routeWebSocket() {}, route(pattern, handler) { intercept = handler; }, on() {},
    request: { get(endpoint) {
      const body = sessions++ ? { ...identity } : { challenge: randomUUID() };
      if (documents === 2 && ++checks === 1) {
        rpc = dispatch(false);
        if (fault === 'drift') body.subject = 'other';
      }
      return { url: () => endpoint, status: () => 200, headers: () => ({ 'content-type': 'application/json' }),
        text: () => JSON.stringify(body) };
    } },
  };
  const page = {
    context: () => context, url: () => url, frames: () => [page], mainFrame: () => page, on() {},
    locator: () => ({ isVisible: () => true, waitFor() {}, innerText: () => '報表' }),
    async goto(destination) {
      documents++;
      await dispatch(true);
      url = destination;
      return { status: () => 200, url: () => url };
    },
    async waitForTimeout(ms) {
      clock += ms;
      if (fault !== 'timeout') { release(); await rpc; }
    },
  };
  const session = {
    name: 'isolated', close() { release?.(); },
    /** 只執行此測試由固定參數產生的 CLI 命令，使用受控時鐘驗證期限。 */
    async runCode(code) {
      const command = runInNewContext(code, { Date: { now: () => clock } },
        { contextCodeGeneration: { strings: false, wasm: false } });
      return { result: JSON.stringify(await command(page)) };
    },
  };
  const result = runDynamic({ batches, target: { ...target, runId: 'R1' }, open: () => session,
    setPhase: () => {}, port: port2 });
  if (fault) await assert.rejects(result, error => error.completed.length === 1);
  else assert.deepEqual((await result).map(row => row.id), ['initial', 'reload']);
  assert.equal(documents, 2);
  assert.equal(checks, fault ? 1 : 3);
  if (fault === 'timeout') assert.equal(clock, 6000);
}

test('核對身分途中新增唯讀查詢只重查身分，不重送第二次導覽', t => concurrentRead(t));
for (const fault of ['denied', 'drift', 'timeout']) {
  test('核對身分途中新增唯讀查詢仍拒絕異常 ' + fault, t => concurrentRead(t, fault));
}

test('兩段短操作僅需挑戰與一次合併呼叫，長清單依命令上限拆分', async t => {
  const spec = task();
  spec.batches[1].visit = '/app/today/';
  const short = replay(t, spec, [[
    { id: 'initial', rows: [{ id: 'title', passed: true }] },
    { id: 'expand', rows: [{ id: 'open', passed: true }, { id: 'data', passed: true }] },
  ]]);
  assert.deepEqual((await short.result).map(item => item.id), ['initial', 'expand']);
  assert.equal(short.calls.length, 2);
  assert.deepEqual(short.budgets, [1, 4]);
  assert.ok(short.calls[1].includes('/app/today/'));
  const steps = Array.from({ length: 12 }, (_, i) => ({
    id: 's' + i, action: 'text', selector: '#result', expected: '\\'.repeat(180) + 'a'.repeat(330),
  }));
  spec.batches = [{ id: 'one', steps }, { id: 'two', steps }];
  assert.doesNotThrow(() => planUiBatch(spec, 'R1'));
  const rows = steps.map(({ id }) => ({ id, passed: true }));
  const large = replay(t, spec, [[{ id: 'one', rows }], [{ id: 'two', rows }]]);
  assert.deepEqual((await large.result).map(item => item.id), ['one', 'two']);
  assert.equal(large.calls.length, 3);
  assert.ok(large.calls.every(code => code.length <= 14000));
});

test('子程序逾時額度只能由動態操作在上限內調整', async () => {
  const { runPlaywrightCli } = await import('../scripts/lib/worktree-cli.mjs');
  for (const units of [0, 1.5, 9, Infinity]) {
    await assert.rejects(runPlaywrightCli('budget', ['run-code'], { units }), /操作數/);
  }
  await assert.rejects(runPlaywrightCli('budget', ['list'], { units: 2 }), /僅合併操作/);
});

/** 隔離 CLI 路徑、全域設定及本輪監控工具目錄，讓各種啟動路徑可單獨核對。 */
async function cliFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'dynamic-cli-'));
  const originalPath = process.env.PATH;
  for (const key of ['USERPROFILE', 'HOME', 'TMP', 'TEMP']) {
    const original = process.env[key];
    process.env[key] = root;
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }
  t.after(async () => {
    process.env.PATH = originalPath;
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const pkg = join(root, 'node_modules/@playwright/cli');
  const core = join(pkg, 'node_modules/playwright-core');
  const client = join(core, 'lib/tools/cli-client');
  await mkdir(client, { recursive: true });
  await writeFile(join(root, 'playwright-cli.cmd'), '');
  await writeFile(join(core, 'package.json'), JSON.stringify({ version: '1.66.0-alpha-2026-11-18' }));
  const log = join(root, 'calls');
  const record = `const record = command => require('node:fs').appendFileSync(${JSON.stringify(log)}, command + '\\n');`;
  process.env.PATH = root + delimiter + originalPath;
  return { root, pkg, client, log, record };
}

test('動態管線只在版本及設定相容時共用 list 與 open 工作端，碰撞或查詢失敗不開啟也不關閉', { skip: process.platform !== 'win32' }, async t => {
  const { root, pkg, client, log, record } = await cliFixture(t);
  await writeFile(join(pkg, 'playwright-cli.js'), record + `
    const [session, command] = process.argv.slice(2);
    const files = require('node:fs').readdirSync(require('node:os').tmpdir());
    if (command === 'list' && files.some(name => name.startsWith('bdd-resident-job-'))) record('prewarm');
    record(command);
    const browsers = files.includes('collision') ? [{ name: session.slice(3) }] : [];
    console.log(JSON.stringify(command === 'list' ? { browsers } : { session: session.slice(3), status: 'closed' }));
  `);
  await writeFile(join(client, 'program.js'), record + `
    exports.parseArgs = args => args;
    let checked;
    exports.program = async ({ args }) => {
      record('resident-' + args[1]);
      if (args[1] === 'list') {
        const files = require('node:fs').readdirSync(require('node:os').tmpdir());
        if (files.some(name => name.startsWith('bdd-resident-job-'))) record('job');
        checked = args[0];
        const browsers = files.includes('collision') ? [{ name: checked.slice(3) }] : [{ name: 'other' }];
        if (files.includes('malformed')) return console.log(JSON.stringify({ browsers: [{}] }));
        if (!files.includes('listError')) return console.log(JSON.stringify({ browsers }));
      }
      if (args[1] === 'open' && checked !== args[0]) record('different-worker');
      console.log(JSON.stringify({ isError: true }));
    };
  `);
  credentials(t, 'http://127.0.0.4:8080');
  for (const [version, mode, expected] of [
    ['0.1.26', 'unsupported', ['list', 'open', 'close']],
    ['0.1.25', 'resident', ['resident-list', 'job', 'resident-open', 'close']],
    ['0.1.25', 'collision', ['resident-list', 'job']],
    ['0.1.25', 'malformed', ['resident-list', 'job']],
    ['0.1.25', 'listError', ['resident-list', 'job']],
    ['0.1.25', 'custom', ['list', 'open', 'close']],
  ]) {
    const temp = join(root, mode);
    await mkdir(temp);
    process.env.TMP = process.env.TEMP = temp;
    await writeFile(join(temp, mode), '');
    if (mode === 'custom') {
      await mkdir(join(root, '.playwright'), { recursive: true });
      await writeFile(join(root, '.playwright/cli.config.json'), JSON.stringify({ timeouts: { settle: 200 } }));
    }
    await writeFile(log, '');
    await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: '@playwright/cli', version }));
    const result = await planUiBatch(task(), 'R1').execute();
    assert.equal(result.status, 'blocked');
    assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), expected);
  }
});

test('動態回執分開記錄開啟、登入與首批耗時，授權失敗時只記錄開啟', { skip: process.platform !== 'win32' }, async t => {
  const { pkg } = await cliFixture(t);
  const challenge = randomUUID();
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      runId: 'R1', version: 'build-1', tenant: 'org1', role: 'reader', subject: 'member1',
    }));
  });
  server.listen(0, '127.0.0.4');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = 'http://127.0.0.4:' + server.address().port;
  credentials(t, origin);
  const spec = task(origin);
  spec.batches.length = 1;
  await writeFile(join(pkg, 'playwright-cli.js'), `
    const [name, command] = process.argv.slice(2);
    const session = name.slice(3);
    const fs = require('node:fs');
    const reply = { list: { browsers: [] }, open: { session, pid: process.pid }, close: { session, status: 'closed' } };
    if (command === 'run-code') {
      const first = !fs.existsSync('started');
      fs.writeFileSync('started', '');
      reply[command] = { result: JSON.stringify(first ? '${challenge}' :
        [{ id: 'initial', rows: [{ id: 'title', passed: true }] }]) };
    }
    console.log(JSON.stringify(reply[command]));
  `);
  const result = await planUiBatch(spec, 'R1').execute();
  assert.equal(result.status, 'passed');
  assert.deepEqual(Object.keys(result.timings).sort(), ['firstBatchMs', 'loginMs', 'openMs']);
  assert.ok(result.timings.loginMs <= result.timings.firstBatchMs);
  assert.ok(Object.values(result.timings).every(value => Number.isSafeInteger(value) && value >= 0));
  assert.doesNotMatch(JSON.stringify(result), /canary|member1|報表|127\.0/);
  const denied = await planUiBatch(spec, 'R2').execute();
  assert.equal(denied.reason, 'authorization');
  assert.deepEqual(Object.keys(denied.timings), ['openMs']);
});

test('多次點擊即使命令很短也要分段，避免四段共用九十秒', async t => {
  const spec = task();
  spec.batches = Array.from({ length: 4 }, (_, n) => ({
    id: 'batch' + n, steps: Array.from({ length: 6 }, (_, i) => [
      { id: 'go' + i, action: 'click', selector: 'button.go' },
      { id: 'ok' + i, action: 'text', selector: '#status', expected: 'ok' },
    ]).flat(),
  }));
  assert.doesNotThrow(() => planUiBatch(spec, 'R1'));
  const replies = spec.batches.map(batch => [{ id: batch.id, rows: batch.steps.map(s => ({ id: s.id, passed: true })) }]);
  const { result, calls, budgets } = replay(t, spec, replies);
  assert.equal((await result).length, 4);
  assert.equal(calls.length, 5);
  assert.deepEqual(budgets, [1, 2, 1, 1, 1]);
});

test('合併回執缺段、錯置或步驟不完整時，僅保留已核對的區段', async t => {
  const first = { id: 'initial', rows: [{ id: 'title', passed: true }] };
  const failed = { id: 'open', passed: false };
  const extra = { id: 'data', passed: true };
  for (const reply of [[first], [first, first], [first, { id: 'expand', rows: [{ id: 'open', passed: true }] }],
    [first, { id: 'expand', rows: [failed, extra] }]]) {
    const { result, calls } = replay(t, task(), [reply]);
    await assert.rejects(result, error => {
      assert.deepEqual(error.completed.map(item => item.id), ['initial']);
      assert.equal(error.stepId, undefined);
      return true;
    });
    assert.equal(calls.length, 2);
  }
});

test('斷言失敗且工作階段關閉失敗，保留已完成區段與錯誤步驟', async t => {
  const rows = [{ id: 'open', passed: true }, { id: 'data', passed: false }];
  const { result } = replay(t, task(), [[
    { id: 'initial', rows: [{ id: 'title', passed: true }] }, { id: 'expand', rows },
  ]], true);
  await assert.rejects(result, error => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.completed[0]?.id, 'initial');
    assert.equal(error.batchId, 'expand');
    assert.equal(error.stepId, 'data');
    assert.deepEqual(error.steps, rows);
    return true;
  });
});

/** 僅以記憶體模擬一次性登入與資料服務。所有對外請求都必須留在本次隨機埠。 */
async function localPage(t, fault, configure) {
  const challenge = randomUUID();
  const cookie = 'session=' + randomUUID();
  const identity = { runId: 'R1', version: 'build-1', tenant: 'org1', role: 'reader', subject: 'member1' };
  const requests = [];
  let authorized = false;
  let checks = 0;
  const server = createServer(async (req, res) => {
    const { url, method, headers } = req;
    requests.push(method + ' ' + url);
    res.setHeader('Content-Type', 'application/json');
    if (url === '/_bdd/authorize') {
      let body = '';
      for await (const chunk of req) body += chunk;
      authorized = method === 'POST' && headers.authorization === 'Bearer ' + settings.BDD_UI_TOKEN &&
        body === JSON.stringify({ challenge }) && !headers.cookie;
      if (authorized) return res.end(JSON.stringify(identity));
    }
    if (headers.authorization) return res.writeHead(403).end();
    if (url === '/_bdd/session' && !authorized && !headers.cookie) {
      res.setHeader('Set-Cookie', cookie + '; Path=/; HttpOnly; SameSite=Strict');
      return res.end(JSON.stringify({ challenge }));
    }
    if (!authorized || headers.cookie !== cookie) return res.writeHead(403).end();
    if (url === '/_bdd/session') {
      if (++checks === 3 && fault === 'identity') identity.subject = 'other';
      if (checks === 4 && fault === 'beforeVisit') identity.tenant = 'other';
      if (checks === 5 && fault === 'afterVisit') identity.version = 'other';
      if (checks === 3 && fault === 'duplicate') return res.end('{"role":"other",' + JSON.stringify(identity).slice(1));
      if (checks === 3 && fault === 'cookie') res.setHeader('Set-Cookie', cookie + '; Path=/; HttpOnly; SameSite=Strict');
      return res.end(JSON.stringify(identity));
    }
    if (url === '/app/today/' && fault === 'visitRedirect') return res.writeHead(302, { location: '/other' }).end();
    if (url === '/app/today/' && fault === 'visitCookie') res.setHeader('Set-Cookie', cookie + '; Path=/; HttpOnly');
    if (url === '/account' || url === '/app/today/') {
      const today = url === '/app/today/';
      res.writeHead(200, {
        'Content-Type': 'text/html;charset=utf-8', 'x-run': today && fault === 'visitRun' ? 'R2' : 'R1',
        'x-build': 'build-1', 'x-tenant': 'org1',
        'x-role': 'reader', 'x-subject': fault === 'header' ? 'other' : 'member1',
      });
      if (today && fault === 'visitReady') return res.end('<h1 hidden>我的報表</h1><p>無法就緒</p>');
      return res.end('<h1>等待</h1><button id="show" type="' + (fault === 'submit' ? 'submit' : 'button') +
        '">檢視</button><p id="result">' + (fault === 'stale' ? '一筆' : '') + '</p><script src="/app.js"></script>');
    }
    if (url === '/app.js') {
      res.setHeader('Content-Type', 'text/javascript');
      const initial = fault === 'slow' ? 'fetch("/rpc/initial", {method:"POST"});' : '';
      return res.end(initial + 'setTimeout(() => document.querySelector("h1").innerText = "我的報表", 200);' +
        'document.querySelector("button").onclick = async () => {' +
        'const response = await fetch("' + (fault === 'write' ? '/rpc/write' : '/rpc/read') + '",{method:"POST"});' +
        'document.querySelector("#result").innerText = await response.json() };');
    }
    if (url === '/rpc/initial') return setTimeout(() => res.end('{}'), 3500);
    if (url === '/rpc/read') {
      if (fault === 'stale') return setTimeout(() => res.end('"兩筆"'), 900);
      if (fault === 'redirect') return res.writeHead(307, { location: '/rpc/write' }).end();
      return res.end('"一筆"');
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.4');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = 'http://127.0.0.4:' + server.address().port;
  const settings = credentials(t, origin);
  const spec = task(origin);
  if (fault === 'slow') {
    spec.auth.readPaths.push('/rpc/initial');
    process.env.BDD_UI_READ_PATHS = '["/rpc/read","/rpc/initial"]';
  }
  if (fault === 'assertion') spec.batches[1].steps[1].expected = '不同';
  configure?.(spec);
  const plan = planUiBatch(spec, 'R1');
  spec.auth.role = 'changed';
  const result = await plan.execute();
  assert.equal(requests[0], 'GET /_bdd/session', JSON.stringify(result));
  assert.equal(requests[1], 'POST /_bdd/authorize', JSON.stringify(result));
  assert.ok(requests.includes('GET /account'), JSON.stringify({ result, requests }));
  assert.equal((await plan.execute()).reason, 'consumed');
  assert.doesNotMatch(JSON.stringify(result), /canary|session=|member1|報表|一筆|不同|127\.0/);
  assert.ok(!requests.includes('POST /rpc/write'));
  return { result, requests };
}

const live = { skip: process.env.BDD_UI_BATCH_LIVE !== '1' };
test('具名 Chrome 一次授權跨頁，省略 visit 沿用目前 DOM，指定相同路徑重載', live, async t => {
  const { result, requests } = await localPage(t, undefined, spec => {
    spec.batches[1].visit = '/app/today/';
    spec.batches.push({ id: 'reuse', steps: [{ id: 'data', action: 'text', selector: '#result', expected: '一筆' }] },
      { id: 'reload', visit: '/app/today/', steps: [{ id: 'empty', action: 'hidden', selector: '#result' },
        { id: 'title', action: 'contains', selector: 'h1', expected: '報表' }] });
  });
  assert.equal(result.status, 'passed', JSON.stringify({ result, requests }));
  assert.equal(new Set(result.items.map(item => item.evidence.session)).size, 1);
  assert.deepEqual(requests.filter(r => r !== 'GET /_bdd/session'), [
    'POST /_bdd/authorize', 'GET /account', 'GET /app.js', 'GET /app/today/', 'GET /app.js',
    'POST /rpc/read', 'GET /app/today/', 'GET /app.js',
  ]);
});

for (const fault of ['beforeVisit', 'afterVisit', 'visitRun', 'visitRedirect', 'visitCookie', 'visitReady']) {
  test('具名 Chrome 跨頁失敗立即停止、不重登，保留第一段 ' + fault, live, async t => {
    const { result, requests } = await localPage(t, fault, spec => {
      spec.batches[1].visit = '/app/today/';
      spec.batches.push({ id: 'later', visit: '/later', steps: spec.batches[0].steps });
    });
    assert.equal(result.status, 'blocked', JSON.stringify({ result, requests }));
    assert.equal(result.reason, ['beforeVisit', 'afterVisit'].includes(fault) ? 'identity' : 'document');
    assert.deepEqual(result.items.map(row => row.status), ['passed', 'not-run', 'not-run']);
    assert.equal(requests.filter(r => r === 'POST /_bdd/authorize').length, 1);
    assert.equal(requests.filter(r => r === 'GET /app/today/').length, fault === 'beforeVisit' ? 0 : 1);
    assert.ok(!requests.some(r => ['POST /rpc/read', 'GET /other', 'GET /later'].includes(r)));
  });
}
test('具名 Chrome 點擊後必須等查詢與畫面更新，舊值符合但新值不符不得通過', live, async t => {
  const { result, requests } = await localPage(t, 'stale');
  assert.equal(requests.filter(r => r === 'POST /rpc/read').length, 1);
  assert.equal(result.status, 'failed', JSON.stringify(result));
  assert.equal(result.items[1].steps[1].status, 'failed');
});
test('具名 Chrome 等待首屏未完成的 RPC，不因頁面骨架就緒而提前驗收', live, async t => {
  const { result, requests } = await localPage(t, 'slow');
  assert.equal(requests.filter(r => r === 'POST /rpc/initial').length, 1);
  assert.equal(result.status, 'passed', JSON.stringify({ result, requests }));
});
test('具名 Chrome 使用一次性工作階段，等待頁面腳本與唯讀 POST 更新文字', live, async t => {
  const { result, requests } = await localPage(t);
  assert.equal(result.status, 'passed', JSON.stringify({ result, requests }));
  assert.equal(requests.filter(r => r === 'POST /_bdd/authorize').length, 1);
  assert.equal(requests.filter(r => r === 'POST /rpc/read').length, 1);
  assert.ok(requests.filter(r => r === 'GET /_bdd/session').length >= 5);
  assert.ok(result.items.every(row => row.evidence && row.steps.every(step => step.status === 'passed')));
});

for (const fault of ['duplicate', 'cookie', 'header', 'identity', 'write', 'redirect', 'submit', 'assertion']) {
  test('具名 Chrome 拒絕異常並保留已驗區段 ' + fault, live, async t => {
    const { result, requests } = await localPage(t, fault);
    assert.equal(result.status, ['submit', 'assertion'].includes(fault) ? 'failed' : 'blocked', JSON.stringify({ result, requests }));
    if (fault === 'header') assert.ok(!requests.includes('GET /app.js'));
    if (fault === 'identity') assert.ok(requests.includes('GET /app.js'));
    if (fault === 'duplicate' || fault === 'cookie') {
      assert.equal(result.reason, 'identity');
      assert.ok(!requests.includes('POST /rpc/read'));
    }
    if (fault === 'redirect') assert.ok(requests.includes('POST /rpc/read'));
    if (fault === 'write') assert.equal(result.items[0].status, 'passed');
    if (fault === 'submit') assert.ok(!requests.includes('POST /rpc/read'));
    if (fault === 'assertion') assert.deepEqual(result.items.map(row => row.status), ['passed', 'failed']);
  });
}
