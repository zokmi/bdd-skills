import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createBuildHost, watchInstallation } from '../scripts/lib/build-host.mjs';

/** 私有來源、快取與可替換的服務探測。 */
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'build-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'src');
  const cache = path.join(root, 'cache');
  fs.mkdirSync(source);
  fs.mkdirSync(cache);
  const file = path.join(source, 'main.ts');
  fs.writeFileSync(file, 'one');
  const counts = { builds: 0, starts: 0, closes: 0 };
  const request = { revision: 'a', recipe: 'dev', isolationId: 'faq' };
  const options = {
    source, cache, inputs: ['main.ts'], dependencies: () => 'installed',
    build(dir) {
      counts.builds++;
      fs.copyFileSync(file, path.join(dir, 'index.html'));
    },
    start({ version }) {
      counts.starts++;
      return { url: 'http://127.0.0.1:3900/', version, close() { counts.closes++; } };
    },
    probe(service, challenge) { return { version: service.version, challenge }; },
  };
  return { source, file, cache, options, counts, request };
}

test('冷建置、服務重用、重開宿主讀取產物與隔離切換', async t => {
  const { options, request, counts } = fixture(t);
  const host = createBuildHost(options);
  const read = value => value;
  const first = await host.run(request, read);
  assert.equal(first.buildHit, false);
  assert.equal((await host.run(request, read)).serviceHit, true);
  const other = await host.run({ ...request, isolationId: 'other' }, read);
  assert.equal(other.serviceHit, false);
  assert.equal(other.buildHit, true);
  await host.close();
  const next = createBuildHost(options);
  assert.equal((await next.run(request, read)).version, first.version);
  await next.close();
  assert.deepEqual(counts, { builds: 1, starts: 3, closes: 3 });
});

test('同時就緒的獨立檢查共用一次準備，前後查實體版本，失敗也等所有借用歸還',async t=>{
  const {options,request,counts}=fixture(t);
  const challenges=new Set();
  const host=createBuildHost({...options,probe(service,challenge){
    challenges.add(challenge);
    return options.probe(service,challenge);
  }});
  const values=await host.runReady(request,[r=>r,r=>r,r=>r]);
  assert.equal(values[0],values[2]);
  assert.equal(challenges.size,2);
  assert.equal((await host.runReady(request,[r=>r]))[0].serviceHit,true);
  assert.equal(challenges.size,4);
  let finished=false;
  await assert.rejects(host.runReady(request,[()=>{throw Error('broken');},async()=>{
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(counts.closes,0);
    finished=true;
  }]),/broken/);
  assert.ok(finished);
  assert.deepEqual(counts,{builds:1,starts:1,closes:1});
});

test('並行借用期間若來源、產物或服務漂移就阻塞，無效批次不能啟動',async t=>{
  for(const fault of ['source','artifact','service']){
    const {options,request,counts,file}=fixture(t);
    let healthy=true;
    const host=createBuildHost({...options,probe:(s,c)=>healthy?options.probe(s,c):{}});
    for(const list of [[],[null],Array(17).fill(()=>{})]) await assert.rejects(host.runReady(request,list));
    assert.equal(counts.starts,0);
    await assert.rejects(host.runReady(request,[artifact=>{
      if(fault==='service') healthy=false;
      else fs.writeFileSync(fault==='source'?file:path.join(artifact.dir,'index.html'),'changed');
    }]),/漂移/);
    assert.equal(counts.closes,1);
  }
});

test('未提交來源、設定、版本與安裝相依變更使快取失效，破損產物重建', async t => {
  const { options, request, counts, file } = fixture(t);
  let installed = 'v1';
  options.dependencies = () => installed;
  const host = createBuildHost(options);
  const run = () => host.run(request, v => v);
  const first = await run();
  fs.writeFileSync(path.join(first.dir, 'index.html'), 'bad');
  assert.equal((await run()).buildHit, false);
  fs.writeFileSync(file, 'two');
  assert.notEqual((await run()).version, first.version);
  request.recipe = 'prod';
  await run();
  request.revision = 'b';
  await run();
  installed = 'v2';
  await run();
  assert.equal(counts.builds, 6);
  await host.close();
});

test('重用前探測失敗改開自有服務，新服務回執不符不得交付', async t => {
  const { options, request, counts } = fixture(t);
  let health = true;
  const probe = options.probe;
  options.probe = (...args) => health ? probe(...args) : { challenge: 'old' };
  const host = createBuildHost(options);
  await host.run(request, () => {});
  health = false;
  await assert.rejects(host.run(request, () => assert.fail()), /探測/);
  assert.equal(counts.closes, 2);
  await host.close();
});

test('建置中來源漂移、空輸出及失敗不得發布', async t => {
  const { options, request, file, cache } = fixture(t);
  for (const build of [() => {}, () => { throw Error('build'); }, dir => {
    fs.writeFileSync(path.join(dir, 'a'), 'a');
    fs.writeFileSync(file, 'updated');
  }]) {
    const host = createBuildHost({ ...options, build });
    await assert.rejects(host.run(request, () => {}));
    assert.ok(!fs.readdirSync(cache).some(name => name.endsWith('.json')));
  }
});

test('排除越界輸入、符號連結及非本機端點', async t => {
  const { options, request, source, cache } = fixture(t);
  fs.symlinkSync(cache, path.join(source, 'link'), 'junction');
  for (const inputs of [[], ['../cache'], ['link'], ['link/missing']]) {
    await assert.rejects(async () => createBuildHost({ ...options, inputs }).run(request, () => {}));
  }
  const host = createBuildHost({ ...options, start: () => ({ url: 'https://example.com/', close() {} }) });
  await assert.rejects(host.run(request, () => {}), /本機/);
});

test('只允許序列借用，實測失敗關閉服務，後續可再次使用快取', async t => {
  const { options, request, counts } = fixture(t);
  const host = createBuildHost(options);
  await assert.rejects(host.run(request, async () => {
    await assert.rejects(host.run(request, () => {}), /使用中/);
    await assert.rejects(host.close(), /使用中/);
    throw Error('test failed');
  }), /test failed/);
  assert.equal(counts.closes, 1);
  assert.equal((await host.run(request, v => v)).buildHit, true);
  await host.close();
});

/** 保留原生事件順序，只記錄事件類型、測試階段與是否為本測資。 */
function observeInstallation(t) {
  const watch = fs.watch;
  const events = [];
  let count = 0;
  t.mock.method(fs, 'watch', (dir, options, listener) => {
    const index = ++count;
    const watcher = watch(dir, options, (event, name) => {
      events.push([index, event, name === 'main.ts' ? 'seed' : name ? 'other' : 'empty']);
      listener(event, name);
    });
    watcher.on('error', () => events.push([index, 'error']));
    watcher.on('close', () => events.push([index, 'close']));
    return watcher;
  });
  return events;
}

test('穩定目錄的兩個原生監看各自持有識別碼，關閉不影響另一個', async t => {
  const dir = fileURLToPath(new URL('../schemas/', import.meta.url));
  const a = watchInstallation(dir);
  t.after(() => a.close());
  const b = watchInstallation(dir);
  t.after(() => b.close());
  const first = await a.dependencies();
  assert.notEqual(first, await b.dependencies());
  b.close();
  await assert.rejects(b.dependencies(), /監看失效/);
  assert.equal(await a.dependencies(), first);
});

test('原生監看對照：先確認建檔事件送達，再開始兩個監看', async t => {
  const { source, file } = fixture(t);
  const ready = fs.watch(source, { recursive: true });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('未收到建檔事件')), 5000);
      ready.on('error', reject);
      ready.on('change', (event, name) => {
        if (name === 'ready.txt') {
          clearTimeout(timer);
          resolve();
        }
      });
      fs.writeFileSync(path.join(source, 'ready.txt'), 'ready');
    });
  } finally { ready.close(); }
  const a = watchInstallation(source);
  t.after(() => a.close());
  const b = watchInstallation(source);
  t.after(() => b.close());
  assert.notEqual(await a.dependencies(), await b.dependencies());
  b.close();
  await assert.rejects(b.dependencies(), /監看失效/);
  fs.writeFileSync(file, 'changed');
  await assert.rejects(async () => {
    for (let i = 0; i < 100; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
      await a.dependencies();
    }
  }, /監看失效/);
});

for (const event of ['change', 'rename', 'error', 'close']) {
  for (const early of [true, false]) {
    test('監看失效不可復用：' + event + (early ? ' 首次讀取中' : ' 已借用'), async t => {
      const emitter = new EventEmitter();
      emitter.close = () => emitter.emit('close');
      t.mock.method(fs, 'watch', (dir, options, listener) => {
        assert.equal(options.recursive, true);
        return emitter.on('change', listener);
      });
      const lease = watchInstallation(fixture(t).source);
      t.after(() => lease.close());
      if (!early) assert.equal(await lease.dependencies(), await lease.dependencies());
      const pending = lease.dependencies();
      if (event === 'change' || event === 'rename') emitter.emit('change', event, null);
      else emitter.emit(event, new Error('模擬中斷'));
      await assert.rejects(pending, /監看失效/);
      await assert.rejects(lease.dependencies(), /監看失效/);
    });
  }
}

for (const [label, mutate] of [
  ['直接寫入', file => fs.writeFileSync(file, 'two')],
  ['新增子目錄', file => fs.mkdirSync(file + '.dir')],
  ['改名', file => fs.renameSync(file, file + '.old')],
  ['刪除', file => fs.unlinkSync(file)],
  ['覆寫後還原', file => { fs.writeFileSync(file, 'two'); fs.writeFileSync(file, 'one'); }],
]) {
  test('原生監看須停止重用：' + label, async t => {
    const { source, file } = fixture(t);
    const events = observeInstallation(t);
    const lease = watchInstallation(source);
    t.after(() => lease.close());
    try {
      await lease.dependencies();
    } catch (error) {
      t.diagnostic('變更前 ' + JSON.stringify(events));
      throw error;
    }
    mutate(file);
    await assert.rejects(async () => {
      for (let i = 0; i < 100; i++) {
        await new Promise(resolve => setTimeout(resolve, 20));
        await lease.dependencies();
      }
    }, /監看失效/);
    await assert.rejects(lease.dependencies(), /監看失效/);
  });
}

test('監看識別碼不跨安裝，套件異動或關閉後停止重用', async t => {
  const events = observeInstallation(t);
  const { source, file } = fixture(t);
  const installation = watchInstallation(source);
  const other = watchInstallation(source);
  try {
    try {
      assert.notEqual(await installation.dependencies(), await other.dependencies());
    } catch (error) {
      t.diagnostic('首次讀取前 ' + JSON.stringify(events));
      throw error;
    }
    other.close();
    await assert.rejects(other.dependencies(), /監看失效/);
    fs.writeFileSync(file, 'changed');
    await assert.rejects(async () => {
      for (let i = 0; i < 100; i++) {
        await new Promise(resolve => setTimeout(resolve, 20));
        await installation.dependencies();
      }
    }, /相依安裝/);
  } finally {
    installation.close();
    other.close();
  }
});

test('破損索引與錯誤目錄不得借用，探測逾時可替換舊端點', async t => {
  const { options, request, counts, cache } = fixture(t);
  let stale = false;
  const probe = options.probe;
  options.probe = (...args) => {
    if (stale) { stale = false; throw Error('timeout'); }
    return probe(...args);
  };
  const host = createBuildHost(options);
  const run = () => host.run(request, v => v);
  const { key, version } = await run();
  stale = true;
  const replaced = await run();
  assert.equal(replaced.serviceHit, false);
  assert.equal(replaced.buildHit, true);
  for (const value of ['{', JSON.stringify({ key, version, name: '../src' })]) {
    fs.writeFileSync(path.join(cache, key + '.json'), value);
    assert.equal((await run()).buildHit, false);
  }
  await host.close();
  assert.deepEqual(counts, { starts: 4, closes: 4, builds: 3 });
});

test('服務啟動期間來源改變即關閉，清理失敗保留兩種錯誤', async t => {
  const { options, request, file } = fixture(t);
  const start = options.start;
  const host = createBuildHost({ ...options, start(data) {
    fs.writeFileSync(file, 'changed');
    return { ...start(data), close() { throw Error('cleanup'); } };
  } });
  await assert.rejects(host.run(request, () => assert.fail()), e =>
    e instanceof AggregateError && /來源變動/.test(e.errors[0].message) && e.errors[1].message === 'cleanup');
});

test('清理失敗的服務不得再借用，釋放成功後只能另開', async t => {
  const { options, request, counts } = fixture(t);
  let blocked = true;
  const start = options.start;
  const host = createBuildHost({ ...options, start(data) {
    const service = start(data);
    return { ...service, close() {
      if (blocked) throw Error('cleanup');
      service.close();
    } };
  } });
  await assert.rejects(host.run(request, () => { throw Error('test'); }), AggregateError);
  let used = false;
  await assert.rejects(host.run(request, () => { used = true; }));
  assert.equal(used, false);
  blocked = false;
  assert.equal((await host.run(request, value => value)).serviceHit, false);
  assert.equal(counts.starts, 2);
  await host.close();
});

test('禁止沿用漂移的端點，探測期間目標變動也不交付', async t => {
  const { options, request, counts } = fixture(t);
  let service;
  let change = false;
  const host = createBuildHost({ ...options,
    start(data) { service = options.start(data); return service; },
    probe(s, challenge) {
      if (change) s.url = 'http://127.0.0.1:9999/';
      return options.probe(s, challenge);
    },
  });
  await host.run(request, () => {});
  service.url = 'https://example.com/';
  assert.equal((await host.run(request, v => v)).serviceHit, false);
  assert.equal(counts.starts, 2);
  change = true;
  await assert.rejects(host.run(request, () => assert.fail()), /探測/);
  assert.equal(counts.closes, 3);
});
