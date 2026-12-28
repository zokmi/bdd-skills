import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runDaily } from '../scripts/lib/daily-run.mjs';
import { createUiPreparation, acknowledgeUiAgent, finishUiPreparation } from '../scripts/lib/ui-preparation.mjs';
import { withBrowserContexts } from '../scripts/lib/browser-contexts.mjs';
import { planUiStrategies } from '../scripts/lib/ui-strategy.mjs';

/** 模擬具名 CLI、空白控制頁與可插入異常的獨立 Context。 */
function fixture(fault) {
  const events=[];
  const contexts=[];
  function add() {
    let current='about:blank';
    const page={url:()=>current,context:()=>context,goto(url){
      assert.equal(current,'about:blank');
      current=url;
      events.push('visit');
    },getByRole:()=>({innerText:async()=>'Order 1'})};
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

/** 各組各自持有環境與代理回執，模擬同版本兩個匿名頁。 */
function dailyFixture(t, fault) {
  const {opts,events,contexts}=fixture(fault);
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'daily-groups-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const runId='R1';
  const groups=['a','b'].map(id=>{
    const preparation=createUiPreparation(dir,{runId,groupId:id,attempt:1,session:id,version:'v1'});
    finishUiPreparation(preparation,'ready');
    if(fault!=='wait' || id!=='a') acknowledgeUiAgent(preparation,fault==='blocked'&&id==='b'?'blocked':'ready');
    return {preparation,url:'http://127.0.0.1:5000/'+id,role:'anonymous',tenant:'public',isolationId:'slot',
      checks:[{id:'title',role:'heading',text:'Order 1'}]};
  });
  const input={groups,timeoutMs:2000,shared:{name:'owner',viewport:opts.viewport},
    openBlank:opts.openBrowser,verify(id){
      const group=groups.find(g=>g.preparation.groupId===id);
      return {url:group.url,role:group.role,tenant:group.tenant,isolationId:group.isolationId,
        session:id,version:fault==='drift'&&id==='b'?'other':'v1'};
    }};
  return {events,contexts,input,start:()=>runDaily({dir,runId},run=>run.readGroups(input))};
}

test('同輪兩組只啟閉一次，逐組驗證空白 Context，接手前不得導覽',async t=>{
  const {start,events,contexts,input}=dailyFixture(t,'wait');
  const pending=start();
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(events,[]);
  acknowledgeUiAgent(input.groups[0].preparation,'ready');
  const {result,profile}=await pending;
  assert.deepEqual(events,['new','visit','release','new','visit','release','stop']);
  assert.equal(contexts.length,1);
  assert.deepEqual(result.map(r=>[r.groupId,r.observed[0].actual]),[['a','Order 1'],['b','Order 1']]);
  for(const phase of ['browserStartMs','browserCloseMs','agentReceiptMs']) assert.ok(Number.isFinite(profile[phase]));
  assert.equal(profile.counts.cliCalls,5);
});

test('阻塞、版本漂移與後案錯誤不重播，清理未確認不交成功',async t=>{
  for(const fault of ['blocked','drift','wrong','leak','cleanup']){
    const {start,events,input}=dailyFixture(t,fault);
    if(fault==='wrong') input.groups[1].checks[0].text='other';
    await assert.rejects(start(),error=>{
      assert.equal(error.completed.length,fault==='leak'?0:fault==='cleanup'?2:1);
      return true;
    });
    assert.equal(events.filter(e=>e==='stop').length,1);
    assert.equal(events.filter(e=>e==='visit').length,['wrong','cleanup'].includes(fault)?2:1);
  }
});

test('跨輪、角色、租戶、槽位、來源、名稱衝突及未核准操作於啟動前拒絕',async t=>{
  for(const change of [{tenant:'other'},{role:'member'},{isolationId:'x'},{url:'http://127.0.0.1:5001/'},
    {kind:'write'},{checks:[]},{preparation:{runId:'other'}}]){
    const {input,start,events}=dailyFixture(t);
    Object.assign(input.groups[1],change);
    await assert.rejects(start());
    assert.deepEqual(events,[]);
  }
  const {input,start,events}=dailyFixture(t);
  input.shared.name='B';
  await assert.rejects(start());
  assert.deepEqual(events,[]);
});

test('取消與非 Error 例外一律拒收，僅回收本輪控制頁',async t=>{
  for(const fault of ['abort','reject']){
    const {input,start,events}=dailyFixture(t);
    const controller=new AbortController();
    input.signal=controller.signal;
    const verify=input.verify;
    input.verify=id=>{
      if(fault==='reject') throw null;
      controller.abort();
      return verify(id);
    };
    await assert.rejects(start(),e=>e.completed.length===0 && e.unconfirmed.length===2);
    assert.equal(events.includes('visit'),false);
    assert.equal(events.filter(e=>e==='stop').length,1);
  }
});

test('控制頁啟動失敗立即取消未接手的等待，不認領第二組',async t=>{
  const {input,start}=dailyFixture(t,'wait');
  input.openBlank=async()=>{throw Error('launch');};
  await assert.rejects(start(),e=>e.cause instanceof AggregateError && e.cause.errors[1].name==='AbortError');
  assert.equal(fs.existsSync(path.join(input.groups[1].preparation.dir,'claimed')),false);
});

test('兩組已驗後控制頁以空值拒絕關閉仍阻塞，保留證據不重送',async t=>{
  for(const reason of [null,undefined,false]){
    const {input,start,events}=dailyFixture(t);
    const open=input.openBlank;
    input.openBlank=async name=>({...await open(name),close(){
      events.push('stop');
      return Promise.reject(reason);
    }});
    await assert.rejects(start(),error=>{
      assert.ok(error.cause instanceof Error);
      assert.equal(error.completed.length,2);
      assert.deepEqual(error.unconfirmed,[]);
      return true;
    });
    assert.equal(events.filter(e=>e==='visit').length,2);
    assert.equal(events.filter(e=>e==='stop').length,1);
  }
});

test('未授權共用與單一組皆使用獨立程序，查核後才確認完成',async t=>{
  for(const single of [true,false]){
    const {input,start,events}=dailyFixture(t);
    if(single) input.groups.pop();
    else delete input.shared;
    input.openBlank=async name=>({...await fixture().opts.openBrowser(),name,close(){events.push('closed');}});
    const {result,profile}=await start();
    assert.ok(result.every(row=>row.mode==='standalone'));
    assert.equal(events.length,input.groups.length);
    assert.equal(profile.counts.cliCalls,3*input.groups.length);
  }
});

test('明確獨立的末次宿主查核可和關閉重疊，但兩邊結果與錯誤都要收齊',async t=>{
  for(const fail of [false,true]){
    const {input,start,events}=dailyFixture(t);
    input.shared.parallelFinalCheck=true;
    const verify=input.verify,open=input.openBlank;
    let last=0;
    input.verify=async id=>{
      if(id==='b' && ++last===2){
        await new Promise(resolve=>setImmediate(resolve));
        assert.ok(events.includes('stop'));
        if(fail) throw Error('verify');
      }
      return verify(id);
    };
    if(fail) input.openBlank=async name=>({...await open(name),close(){
      events.push('stop');
      throw Error('close');
    }});
    if(fail) await assert.rejects(start(),e=>e.completed.length===1 &&
      e.cause instanceof AggregateError && e.cause.errors.length===2);
    else assert.equal((await start()).result.length,2);
    assert.equal(events.filter(e=>e==='stop').length,1);
  }
});

test('下一組空白預建不支援時先回收再獨立開啟，已完成組不重播',async t=>{
  const {input,start,events}=dailyFixture(t,'reserve');
  const open=input.openBlank;
  const other=fixture();
  input.openBlank=async name=>{
    if(name==='owner') return open(name);
    assert.equal(name,'b');
    assert.equal(events.at(-1),'stop');
    return {...await other.opts.openBrowser(),name};
  };
  const {result,profile}=await start();
  assert.deepEqual(result.map(row=>[row.groupId,row.mode]),[['a','context'],['b','standalone']]);
  assert.deepEqual(events,['new','visit','release','stop']);
  assert.deepEqual(other.events,['visit','stop']);
  assert.equal(profile.counts.cliCalls,7);
});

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
