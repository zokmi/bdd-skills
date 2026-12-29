import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkPort } from '../scripts/port-release.mjs';
import { selectMode, modes } from '../scripts/select-mode.mjs';
import { readiness, waitForCpu } from '../scripts/readiness.mjs';
import { angularProbe } from '../scripts/angular-probe.mjs';
import { nativeProbeArgs, nativeWakeup } from '../scripts/native-probe.mjs';
import validate from '../../bdd-local-test/scripts/lib/config-validator.mjs';
import { environment } from '../../bdd-local-test/scripts/lib/receipt-validators.mjs';

const root = new URL('../../../', import.meta.url);
const entry = fileURLToPath(new URL(JSON.parse(readFileSync(new URL('package.json', root), 'utf8')).bin.bdd, root));

/** 以套件宣告的 bdd 入口驗證子命令、結束碼及標準輸出。 */
function runEnv(args, cwd) {
  return spawnSync(process.execPath, [entry, 'env', ...args], {
    cwd, encoding: 'utf8', timeout: 25000,
    env: { ...process.env, BDD_API_TOKEN: 'api-test', BDD_FIXTURE_TOKEN: 'fixture-test', BDD_UI_TOKEN: 'ui-test' },
  });
}

test('bdd env 說明不啟動服務，錯誤子命令及無效目標不產生就緒回執', () => {
  for (const args of [['--help'], ['prepare', '--help']]) {
    const help = runEnv(args);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /bdd env prepare/);
    assert.match(help.stdout, /--verified/);
  }
  for (const args of [[], ['unknown'], ['prepare', '--url', 'https://example.invalid:1234', '--expect', 'ready']]) {
    const error = runEnv(args);
    assert.equal(error.status, 1);
    assert.equal(error.stdout, '');
    assert.ok(JSON.parse(error.stderr).error);
  }
});

test('同程序重複核對已驗證的服務，成功及失敗都保留借用服務與原訊號監聽器', async t => {
  const { prepareEnvironment } = await import('../../bdd-local-test/scripts/lib/env-prepare.mjs');
  const server = createHttpServer((req, res) => {
    if (req.url === '/asset') res.statusCode = 204;
    res.end('already-ready');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port;
  const args = Object.freeze(['--url', url, '--mode', 'auto', '--verified', 'external', '--probe']);
  const before = ['SIGINT', 'SIGTERM'].map(name => process.listeners(name));
  await assert.rejects(prepareEnvironment([...args, '--expect', 'wrong']), /identity mismatch/);
  await assert.rejects(prepareEnvironment([...args, '--expect', 'ready', '--path', '//example.invalid']), /Invalid check path/);
  for (const expected of ['already', 'ready']) {
    const result = await prepareEnvironment([...args, '--expect', expected, '--path', '/asset']);
    assert.equal(result.ownership, 'borrowed');
    assert.equal(result.mode, 'external');
    assert.deepEqual(result.status, [200, 204]);
    assert.equal(result.resource, undefined);
    assert.ok(server.listening);
  }
  assert.deepEqual(['SIGINT', 'SIGTERM'].map(name => process.listeners(name)), before);
});

test('only direct Angular one-shot probes disable watching and live reload', () => {
  const args = ['node', 'node_modules/@angular/cli/bin/ng.js', 'serve', '--port', '4201'];
  assert.deepEqual(nativeProbeArgs(args, true, false), [...args, '--watch=false', '--live-reload=false']);
  assert.equal(nativeProbeArgs(args, true, true), args);
  assert.equal(nativeProbeArgs(args, false, false), args);
  for (const argv of [['npm', 'start'], ['node', 'other/ng.js', 'serve'], ['node', args[1], 'build'],
    ...['--poll', '--watch', '--watch=true', '--no-watch', '--live-reload', '--hmr', '--'].map(f => [...args, f])]) {
    assert.equal(nativeProbeArgs(argv, true, false), argv);
  }
});

test('native probes wake on first banner and retain bounded fallback without one', async () => {
  const m = readiness(100, 10000, 10000);
  m.log('❯ Building...', 200);
  m.log('Application bundle generation complete. [1.2 seconds]', 1400);
  m.log('➜  Local: http://127.0.0.1:4201/', 1520);
  m.log('➜  Local: http://127.0.0.1:4201/', 1700);
  assert.deepEqual([m.state.buildStartMs, m.state.buildEndMs, m.state.serverUrlMs], [100, 1300, 1420]);
  const signal = nativeWakeup();
  let woke = false;
  signal.wait(3000).then(() => { woke = true; });
  signal.wake();
  await Promise.resolve();
  assert.equal(woke, true);
  await signal.wait(5);
});

test('stage only compatible Podman probes, never hot reload or ordinary sessions', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'bdd-angular-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const service = {
    image: 'node:22-bookworm-slim', working_dir: '/app', command: ['npm', 'start'],
    healthcheck: { test: ['CMD', 'true'] },
    volumes: [
      { type: 'bind', source: cwd, target: '/app', read_only: true },
      { type: 'volume', target: '/app/node_modules' }, { type: 'volume', target: '/app/.angular' },
    ],
  };
  const options = { mode: 'podman', probe: true, cwd, name: 'other-ui', service };
  assert.equal(angularProbe(options), undefined);
  mkdirSync(join(cwd, 'src'));
  for (const f of ['angular.json', 'package.json', 'package-lock.json', 'tsconfig.json']) {
    writeFileSync(join(cwd, f), '{}');
  }
  assert.match(angularProbe(options), /"other-ui":\s+tmpfs:/);
  for (const mode of ['podman', 'docker']) {
    assert.equal(angularProbe({ ...options, mode, hotReload: true }), undefined);
    assert.equal(angularProbe({ ...options, mode, probe: false }), undefined);
  }
  for (const mode of ['docker', 'native']) assert.equal(angularProbe({ ...options, mode }), undefined);
  for (const invalid of [{ entrypoint: ['custom'] }, { volumes: [] }, { image: 'postgres:17' },
    { volumes: [...service.volumes, { target: '/app/src', type: 'bind' }] }]) {
    assert.equal(angularProbe({ ...options, service: { ...service, ...invalid } }), undefined);
  }
});

test('CLI honors worktree mode, explicit override and probe cleanup', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bdd-mode-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.bdd'));
  writeFileSync(join(dir, '.bdd/config.json'), JSON.stringify({ kit: { startupMode: 'docker' } }));
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  const source = "if(Object.keys(process.env).some(k=>/^BDD_(API|FIXTURE|UI)_TOKEN$/i.test(k)))process.exit(1);" +
    "require('http').createServer((req,res)=>res.end('test-ready')).listen(" +
    port + ",'127.0.0.1');setTimeout(()=>process.exit(),15000)";
  /** 每次探測只指定一個原生啟動命令，服務自行設定最長存活時間。 */
  const probeService = (program, ...extra) => runEnv([
    'prepare', '--url', 'http://127.0.0.1:' + port, '--expect', 'test-ready', '--probe',
    '--native', JSON.stringify([process.execPath, '-e', program]), '--timeout', '10', '--cpu-limit', '0', ...extra,
  ], dir);
  /** 使用正常服務測試啟動模式與錯誤參數。 */
  const launch = (...extra) => probeService(source, ...extra);
  assert.match(launch('--native', '[]').stderr, /--native 不可重複指定/);
  assert.match(launch().stderr, /docker: missing Compose inputs/);
  for (const mode of ['auto', 'native']) {
    const result = launch('--mode', mode);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).portWaitMs, 0);
    assert.equal(JSON.parse(result.stdout).mode, 'native');
    assert.equal(JSON.parse(result.stdout).ownership, 'owned');
    assert.equal((await checkPort('127.0.0.1', port, undefined, 3000)).occupied, false);
  }
  assert.match(launch('--mode', 'native', '--requires', 'absent').stderr, /missing native dependency/);
  assert.match(launch('--mode', 'native', '--max-timeout', '5').stderr, /Invalid timeout/);
  for (const value of ['-1', '301', 'NaN', '0.5']) {
    assert.match(launch('--port-wait=' + value).stderr, /Invalid --port-wait/);
  }
  const retry = "let count=0;require('http').createServer((req,res)=>{" +
    "if(req.url==='/asset' && !count++)res.statusCode=503;res.end('test-ready')" +
    "}).listen(" + port + ",'127.0.0.1');setTimeout(()=>process.exit(),15000)";
  const recovered = probeService(retry, '--mode', 'native', '--path', '/asset');
  assert.equal(recovered.status, 0, recovered.stderr);
  const result = JSON.parse(recovered.stdout);
  assert.deepEqual(result.status, [200, 200]);
  assert.ok(result.readyMs > result.firstHttpMs && result.totalMs >= result.readyMs);
});

test('port guard waits for release without replacing or borrowing an unknown listener', async t => {
  const host = '127.0.0.1';
  const server = createServer(socket => socket.destroy());
  await new Promise(resolve => server.listen(0, host, resolve));
  t.after(() => { if (server.listening) server.close(); });
  const { port } = server.address();
  assert.deepEqual(await checkPort(host, port, 'native', 10000), { occupied: true, portWaitMs: 0 });
  await assert.rejects(checkPort(host, port, undefined, 0), /Occupied endpoint/);
  await assert.rejects(checkPort(host, port, undefined, 350), /Occupied endpoint/);
  assert.ok(server.listening);
  server.once('connection', () => server.close());
  const released = await checkPort(host, port, undefined, 5000);
  assert.equal(released.occupied, false);
  assert.ok(released.portWaitMs > 0);
  assert.deepEqual(await checkPort(host, port, undefined, 0), { occupied: false, portWaitMs: 0 });
});

test('CPU gate requires consecutive low samples, times out and permits bypass', async () => {
  let time = 0, idle = 0;
  const loads = [10, 99, 60, 50, 40];
  const sample = () => ({ total: time, idle });
  const pause = ms => { time += ms; idle += ms * (100 - (loads.shift() ?? 100)) / 100; };
  assert.deepEqual(await waitForCpu(70, 6000, sample, pause, () => time),
    { cpuWaitMs: 5000, cpuSamples: [60, 50, 40] });
  await assert.rejects(waitForCpu(70, 3000, sample, pause, () => time), /CPU wait timeout/);
  assert.equal((await waitForCpu(0, 3000, assert.fail)).cpuWaitMs, 0);
});

test('build and HTTP milestones extend once within the hard cap, health must recover', () => {
  const m = readiness(0, 30000, 100000);
  m.log('❯ Building...', 20000);
  m.log('❯ Building...', 25000);
  assert.equal(m.state.deadline, 80000);
  assert.equal(m.container({ Running: true, Health: { Status: 'unhealthy' } }), false);
  m.log('Application bundle generation complete. [56.123 seconds]', 76000);
  assert.equal(m.state.buildMs, 56123);
  m.http(77000);
  assert.equal(m.remaining(78000), 22000);
  assert.equal(m.container({ Running: true, Health: { Status: 'healthy' } }), true);
  assert.throws(() => m.remaining(100000), /Timeout during checking/);
  assert.throws(() => m.container({ Running: false }), /exited/);
});

test('failed builds abort, stale milestones never revive a timed out service', () => {
  const m = readiness(0, 1000, 5000);
  m.log('Building...', 1001);
  assert.throws(() => m.remaining(1002), /Timeout during starting/);
  const failure = readiness(0, 1000, 5000);
  failure.log('Application bundle generation failed. [0.1 seconds]', 100);
  assert.throws(() => failure.remaining(101), /Build failed/);
  const proxy = readiness(0, 1000, 5000);
  proxy.log('Application bundle generation complete. [0.2 seconds]', 200);
  proxy.log('An unhandled exception occurred: Proxy configuration file missing', 220);
  assert.throws(() => proxy.remaining(230), /Startup failed during compiled/);
  const hard = readiness(0, 1000, 1000);
  hard.log('Building...', 800);
  assert.throws(() => hard.remaining(1000), /Timeout during compiling/);
});

test('auto tries native, Docker and Podman in order, stops at first available mode', () => {
  for (const [index, chosen] of ['native', 'docker', 'podman'].entries()) {
    const visited = [];
    const result = selectMode('auto', undefined, mode => {
      visited.push(mode);
      return mode === chosen ? null : 'offline';
    });
    assert.deepEqual(visited, ['native', 'docker', 'podman'].slice(0, index + 1));
    assert.equal(result.mode, chosen);
    assert.equal(result.skipped.length, index);
    assert.equal(result.ownership, 'owned');
  }
  assert.throws(() => selectMode('auto', null, () => 'missing'), /native: missing.*docker: missing.*podman: missing/);
});

test('manual mode never falls back, verified reuse never launches', () => {
  for (const mode of modes) {
    assert.equal(selectMode('auto', mode, assert.fail).ownership, 'borrowed');
    assert.equal(selectMode(mode, mode, assert.fail).mode, mode);
    assert.throws(() => selectMode(mode, null, name => name === mode && 'offline'), /offline/);
    assert.throws(() => selectMode(mode, 'external', assert.fail), /conflicts/);
  }
  assert.throws(() => selectMode('typo', null, assert.fail), /Invalid/);
});

test('config validates requested modes and environment records actual Podman use', () => {
  for (const startupMode of ['auto', ...modes]) assert.ok(validate({ kit: { startupMode } }));
  assert.equal(validate({ kit: { startupMode: 'podmn' } }), false);
  const sha = 'a'.repeat(64);
  const receipt = { contractVersion: 1, runId: 'test', groupId: 'ui', assignmentSha256: sha,
    attempt: 1, observedAt: '2026-12-18T00:00:00Z', validUntil: '2026-12-18T01:00:00Z',
    services: [{ resourceId: 'ui', owner: 'test', status: 'ready', evidence: ['probe'],
      mode: 'podman', ownership: 'owned', version: 'sha', endpoint: 'http://127.0.0.1:4201',
      healthCheck: 'passed', configSha256: sha }] };
  assert.ok(environment(receipt), JSON.stringify(environment.errors));
  receipt.services[0].mode = 'auto';
  assert.equal(environment(receipt), false);
});
