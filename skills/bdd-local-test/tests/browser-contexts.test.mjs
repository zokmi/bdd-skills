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
  const browser={contexts:()=>[...contexts],newContext(){events.push('new');if(fault==='init')throw Error('init');return add();}};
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
