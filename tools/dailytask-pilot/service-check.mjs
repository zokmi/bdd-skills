import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { EventEmitter, once } from 'node:events';
import childProcess from 'node:child_process';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';

import * as service from './service.mjs';
import { parsePrewarmQueue, runEnvironmentQueue } from '../../skills/bdd-environment-prepare/scripts/prewarm-queue.mjs';
import { childEnvironment } from '../../skills/bdd-local-test/scripts/lib/child-environment.mjs';
import { git } from '../../skills/bdd-local-test/scripts/lib/verification-git.mjs';
import { environmentOptions } from '../../skills/bdd-local-test/scripts/lib/env-prepare.mjs';
import { startService } from '../../skills/bdd-environment-prepare/scripts/start-service.mjs';

test('Windows 的拋棄式 PostgreSQL 在初始化和啟動使用相同的小型連線及緩衝設定', async () => {
  const { pilotOptions } = await import('./service-db.mjs');
  const settings = Object.freeze({
    authMethod:'scram-sha-256', persistent:true,
    initdbFlags:Object.freeze(['--locale=C','--encoding=UTF8','--no-sync']),
    postgresFlags:Object.freeze(['-h','127.0.0.1','-c','shared_buffers=16MB']),
  });
  const result = pilotOptions(settings);
  assert.deepEqual(result.initdbFlags,[...settings.initdbFlags,'--set=max_connections=16','--set=shared_buffers=16MB']);
  assert.equal(result.authMethod,settings.authMethod);
  assert.equal(result.postgresFlags,settings.postgresFlags);
  for (const mismatch of [{persistent:false},{authMethod:'trust'},{initdbFlags:[...settings.initdbFlags,'-c','max_connections=8']},
    {postgresFlags:['-h','0.0.0.0']},{}]) {
    const original = Object.keys(mismatch).length ? {...settings,...mismatch} : mismatch;
    assert.equal(pilotOptions(original),original);
  }
});

test('僅在指定測試框架載入期間提供 PostgreSQL 設定，完成與拒絕時都解除解析鉤子', async () => {
  const { loadPilotHarness } = await import('./service-db.mjs');
  for (const fail of [false,true]) {
    let removed = 0, resolver, loaded = false;
    const task=loadPilotHarness('win32', {
      registerHooks(hooks) {
        assert.equal(loaded,true,'需在安裝同步解析鉤子之前完成驅動程式的非同步匯入');
        resolver=hooks.resolve;
        return { deregister(){ removed++; } };
      },
    }, async url => {
      if (url.endsWith('/pilot-postgres.mjs')) {
        assert.equal(resolver,undefined);
        await Promise.resolve();
        loaded = true;
        return;
      }
      const fallback=()=>({url:'unchanged'});
      assert.equal(resolver('pg',{parentURL:url},fallback).url,'unchanged');
      assert.equal(resolver('embedded-postgres',{parentURL:url+'2'},fallback).url,'unchanged');
      assert.match(resolver('embedded-postgres',{parentURL:url},fallback).url,/pilot-postgres\.mjs$/);
      if (fail) throw Error('load');
      return 'harness';
    });
    if (fail) await assert.rejects(task,/load/);
    else assert.equal(await task,'harness');
    assert.equal(removed,1);
  }
  for (const [platform,loader] of [['linux',null],['win32',{}]]) {
    assert.equal(await loadPilotHarness(platform,loader,async()=>42),42);
  }
  await assert.rejects(loadPilotHarness('win32',{registerHooks(){ assert.fail('匯入失敗不得註冊'); }},
    async () => { throw Error('adapter'); }),/adapter/);
});

/** 以獨立的文件索引服務模擬同一個工作樹的多輪測試。 */
function searchQueue(count = 3) {
  return Array.from({ length: count }, (_, i) => ({
    runId: 'q' + i, origin: 'http://127.0.0.254:' + (1024 + i),
    instance: randomUUID(), version: 'build.1', databaseTarget: 'search',
  }));
}

test('公開清單限同一工作樹的二至八輪，拒絕重複鍵、額外欄位及身分衝突', () => {
  const rounds = searchQueue();
  const raw = JSON.stringify(rounds);
  for (const count of [2, 8]) {
    const valid = searchQueue(count);
    assert.deepEqual(parsePrewarmQueue(JSON.stringify(valid)), valid);
  }
  for (const input of ['', 'null', '{}', JSON.stringify(searchQueue(1)), JSON.stringify(searchQueue(9)),
    raw.replace('"runId"', '"runId":"ignored","runId"')]) assert.throws(() => parsePrewarmQueue(input));
  for (const change of [{ extra: 'data' }, { version: undefined }, { version: '' }, { runId: 'a/b' },
    { databaseTarget: 1 }, { instance: rounds[0].instance.toUpperCase() }, { runId: 'q0' },
    { instance: rounds[0].instance.slice(0, 14) + '5' + rounds[0].instance.slice(15) },
    ...['http://127.0.0.2:1025', rounds[0].origin, 'http://127.0.0.254:1023',
      'http://127.0.0.254:1025/', 'http://user@127.0.0.254:1025', 'https://127.0.0.254:1025']
      .map(origin => ({ origin }))]) {
    assert.throws(() => parsePrewarmQueue(JSON.stringify([rounds[0], { ...rounds[1], ...change }])));
  }
});

/** 記錄索引目錄及查詢器的建立與釋放順序，重複通知不能再建一份。 */
function searchFixture() {
  const rounds = searchQueue();
  const events = [];
  const controller = new AbortController();
  const adapter = {
    signal: controller.signal,
    prepare({ runId }, prewarmed) {
      events.push((prewarmed ? 'warm ' : 'open ') + runId);
      return { runId, close: async () => events.push('release ' + runId) };
    },
    activate(resource, { runId }) {
      assert.equal(resource.runId, runId);
      events.push('activate ' + runId);
      return { runId, close: async () => events.push('close ' + runId) };
    },
    serve({ runId }, active, onReady) {
      assert.equal(active.runId, runId);
      events.push('serve ' + runId);
      onReady?.();
      onReady?.();
      return { q0: 'q1', q1: 'q2' }[runId];
    },
  };
  return { rounds, events, controller, adapter };
}

test('三輪索引服務逐輪預熱一份，前輪完全釋放後才可啟用下一份', async () => {
  const { rounds, adapter, events } = searchFixture();
  await runEnvironmentQueue(rounds, adapter);
  assert.deepEqual(events, [
    'open q0', 'activate q0', 'serve q0', 'warm q1', 'close q0', 'release q0',
    'activate q1', 'serve q1', 'warm q2', 'close q1', 'release q1',
    'activate q2', 'serve q2', 'close q2', 'release q2',
  ]);
});

test('直接調度時拒絕重複或缺少的輪次代碼，啟動前即停止', async () => {
  for (const runId of ['q0', undefined]) {
    const { rounds, adapter, events } = searchFixture();
    rounds[2].runId = runId;
    await assert.rejects(runEnvironmentQueue(rounds, adapter), /輪次代碼/);
    assert.deepEqual(events, []);
  }
});

test('預熱策略須搭配佇列且只能指定一次，省略時保留原參數', () => {
  const queue = searchQueue();
  const native = ['--mode', 'native', '--url', queue[0].origin + '/health', '--expect', 'ready', '--native', '["demo"]'];
  const args = [...native, '--prewarm', JSON.stringify(queue)];
  assert.ok(!Object.hasOwn(environmentOptions(args), 'prewarm-policy'));
  for (const policy of ['ready', 'handoff', 'staged']) {
    const values = environmentOptions([...args, '--prewarm-policy', policy]);
    assert.equal(values['prewarm-policy'], policy);
    assert.deepEqual(values.prewarm, queue);
    assert.throws(() => environmentOptions([...native, '--prewarm-policy', policy]), /預熱|--prewarm/);
    assert.throws(() => environmentOptions([...args, '--prewarm-policy', policy, '--prewarm-policy=ready']), /重複/);
  }
  for (const policy of ['', 'READY', 'other', 'handoff ']) {
    assert.throws(() => environmentOptions([...args, '--prewarm-policy=' + policy]), /預熱|--prewarm/);
  }
});

test('一般子程序不繼承預熱設定及兩輪服務授權，忽略環境鍵的大小寫', () => {
  const source = { PATH: 'bin', BDD_PREWARM_QUEUE: 'stale', Bdd_Prewarm_Policy: 'handoff',
    DT_PILOT_GRANT: 'legacy', dt_pilot_next_grant: 'legacy-next',
    BDD_SERVICE_TOKEN: 'first', bdd_service_next_token: 'next', BDD_API_TOKEN: 'api' };
  assert.deepEqual(childEnvironment(source), { PATH: 'bin' });
  assert.equal(source.BDD_SERVICE_TOKEN, 'first');
});

test('原生啟動只在預熱時傳遞兩輪授權，僅顯式指定策略才提供環境值及回執欄位', async t => {
  // 隔離作業系統呼叫，直接核對原生程序收到的環境與啟動回執。
  const original = process.env;
  t.after(() => { process.env = original; t.mock.restoreAll(); syncBuiltinESMExports(); });
  process.env = { BDD_PREWARM_POLICY: 'stale', BDD_PREWARM_QUEUE: 'stale',
    BDD_SERVICE_TOKEN: 'first-secret', BDD_SERVICE_NEXT_TOKEN: 'next-secret', BDD_API_TOKEN: 'api-secret' };
  let child;
  t.mock.method(net, 'connect', () => {
    const socket = Object.assign(new EventEmitter(), { setTimeout() {} });
    queueMicrotask(() => socket.emit('error', { code: 'ECONNREFUSED' }));
    return socket;
  });
  t.mock.method(childProcess, 'spawn', (_, args, { env }) => {
    child = env;
    return Object.assign(new EventEmitter(), { unref() {} });
  });
  t.mock.method(globalThis, 'fetch', async () => new Response('ready'));
  syncBuiltinESMExports();
  const queue = searchQueue(2);
  const native = ['--mode', 'native', '--url', queue[0].origin + '/health', '--expect', 'ready',
    '--native', JSON.stringify([process.execPath]), '--cpu-limit', '0'];
  const single = await startService(environmentOptions(native));
  assert.deepEqual(child, {});
  assert.ok(!Object.hasOwn(single, 'prewarm'));
  for (const policy of [undefined, 'ready', 'handoff', 'staged']) {
    const args = [...native, '--prewarm', JSON.stringify(queue)];
    if (policy) args.push('--prewarm-policy', policy);
    const result = await startService(environmentOptions(args), async () => {});
    const expected = { BDD_PREWARM_QUEUE: JSON.stringify(queue),
      BDD_SERVICE_TOKEN: 'first-secret', BDD_SERVICE_NEXT_TOKEN: 'next-secret' };
    const receipt = { requested: 2, firstRunId: 'q0' };
    if (policy) {
      expected.BDD_PREWARM_POLICY = policy;
      receipt.policy = policy;
    }
    assert.deepEqual(child, expected);
    assert.deepEqual(result.prewarm, receipt);
    assert.ok(!JSON.stringify(result).includes('secret'));
  }
});

test('舊授權只傳給指定的 DailyTask 原生服務，驗證失敗時隔離清理程序', async t => {
  const original = process.env;
  t.after(() => { process.env = original; t.mock.restoreAll(); syncBuiltinESMExports(); });
  process.env = { DT_PILOT_GRANT: 'legacy', DT_PILOT_NEXT_GRANT: 'legacy-next' };
  let child, cleanup, evidence;
  t.mock.method(net, 'connect', () => {
    const socket = Object.assign(new EventEmitter(), { setTimeout() {} });
    queueMicrotask(() => socket.emit('error', { code: 'ECONNREFUSED' }));
    return socket;
  });
  t.mock.method(childProcess, 'spawn', (_, args, { env }) => {
    child = env;
    return Object.assign(new EventEmitter(), { pid: 1234, unref() {} });
  });
  t.mock.method(childProcess, 'spawnSync', (program, args, { env }) => {
    if (program === 'git') evidence = env;
    else cleanup = env;
    return { status: 0, stdout: Buffer.alloc(0) };
  });
  t.mock.method(process, 'kill', () => true);
  t.mock.method(globalThis, 'fetch', async () => new Response('ready'));
  syncBuiltinESMExports();
  git('.', ['status', '--short']);
  assert.deepEqual(evidence, {});
  const queue = searchQueue(2);
  const pilot = fileURLToPath(new URL('./service.mjs', import.meta.url));
  const options = ['--mode', 'native', '--url', queue[0].origin + '/health', '--expect', 'ready', '--cpu-limit', '0'];
  for (const argv of [[process.execPath, 'other/service.mjs'], [process.execPath, '-e', pilot], [process.execPath, pilot]]) {
    const args = [...options, '--native', JSON.stringify(argv)];
    const expected = argv.length === 2 && argv[1] === pilot ? { ...process.env } : {};
    await startService(environmentOptions(args));
    assert.deepEqual(child, expected);
    const warm = environmentOptions([...args, '--prewarm', JSON.stringify(queue)]);
    await assert.rejects(startService(warm, async () => { throw Error('核實失敗'); }), /核實失敗/);
    assert.deepEqual(child, { ...expected, BDD_PREWARM_QUEUE: JSON.stringify(queue) });
    if (process.platform === 'win32') assert.deepEqual(cleanup, {});
  }
});

test('直接指定預熱策略也只限二至八輪，單輪省略策略仍能啟動', async () => {
  for (const policy of ['ready', 'handoff', 'staged']) {
    for (const count of [0, 1, 9]) {
      const { adapter, events } = searchFixture();
      await assert.rejects(runEnvironmentQueue(searchQueue(count), { ...adapter, policy }), /預熱/);
      assert.deepEqual(events, []);
    }
  }
  const { adapter, events } = searchFixture();
  await runEnvironmentQueue(searchQueue(1), adapter);
  assert.deepEqual(events, ['open q0', 'activate q0', 'serve q0', 'close q0', 'release q0']);
});

test('未支援的調度策略在建立第一份資源前拒絕', async () => {
  for (const policy of ['', 'other', null]) {
    const { rounds, adapter, events } = searchFixture();
    await assert.rejects(runEnvironmentQueue(rounds, { ...adapter, policy }), /預熱/);
    assert.deepEqual(events, []);
  }
});

test('staged 等空資源建好才預熱下一份，與本輪啟用重疊，重複就緒通知不再預熱', async () => {
  const { rounds, adapter, events } = searchFixture();
  const { prepare, activate } = adapter;
  const started = Promise.withResolvers();
  adapter.prepare = async (round, prewarmed) => {
    const resource = prepare(round, prewarmed);
    if (prewarmed) await started.promise;
    events.push('prepared ' + round.runId);
    return resource;
  };
  adapter.activate = (...args) => {
    const active = activate(...args);
    started.resolve();
    return active;
  };
  await runEnvironmentQueue(rounds, { ...adapter, policy: 'staged' });
  assert.deepEqual(events, [
    'open q0', 'prepared q0', 'warm q1', 'activate q0', 'prepared q1', 'serve q0', 'close q0', 'release q0',
    'warm q2', 'activate q1', 'prepared q2', 'serve q1', 'close q1', 'release q1',
    'activate q2', 'serve q2', 'close q2', 'release q2',
  ]);
});

test('staged 未就緒、未接續、跳輪、取消或服務失敗時回收預熱資源，逾期通知無效', async () => {
  for (const mode of ['unready', 'stop', 'skip', 'cancel', 'fail']) {
    const { rounds, adapter, events, controller } = searchFixture();
    let late;
    adapter.serve = (round, active, onReady) => {
      late = onReady;
      if (mode !== 'unready') onReady();
      if (mode === 'cancel') controller.abort();
      if (mode === 'fail') throw Error('serve failed');
      if (mode !== 'stop') return mode === 'skip' ? 'q2' : 'q1';
    };
    const run = runEnvironmentQueue(rounds, { ...adapter, policy: 'staged' });
    if (mode === 'fail') await assert.rejects(run, /serve failed/);
    else await run;
    late();
    assert.deepEqual(events, ['open q0', 'warm q1', 'activate q0', 'close q0', 'release q0', 'release q1'], mode);
  }
});

test('staged 啟用或清理失敗時仍釋放兩份空資源並回報每項錯誤', async () => {
  for (const failActivation of [true, false]) {
    const { rounds, adapter, events } = searchFixture();
    adapter.prepare = ({ runId }) => ({ runId, close() { throw Error(runId); } });
    adapter.activate = () => {
      if (failActivation) throw Error('activate');
      return { runId: 'q0', close() { throw Error('close'); } };
    };
    await assert.rejects(runEnvironmentQueue(rounds, { ...adapter, policy: 'staged' }), error => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors.map(item => item.message), [failActivation ? 'activate' : 'close', 'q0', 'q1']);
      return true;
    });
    assert.deepEqual(events, failActivation ? [] : ['serve q0']);
  }
});

test('staged 預熱失敗時仍服務並釋放本輪，重複通知不重試', async () => {
  const { rounds, adapter, events } = searchFixture();
  const { prepare } = adapter;
  adapter.prepare = (round, prewarmed) => {
    if (!prewarmed) return prepare(round, false);
    events.push('failed');
    throw Error('prepare failed');
  };
  await assert.rejects(runEnvironmentQueue(rounds, { ...adapter, policy: 'staged' }), /prepare failed/);
  assert.deepEqual(events, ['open q0', 'failed', 'activate q0', 'serve q0', 'close q0', 'release q0']);
});

test('handoff 等服務確認接續後才開始預熱，與前輪清理重疊且不提前啟用', async () => {
  const { rounds, adapter, events } = searchFixture();
  adapter.policy = 'handoff';
  const { serve, prepare } = adapter;
  const released = Promise.withResolvers();
  adapter.prepare = async (round, prewarmed) => {
    const resource = prepare(round, prewarmed);
    if (!prewarmed) {
      const { close } = resource;
      resource.close = async () => { await close(); released.resolve(); };
    } else {
      await released.promise;
      events.push('prepared ' + round.runId);
    }
    return resource;
  };
  adapter.serve = async (...args) => {
    const next = serve(...args);
    await Promise.resolve();
    events.push('return ' + args[0].runId);
    return next;
  };
  await runEnvironmentQueue(rounds.slice(0, 2), adapter);
  assert.deepEqual(events, [
    'open q0', 'activate q0', 'serve q0', 'return q0', 'warm q1', 'close q0', 'release q0',
    'prepared q1', 'activate q1', 'serve q1', 'return q1', 'close q1', 'release q1',
  ]);
});

test('handoff 未就緒、不接續、跳輪、取消或服務失敗都不建立下一份資源', async () => {
  for (const mode of ['unready', 'stop', 'skip', 'cancel', 'fail']) {
    const { rounds, adapter, events, controller } = searchFixture();
    adapter.policy = 'handoff';
    let late;
    adapter.serve = (round, active, onReady) => {
      late = onReady;
      if (mode !== 'unready') onReady();
      if (mode === 'cancel') controller.abort();
      if (mode === 'fail') throw Error('serve failed');
      if (mode !== 'stop') return mode === 'skip' ? 'q2' : 'q1';
    };
    const run = runEnvironmentQueue(rounds, adapter);
    if (mode === 'fail') await assert.rejects(run, /serve failed/);
    else await run;
    late();
    assert.deepEqual(events, ['open q0', 'activate q0', 'close q0', 'release q0'], mode);
  }
});

test('handoff 預熱途中取消或前輪清理失敗仍回收待用資源，絕不啟用', async () => {
  for (const mode of ['cancel', 'fail']) {
    const { rounds, adapter, events, controller } = searchFixture();
    adapter.policy = 'handoff';
    const { activate } = adapter;
    adapter.activate = (...args) => {
      const active = activate(...args);
      const { close } = active;
      active.close = async () => {
        await close();
        if (mode === 'fail') throw Error('close failed');
        controller.abort();
      };
      return active;
    };
    const run = runEnvironmentQueue(rounds, adapter);
    if (mode === 'fail') await assert.rejects(run, /close failed/);
    else await run;
    assert.deepEqual(events, ['open q0', 'activate q0', 'serve q0', 'warm q1', 'close q0', 'release q0', 'release q1']);
  }
});

test('取消、跳輪或服務失敗均回收預熱資源，過期的就緒通知不得再次領取', async () => {
  for (const mode of ['cancel', 'skip', 'fail']) {
    const { rounds, adapter, events, controller } = searchFixture();
    let late;
    adapter.serve = (round, active, ready) => {
      late = ready;
      ready();
      if (mode === 'fail') throw Error('serve failed');
      if (mode === 'cancel') controller.abort();
      return mode === 'skip' ? 'q2' : 'q1';
    };
    const run = runEnvironmentQueue(rounds, adapter);
    if (mode === 'fail') await assert.rejects(run, /serve failed/);
    else await run;
    late();
    assert.deepEqual(events, ['open q0', 'activate q0', 'warm q1', 'close q0', 'release q0', 'release q1']);
  }
});

test('即使不接續也回報預熱失敗，不再嘗試建立', async () => {
  const { rounds, adapter, events } = searchFixture();
  const { prepare } = adapter;
  adapter.prepare = async (round, prewarmed) => {
    if (!prewarmed) return prepare(round, false);
    events.push('failed');
    throw Error('prepare failed');
  };
  adapter.serve = (round, active, ready) => { ready(); ready(); };
  await assert.rejects(runEnvironmentQueue(rounds, adapter), /prepare failed/);
  assert.deepEqual(events, ['open q0', 'activate q0', 'failed', 'close q0', 'release q0']);
});

test('服務及多份資源清理同時失敗，逐一釋放並保留每項錯誤', async () => {
  const { rounds, adapter } = searchFixture();
  adapter.prepare = ({ runId }) => ({ runId, close() { throw Error(runId); } });
  adapter.activate = () => ({ close() { throw Error('close'); } });
  adapter.serve = (round, active, ready) => { ready(); throw Error('serve'); };
  await assert.rejects(runEnvironmentQueue(rounds, adapter), error => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors.map(item => item.message), ['serve', 'close', 'q0', 'q1']);
    return true;
  });
});

test('健康回執綁定實例，停止時只計入成功的登入和主文件', async t => {
  const server = createServer();
  server.listen(0, '127.0.0.4');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const origin = new URL('http://127.0.0.4:' + server.address().port);
  const instance = randomUUID(), grant = randomUUID();
  const databaseTimings = { clusterMs: 4, databaseMs: 3, installMs: 2, verifyMs: 1, prewarmed: false };
  const stopped = [];
  server.on('request', service.createHandler({
    origin, instance, runId: 'r1', version: 'v1', grant, html: 'test',
    db: { databaseTimings }, stop: next => stopped.push(next),
  }));
  const get = path => fetch(new URL(path, origin));
  const post = (path, data) => fetch(new URL('/_bdd/' + path, origin), {
    method: 'POST', headers: { Authorization: 'Bearer ' + grant }, body: JSON.stringify(data),
  });
  assert.deepEqual(await (await get('/health')).json(), {
    ready: true, runId: 'r1', version: 'v1', databaseTarget: 'daily', instance,
  });
  const reply = await get('/_bdd/session');
  const challenge = await reply.json();
  const cookie = reply.headers.get('set-cookie').split(';')[0];
  assert.equal((await post('authorize', challenge)).status, 200);
  assert.equal((await post('authorize', challenge)).status, 403);
  assert.equal((await get('/app/today/')).status, 401);
  for (let i = 0; i < 2; i++) {
    const page = await fetch(new URL('/app/today/', origin), { headers: { cookie } });
    assert.equal(await page.text(), 'test');
  }
  const stopUrl = new URL('/_bdd/stop', origin);
  const headers = { 'x-bdd-next': 'r2', cookie };
  assert.equal((await fetch(stopUrl, { method: 'POST', headers })).status, 403);
  assert.deepEqual(stopped, []);
  headers.authorization = 'Bearer ' + grant;
  const stopReply = await fetch(stopUrl, { method: 'POST', headers });
  assert.equal(stopReply.headers.get('connection'), 'close');
  const receipt = await stopReply.json();
  assert.deepEqual(receipt.usage, { logins: 1, documents: 2 });
  assert.deepEqual(receipt.databaseTimings, databaseTimings);
  assert.deepEqual(stopped, ['r2']);
});

/** 產生兩輪相異的工作樹設定，授權值僅在本測試內有效。 */
function pilotEnv() {
  return {
    DT_PILOT_BUILD: 'v1', DT_PILOT_ORIGIN: 'http://127.0.0.4:45000', DT_PILOT_RUN: 'r1',
    DT_PILOT_GRANT: randomUUID(), DT_PILOT_INSTANCE: randomUUID(),
    DT_PILOT_NEXT_ORIGIN: 'http://127.0.0.4:45001', DT_PILOT_NEXT_RUN: 'r2',
    DT_PILOT_NEXT_GRANT: randomUUID(), DT_PILOT_NEXT_INSTANCE: randomUUID(),
  };
}

/** 以宿主已核實的兩輪公開身分建立 CLI 預熱參數。 */
function pilotQueue(env) {
  return ['DT_PILOT_', 'DT_PILOT_NEXT_'].map(prefix => ({
    runId: env[prefix + 'RUN'], origin: env[prefix + 'ORIGIN'], instance: env[prefix + 'INSTANCE'],
    version: env.DT_PILOT_BUILD, databaseTarget: 'daily',
  }));
}

/** 以通用服務授權搭配兩份已核實的試驗站身分。 */
function pilotTokenEnv() {
  const { DT_PILOT_GRANT: first, DT_PILOT_NEXT_GRANT: next, ...env } = pilotEnv();
  return { ...env, BDD_SERVICE_TOKEN: first, BDD_SERVICE_NEXT_TOKEN: next,
    BDD_PREWARM_QUEUE: JSON.stringify(pilotQueue(env)), BDD_PREWARM_POLICY: 'handoff' };
}

test('試驗站採用服務授權與 handoff 策略，僅指定接續時才建立另一個獨立叢集', async () => {
  for (const requested of [undefined, 'r2']) {
    const env = pilotTokenEnv();
    const grants = [env.BDD_SERVICE_TOKEN, env.BDD_SERVICE_NEXT_TOKEN];
    const { options, log, rounds } = pilotFixture(env, requested);
    const { serve } = options;
    options.serve = async round => {
      const id = await serve(round);
      log.push('return ' + round.runId);
      return id;
    };
    await service.runPilot(env, options);
    assert.deepEqual(rounds.map(round => round.grant), requested ? grants : grants.slice(0, 1));
    const first = ['cluster', 'database', 'auth', 'install', 'verify', 'r1', 'return r1'];
    if (!requested) assert.deepEqual(log, [...first, 'end', 'stop']);
    else {
      assert.deepEqual(log, [...first, 'cluster', 'end', 'stop',
        'database', 'auth', 'install', 'verify', 'r2', 'return r2', 'end', 'stop']);
      assert.notEqual(rounds[0].db.actorId, rounds[1].db.actorId);
    }
  }
});

test('試驗站拒絕無佇列的策略、無效策略及混用新舊授權，失敗前清除所有預熱與授權值', async () => {
  for (const mode of ['missing', 'invalid', 'mixedFirst', 'mixedNext', 'partial']) {
    const env = pilotEnv();
    env.BDD_PREWARM_POLICY = mode === 'invalid' ? 'other' : 'ready';
    if (mode !== 'missing') env.BDD_PREWARM_QUEUE = JSON.stringify(pilotQueue(env));
    if (mode === 'mixedFirst') env.BDD_SERVICE_TOKEN = randomUUID();
    if (mode === 'mixedNext') env.BDD_SERVICE_NEXT_TOKEN = randomUUID();
    if (mode === 'partial') {
      delete env.DT_PILOT_GRANT;
      env.BDD_SERVICE_TOKEN = randomUUID();
    }
    const { options, log } = pilotFixture(env);
    await assert.rejects(service.runPilot(env, options), /預熱|授權/);
    assert.deepEqual(log, []);
    assert.deepEqual(Object.keys(env).filter(key => /^(BDD_PREWARM_|BDD_SERVICE_)|_GRANT$/.test(key)), []);
  }
});

test('預熱清單須與兩輪公開身分逐欄相符，啟動前清除清單與授權', async () => {
  for (const change of [null, { runId: 'other' }, { instance: randomUUID() },
    { origin: 'http://127.0.0.4:45002' }, { version: 'other' }, { databaseTarget: 'other' }]) {
    const env = pilotEnv();
    const queue = pilotQueue(env);
    if (change) Object.assign(queue[1], change);
    env.BDD_PREWARM_QUEUE = JSON.stringify(queue);
    const { options, log, rounds } = pilotFixture(env, 'r2');
    if (change) {
      await assert.rejects(service.runPilot(env, options));
      assert.deepEqual(log, []);
    } else {
      await service.runPilot(env, options);
      assert.deepEqual(rounds.map(round => round.runId), ['r1', 'r2']);
    }
    assert.ok(!('BDD_PREWARM_QUEUE' in env) && !('DT_PILOT_GRANT' in env) && !('DT_PILOT_NEXT_GRANT' in env));
  }
});

/** 以記憶體替身記錄服務對 DailyTask 測試框架的呼叫，避免啟動 PostgreSQL。 */
function pilotFixture(env, requested, badVersion = false) {
  const log = [], rounds = [];
  const harness = {
    async startCluster() {
      assert.ok(!('DT_PILOT_GRANT' in env) && !('DT_PILOT_NEXT_GRANT' in env));
      assert.ok(!('BDD_PREWARM_QUEUE' in env) && !('BDD_PREWARM_POLICY' in env));
      assert.ok(!('BDD_SERVICE_TOKEN' in env) && !('BDD_SERVICE_NEXT_TOKEN' in env));
      log.push('cluster');
      return {
        async database() {
          log.push('database');
          return { end: async () => log.push('end') };
        },
        stop: async () => log.push('stop'),
      };
    },
    async authUser(db, id) { log.push('auth'); db.id = id; },
    async install(db, { actorId }) { log.push('install'); assert.equal(actorId, db.id); },
    async asUser(db, actorId) {
      log.push('verify');
      assert.equal(actorId, db.id);
      const version = badVersion && rounds.length === 1 ? 2 : 3;
      return { rows: [{ result: { userId: db.id, role: 'admin', status: 'active', version } }] };
    },
  };
  const options = {
    harness, loadPage: async () => 'test',
    async serve(round) { log.push(round.runId); rounds.push(round); round.onReady?.(); return requested; },
  };
  return { options, log, rounds };
}

test('首輪監聽時啟動獨立次輪叢集，關閉前輪後才安裝與校驗新角色', async () => {
  const env = pilotEnv();
  const { options, log, rounds } = pilotFixture(env, 'r2');
  await service.runPilot(env, options);
  assert.deepEqual(log, ['cluster', 'database', 'auth', 'install', 'verify', 'r1', 'cluster', 'end', 'stop',
    'database', 'auth', 'install', 'verify', 'r2', 'end', 'stop']);
  const [first, next] = rounds;
  assert.equal(first.instance, env.DT_PILOT_INSTANCE);
  assert.equal(next.instance, env.DT_PILOT_NEXT_INSTANCE);
  assert.notEqual(first.db.actorId, next.db.actorId);
  assert.notEqual(first.grant, next.grant);
  assert.equal(next.origin.origin, env.DT_PILOT_NEXT_ORIGIN);
  assert.equal(first.db.databaseTimings.prewarmed, false);
  assert.equal(next.db.databaseTimings.prewarmed, true);
  for (const { db } of rounds) {
    const { clusterStartedAt, clusterEndedAt } = db.databaseTimings;
    assert.ok(Date.parse(clusterStartedAt) <= Date.parse(clusterEndedAt));
    for (const key of ['clusterMs', 'databaseMs', 'installMs', 'verifyMs']) {
      assert.ok(Number.isInteger(db.databaseTimings[key]) && db.databaseTimings[key] >= 0);
    }
    await assert.rejects(db.status());
  }
});

test('單輪、未指示接續或指定錯誤輪次時只建立一個資料庫', async () => {
  for (const requested of [undefined, 'r3', 'r2']) {
    const env = pilotEnv();
    if (requested === 'r2') {
      delete env.DT_PILOT_INSTANCE;
      for (const key of Object.keys(env)) if (key.startsWith('DT_PILOT_NEXT_')) delete env[key];
    }
    const { options, log } = pilotFixture(env, requested);
    await service.runPilot(env, options);
    const reserved = requested !== 'r2';
    assert.deepEqual(log, ['cluster', 'database', 'auth', 'install', 'verify', 'r1',
      ...(reserved ? ['cluster'] : []), 'end', 'stop', ...(reserved ? ['stop'] : [])]);
  }
});

test('設定不完整、同埠、跨工作樹、重用授權或實例時，在啟動前拒絕並移除授權', async () => {
  for (const field of ['ORIGIN', 'GRANT', 'RUN', 'INSTANCE']) {
    for (const value of [undefined, '', 'duplicate', 'invalid']) {
      const env = pilotEnv();
      const key = 'DT_PILOT_NEXT_' + field;
      if (value === undefined) delete env[key];
      else if (value === 'duplicate') env[key] = env['DT_PILOT_' + field];
      else if (value === 'invalid') env[key] = field === 'ORIGIN' ? 'http://127.0.0.3:45001' : '!';
      else env[key] = value;
      const { log, options } = pilotFixture(env);
      await assert.rejects(service.runPilot(env, options));
      assert.deepEqual(log, []);
      assert.ok(!('DT_PILOT_GRANT' in env) && !('DT_PILOT_NEXT_GRANT' in env));
    }
  }
});

test('次輪即時查核失敗時不啟動服務並釋放兩次連線與暫時叢集', async () => {
  const env = pilotEnv();
  const { options, log } = pilotFixture(env, 'r2', true);
  await assert.rejects(service.runPilot(env, options), /版本不符/);
  assert.deepEqual(log, ['cluster', 'database', 'auth', 'install', 'verify', 'r1', 'cluster', 'end', 'stop',
    'database', 'auth', 'install', 'verify', 'end', 'stop']);
});

test('首輪 RPC 掛起時限時釋放連線與兩個叢集，不得接續', async () => {
  const env = pilotEnv();
  const { options, log } = pilotFixture(env, 'r2');
  const { asUser } = options.harness;
  const { serve } = options;
  const blocked = Promise.withResolvers();
  options.harness.asUser = (db, id, sql) => sql.includes('dt_read') ? blocked.promise : asUser(db, id);
  options.serve = async round => {
    const next = await serve(round);
    if (round.runId === 'r1') void round.db.read({ action: 'agenda' });
    return next;
  };
  // 即使回歸成無期限等待，也讓測試在有限時間內失敗。
  const release = () => blocked.resolve({ rows: [{ result: {} }] });
  const guard = setTimeout(release, 5000);
  try {
    await assert.rejects(service.runPilot(env, options), /逾時/);
    assert.deepEqual(log, ['cluster', 'database', 'auth', 'install', 'verify', 'r1', 'cluster', 'end', 'stop', 'stop']);
  } finally {
    clearTimeout(guard);
    release();
  }
});

test('預熱失敗不得重用舊角色，也不能在未關閉首輪前切換', async () => {
  const env = pilotEnv();
  const { options, log } = pilotFixture(env, 'r2');
  const open = options.harness.startCluster;
  options.harness.startCluster = async () => {
    if (log.includes('r1')) throw Error('次輪啟動失敗');
    return open();
  };
  await assert.rejects(service.runPilot(env, options), /次輪啟動失敗/);
  assert.deepEqual(log.slice(-3), ['r1', 'end', 'stop']);
});

/** 將本文及標頭送入真實處理器，無需保留作業系統的監聽埠。 */
async function pilotRequest(handle, round, method, url, headers = {}, body = {}) {
  const req = [Buffer.from(JSON.stringify(body))];
  Object.assign(req, { method, url, socket: { remoteAddress: '127.0.0.4' }, headers: { host: round.origin.host, ...headers } });
  const res = new EventEmitter();
  res.setHeader = (key, value) => { if (key === 'Set-Cookie') res.cookie = value.split(';')[0]; };
  res.writeHead = status => { res.status = status; return res; };
  res.end = value => { res.data = JSON.parse(value); res.emit('finish'); };
  await handle(req, res);
  return res;
}

test('次輪拒絕上一輪的登入、未兌換挑戰及宿主授權，計數獨立', async () => {
  const env = pilotEnv();
  const { options } = pilotFixture(env, 'r2');
  let oldAuth, oldCookie, pending;
  let served = 0;
  options.serve = async round => {
    round.onReady?.();
    served++;
    let requested;
    const handle = service.createHandler({ ...round, stop: id => { requested = id; } });
    const send = (method, url, ...args) => pilotRequest(handle, round, method, url, ...args);
    const auth = { authorization: 'Bearer ' + round.grant };
    if (served === 1) {
      oldAuth = auth;
      const issued = await send('GET', '/_bdd/session');
      oldCookie = { cookie: issued.cookie };
      pending = (await send('GET', '/_bdd/session')).data;
      assert.equal((await send('POST', '/_bdd/authorize', auth, issued.data)).status, 200);
      assert.equal((await send('GET', '/_bdd/session', oldCookie)).data.runId, 'r1');
    } else {
      assert.equal((await send('GET', '/app/today/', oldCookie)).status, 401);
      assert.equal((await send('POST', '/_bdd/authorize', auth, pending)).status, 403);
      assert.equal((await send('POST', '/_bdd/stop', { ...oldAuth, 'x-bdd-next': 'r2' })).status, 401);
      assert.equal(requested, undefined);
    }
    const receipt = await send('POST', '/_bdd/stop', { ...auth, 'x-bdd-next': 'r2' });
    assert.equal(receipt.status, 200);
    assert.deepEqual(receipt.data.usage, { logins: served === 1 ? 1 : 0, documents: 0 });
    assert.deepEqual(receipt.data.denials, { unauthorized: served === 1 ? 0 : 2, forbidden: served === 1 ? 0 : 1, rateLimited: 0 });
    return requested;
  };
  await service.runPilot(env, options);
  assert.equal(served, 2);
});

test('啟動服務失敗時釋放本輪連線與叢集，不自動接續', async () => {
  const env = pilotEnv();
  const { options, log } = pilotFixture(env, 'r2');
  options.serve = async () => { throw Error('監聽失敗'); };
  await assert.rejects(service.runPilot(env, options), /監聽失敗/);
  assert.deepEqual(log, ['cluster', 'database', 'auth', 'install', 'verify', 'end', 'stop']);
});

test('本機健康端點依來源位址區分匿名配額', async () => {
  const origin = service.pilotOrigin('http://127.0.0.4:45555');
  const handle = service.createHandler({ origin, runId: 'R1', version: 'v1', grant: randomUUID() });
  /** 不建立網路連線，只記錄匿名健康請求的回應碼。 */
  async function health(remoteAddress) {
    let result;
    const req = { method: 'GET', url: '/health', headers: { host: origin.host }, socket: { remoteAddress } };
    await handle(req, { setHeader() {}, writeHead(status) { result = status; return this; }, end() {} });
    return result;
  }
  for (let i = 0; i < 120; i++) assert.equal(await health('127.0.0.2'), 200);
  assert.equal(await health('127.0.0.2'), 429);
  assert.equal(await health('127.0.0.3'), 200);
});

test('已授權的停止回執可核對拒絕與限流次數，不保留請求內容', () => {
  const audit = service.denialCounts();
  for (const status of [200, 401, 403, 429, 429, 404]) audit.record(status);
  assert.deepEqual(audit.summary(), { unauthorized: 1, forbidden: 1, rateLimited: 2 });
});

test('只接受指定的 IPv4 工作樹位址與明確連接埠', () => {
  assert.equal(service.pilotOrigin('http://127.0.0.254:43311').hostname, '127.0.0.254');
  for (const host of ['0.0.0.0', '127.0.0.1', '127.0.0.255', '127.1', 'localhost', 'a@127.0.0.4']) {
    assert.throws(() => service.pilotOrigin('http://' + host + ':43311'));
  }
  assert.throws(() => service.pilotOrigin('http://127.0.0.2:43311/a'));
});

test('授權只綁首次取得的 cookie，挑戰值不可當 cookie 或重複授權', () => {
  const sessions = service.createSessions();
  const { challenge, cookie } = sessions.issue();
  assert.equal(sessions.accepts(cookie), false);
  assert.equal(sessions.authorize(randomUUID()), false);
  assert.equal(sessions.authorize(challenge), true);
  assert.equal(sessions.authorize(challenge), false);
  assert.equal(sessions.accepts(challenge), false);
  assert.equal(sessions.accepts(cookie), true);
  assert.equal(sessions.accepts(sessions.issue().cookie), false);
});

test('瀏覽器只把官方測試主機的唯讀 RPC 轉向同源，不傳送外部請求', async () => {
  const storage = new Map();
  const browser = {
    location: new URL('http://127.0.0.2:43111/app/today/'),
    sessionStorage: { setItem: (key, value) => storage.set(key, value) },
    fetch: async (url, init) => {
      assert.equal(init.headers.has('authorization'), false);
      assert.equal(init.headers.has('apikey'), false);
      assert.equal(init.credentials, 'same-origin');
      assert.equal(init.redirect, 'error');
      return { url: String(url), body: init.body };
    },
  };
  const id = randomUUID();
  service.installBrowserSession(browser, id);
  const key = storage.get('/session-auth.invalid');
  assert.equal(JSON.parse(storage.get(key)).user.id, id);
  const init = { method: 'POST', body: '{}', headers: { authorization: 'fixture', apikey: 'fixture' } };
  for (const name of ['dt_read', 'dt_status']) {
    const path = '/rest/v1/rpc/' + name;
    const result = await browser.fetch('https://auth.invalid' + path, init);
    assert.deepEqual(result, { url: browser.location.origin + path, body: '{}' });
  }
  for (const url of ['https://auth.invalid/rest/v1/rpc/dt_write',
    'https://auth.invalid.evil.invalid/rest/v1/rpc/dt_read', 'https://auth.invalid/auth/v1/token']) {
    await assert.rejects(browser.fetch(url, init), /僅允許本機唯讀測試/);
  }
});
