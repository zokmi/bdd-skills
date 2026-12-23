import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { withBrowserContexts } from '../scripts/lib/browser-contexts.mjs';
import { planUiStrategies } from '../scripts/lib/ui-strategy.mjs';

/** 模擬具名 CLI、空白控制頁與可插入異常的獨立 Context。 */
function fixture(fault) {
  const events=[];
  const contexts=[];
  function add() {
    const page={url:()=> 'about:blank',context:()=>context};
    const context={pages:()=>[page],browser:()=>browser,newPage:()=>page,cookies:()=>[],
      close(){events.push('release');if(fault!=='leak')contexts.splice(contexts.indexOf(context),1);}};
    contexts.push(context);
    return context;
  }
  const browser={contexts:()=>[...contexts],newContext(){
    if(fault==='reserve' && events.length)throw Error('reserve');
    events.push('new');
    if(fault==='init')throw Error('init');
    return add();
  }};
  const anchor=add().pages()[0];
  const openBrowser=async()=>({name:'owner',async run(cmd,src){
    const value=await vm.runInNewContext('('+src+')(anchor)',{anchor});
    return {result:JSON.stringify(value)};
  },close(){events.push('stop');if(fault==='cleanup')throw Error('cleanup');}});
  const fallback=async name=>{events.push('fallback');return {name,close(){events.push('done');}};};
  const opts={openBrowser,viewport:{width:800,height:600}};
  return {opts,events,fallback,contexts};
}

/** 以已核准的匿名情境產生本組資料。 */
function input(id,kind='draft',change={}) {
  const s={kind,id,role:'anonymous',version:'v1',url:'http://127.0.0.1:5000/support',tenant:'a',isolationId:'slot',...change};
  return [planUiStrategies({scenarios:[s]})[0],{groupId:id,session:id,version:s.version,runId:'run'}];
}

test('首案準備與空白控制頁並行，雙方就緒才可派送，首組仍核對能力',async()=>{
  const {opts,events,fallback}=fixture();
  let release,verify;
  const launch=new Promise(resolve=>{release=resolve;});
  const ready=new Promise(resolve=>{verify=resolve;});
  const task=withBrowserContexts({...opts,openBrowser:async()=>{
    events.push('launch');
    await launch;
    return opts.openBrowser();
  },prepareFirst:async()=>{
    events.push('prepare');
    return ready;
  }},async(pool,value,timing)=>{
    assert.equal(value,'verified');
    assert.ok(timing.waitMs>=0 && timing.overlapMs>=0 && timing.openMs>=timing.overlapMs);
    const a=await pool.open(...input('a'),fallback);
    await a.close();
  });
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(events,['launch','prepare']);
  verify('verified');
  release();
  await task;
  assert.deepEqual(events,['launch','prepare','new','release','stop']);
});

test('控制頁先就緒也不能提早執行，準備成功後即使未借用也會關閉',async()=>{
  const {opts,events}=fixture();
  await withBrowserContexts({...opts,prepareFirst:async()=>{
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(events,[]);
  }},(_pool,_prepared,timing)=>{
    assert.equal(timing.waitMs,0);
    events.push('use');
  });
  assert.deepEqual(events,['use','stop']);
});

test('準備失敗等候預熱回收，雙重錯誤皆保留且不派送',async()=>{
  for(const fault of ['prepare','launch','both','cleanup']){
    const {opts,events}=fixture(fault);
    const task=withBrowserContexts({...opts,openBrowser:async()=>{
      await new Promise(resolve=>setImmediate(resolve));
      if(fault==='launch'||fault==='both')throw Error('launch');
      return opts.openBrowser();
    },prepareFirst(){
      if(fault!=='launch')throw Error('prepare');
    }},()=>events.push('use'));
    await assert.rejects(task,e=>fault==='both'||fault==='cleanup'
      ? e instanceof AggregateError && e.errors.length===2 : e.message===fault);
    assert.deepEqual(events,fault==='launch'||fault==='both'?[]:['stop']);
  }
});

test('預熱後首組不相容先關閉再回退，無效設定不啟動',async()=>{
  const {opts,events,fallback}=fixture();
  await assert.rejects(withBrowserContexts({...opts,prepareFirst:true},()=>{}),/設定/);
  await withBrowserContexts({...opts,prepareFirst:()=>true},async pool=>{
    const s=await pool.open(...input('a','login'),fallback);
    await s.close();
  });
  assert.deepEqual(events,['stop','fallback','done']);
});

test('最後命令回傳原結果，先關閉再預建，交接前重新檢查空白狀態',async()=>{
  const {opts,events,fallback,contexts}=fixture();
  await withBrowserContexts({...opts,combineClose:true},async pool=>{
    const a=await pool.open(...input('a'),fallback,true);
    const reply=await a.finish('run-code','async page=>{page.dirty=true;return [1,true]}');
    assert.equal(reply.result,'[1,true]');
    assert.deepEqual(events,['new','release','new']);
    await assert.rejects(a.run('run-code','async page=>true'));
    await a.close();
    const b=await pool.open(...input('b'),fallback);
    assert.equal(b.prepared,true);
    assert.equal((await b.finish('run-code','async page=>!!page.dirty')).result,'false');
    await b.close();
    assert.equal(contexts.length,1);
  });
  assert.deepEqual(events,['new','release','new','release','stop']);
});

test('最後操作污染控制頁時不得交接、回退或回報成功',async()=>{
  for(const reserve of [false,true]){
    const {opts,events,fallback}=fixture();
    await assert.rejects(withBrowserContexts({...opts,combineClose:true},async pool=>{
      const a=await pool.open(...input('a'),fallback,reserve);
      try {
        await assert.rejects(a.finish('run-code','async page=>{page.context().browser().contexts()[0].cookies=()=>[{}]}'),/控制頁變動/);
      }
      finally { await a.close(); }
    }),/未正常完成/);
    assert.deepEqual(events,['new','stop']);
  }
});

test('預建頁被污染或關閉失敗均中止，不移交操作',async()=>{
  for(const fault of ['dirty','leak']){
    const {opts,events,fallback,contexts}=fixture(fault);
    await assert.rejects(withBrowserContexts({...opts,combineClose:true},async pool=>{
      const a=await pool.open(...input('a'),fallback,true);
      await a.finish('run-code','async page=>true');
      await a.close();
      contexts[1].cookies=()=>[{}];
      const b=await pool.open(...input('b'),fallback);
      await b.finish('run-code','async page=>{page.executed=true}');
      await b.close();
    }));
    assert.ok(!events.includes('fallback'));
    assert.ok(!contexts[1].pages()[0].executed);
  }
});

test('預建不可用先確認回收，再將後續組交給專屬程序，不重送前案',async()=>{
  const {opts,events,fallback}=fixture('reserve');
  await withBrowserContexts({...opts,combineClose:true},async pool=>{
    const a=await pool.open(...input('a'),fallback,true);
    assert.equal((await a.finish('run-code','async page=>42')).result,'42');
    assert.deepEqual(events,['new','release','stop']);
    await a.close();
    const b=await pool.open(...input('b'),fallback);
    assert.equal(b.mode,'standalone');
    await b.close();
  });
  assert.deepEqual(events,['new','release','stop','fallback','done']);
});

test('末次回執被替換時拒絕重送與下組借用',async()=>{
  const {opts,events,fallback}=fixture();
  const launch=opts.openBrowser;
  opts.openBrowser=async()=>{
    const host=await launch();
    let calls=0;
    return {...host,async run(...args){
      const value=await host.run(...args);
      return ++calls===2?{result:'{}'}:value;
    }};
  };
  await assert.rejects(withBrowserContexts({...opts,combineClose:true},async pool=>{
    const a=await pool.open(...input('a'),fallback,true);
    await assert.rejects(a.finish('run-code','async page=>true'),/結束回執/);
    await assert.rejects(a.run('run-code','async page=>true'));
    await a.close();
    await assert.rejects(pool.open(...input('b'),fallback));
  }),/未正常完成/);
  assert.deepEqual(events,['new','release','new','stop']);
});

test('同一程序循序開獨立 Context，舊控制代碼與並行借用均拒絕',async()=>{
  const {opts,events,fallback}=fixture();
  await withBrowserContexts(opts,async pool=>{
    const a=await pool.open(...input('a'),fallback);
    await assert.rejects(pool.open(...input('b'),fallback));
    await a.run('run-code','async page=>{page.changed=true}');
    await Promise.all([a.close(),a.close()]);
    const b=await pool.open(...input('b','loginView'),fallback);
    await assert.rejects(a.run('run-code','async page=>true'));
    assert.equal((await b.run('run-code','async page=>!!page.changed')).result,'false');
    await b.close();
  });
  assert.deepEqual(events,['new','release','new','release','stop']);
});

test('相依能力失敗先回收再降級，登入與寫入不借用',async()=>{
  for(const kind of ['draft','login','write','form','role']){
    const {opts,events,fallback}=fixture('init');
    await withBrowserContexts(opts,async pool=>{
      const a=await pool.open(...input('a',kind),fallback);
      await a.close();
    });
    assert.deepEqual(events,kind==='draft'?['new','stop','fallback','done']:['fallback','done']);
  }
});

test('操作異常、殘留 Context 及程序清理失敗都不回放',async()=>{
  for(const fault of ['leak','action','cleanup']){
    const {opts,events,fallback}=fixture(fault);
    await assert.rejects(withBrowserContexts(opts,async pool=>{
      const a=await pool.open(...input('a'),fallback);
      try { if(fault==='action')await a.run('run-code','async page=>{throw Error("stop")}'); }
      finally { await a.close(); }
    }));
    assert.equal(events.at(-1),'stop');
    assert.ok(!events.includes('fallback'));
  }
});

test('跨版本、服務、租戶、隔離槽、輪次或角色均永久切回獨立瀏覽器',async()=>{
  for (const change of [{version:'v2'},{url:'http://127.0.0.1:5001/'},{tenant:'b'},{isolationId:'b'},{role:'user'},{}]) {
    const {opts,events,fallback}=fixture();
    await withBrowserContexts(opts,async pool=>{
      const a=await pool.open(...input('a'),fallback);
      await a.close();
      const [group,ticket]=input('b','draft',change);
      if (!Object.keys(change).length) ticket.runId='other';
      const b=await pool.open(group,ticket,fallback);
      await b.close();
      const c=await pool.open(...input('c'),fallback);
      await c.close();
    });
    assert.deepEqual(events,['new','release','stop','fallback','done','fallback','done']);
  }
});

test('建立與回收同時失敗禁止回退',async()=>{
  const {opts,events,fallback}=fixture('init');
  const launch=opts.openBrowser;
  opts.openBrowser=async()=>({...await launch(),close(){throw Error('cleanup');}});
  await assert.rejects(withBrowserContexts(opts,pool=>pool.open(...input('a'),fallback)),AggregateError);
  assert.deepEqual(events,['new']);
});

test('無效或錯組回執中止並清理，不得回退',async()=>{
  for (const result of ['bad','"other"','{"unavailable":"wrong"}']) {
    const {opts,events,fallback}=fixture();
    const launch=opts.openBrowser;
    opts.openBrowser=async()=>({...await launch(),run:()=>({result})});
    await assert.rejects(withBrowserContexts(opts,pool=>pool.open(...input('a'),fallback)));
    assert.deepEqual(events,['stop']);
  }
});
