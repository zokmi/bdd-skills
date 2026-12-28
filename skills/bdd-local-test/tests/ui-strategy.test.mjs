import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import vm from 'node:vm';
import path from 'node:path';
import { planUiStrategies, runUiStrategies } from '../scripts/lib/ui-strategy.mjs';
import { maskLocator } from './evidence-mask-fixture.mjs';
import { createUiPreparation, finishUiPreparation, acknowledgeUiAgent } from '../scripts/lib/ui-preparation.mjs';

const url = 'http://127.0.0.1:5000/faq';
const support = 'http://127.0.0.1:5000/support';
const scope = { url, version: 'v1', tenant: 'public', isolationId: 'front' };
const profile = { ...scope, initialAbsent: '.answer', buttons: ['button','.second'],
  toggle: { scope: 'main', controls: [{ button: 'button', answer: '.answer' }] } };

/** 固定核准的匿名唯讀操作。 */
function read(id, button = 'button') {
  return { ...scope, id, role: 'anonymous', kind: 'read', batches: [{ id, steps: [
    { id: 'start', action: 'hidden', selector: '.answer' },
    { id: 'open', action: 'click', selector: button },
    { id: 'end', action: 'visible', selector: '.answer' },
  ] }] };
}

/** 須由獨立宿主執行的非共用情境。 */
function dedicated(id, kind = 'form') {
  return { ...scope, id, kind, role: 'anonymous', ...(kind === 'navigate' ? { endUrl: support } : {}) };
}

test('只合併相鄰且同範圍的靜態唯讀情境，保留原始順序與隔離邊界', () => {
  const scenarios = [read('a'),read('b'),read('c','.second'),read('d','.second'),dedicated('e','navigate'),
    dedicated('f'), dedicated('g','login'),dedicated('h','write'),dedicated('i','role'),read('j')];
  const plan = planUiStrategies({ scenarios, profiles: [profile] });
  assert.deepEqual(plan.map(g => g.strategy), ['local','reload','resident','isolated','isolated','isolated','isolated','local']);
  assert.deepEqual(plan.map(g => g.scenarios.length), [2,2,1,1,1,1,1,1]);
  assert.deepEqual(plan.flatMap(g => g.scenarios.map(s => s.id)),scenarios.map(s => s.id));
});

test('證據不足不啟用局部還原，版本、租戶、頁面或隔離槽不同不能共用', () => {
  const multi = read('x');
  multi.batches.push(read('more').batches[0]);
  const missing = read('y');
  missing.batches[0].steps[0].action = 'visible';
  const plan = planUiStrategies({ scenarios: [multi,missing], profiles: [profile] });
  assert.equal(plan[0].strategy,'reload');
  for (const change of [{ url: support },{ version:'v2' },{ tenant:'private' },{ isolationId:'second' }]) {
    const opts = { scenarios:[read('a'),{ ...read('b'), ...change }], profiles:[profile,{ ...profile,...change }] };
    assert.equal(planUiStrategies(opts).length,2);
    assert.throws(() => planUiStrategies({ ...opts, profiles:[profile] }));
  }
});

test('未核准按鈕、未知動作、混入敏感設定、重複 ID 及非本機跳轉均在啟動前阻擋', async () => {
  for (const scenarios of [[read('x','form button')],[read('x'),read('x')],[dedicated('x','other')],
    [{ ...read('x'), role:'member' }],[{ ...read('x'), write:true }],[{...dedicated('a','navigate'),endUrl:'http://127.0.0.1:9000/faq'}],
    [{ ...read('x'), url:'https://example.org/' }]]) {
    let prepared = false;
    await assert.rejects(runUiStrategies({ scenarios, profiles:[profile], prepare() { prepared = true; } }));
    assert.equal(prepared,false);
  }
  assert.throws(() => planUiStrategies({ scenarios:[read('x')],profiles:[profile,profile] }));
});

test('超過段數上限自動拆組，禁止錯序或跨情境重複證據 ID', () => {
  const scenarios = Array.from({ length:33 },(_,i) => read('q'+i));
  assert.deepEqual(planUiStrategies({ scenarios,profiles:[profile] }).map(g=>g.scenarios.length),[32,1]);
  scenarios[32].batches[0].id='q0';
  assert.throws(() => planUiStrategies({ scenarios,profiles:[profile] }));
  const a=read('a');
  a.batches[0].id='b';
  for (const mixed of [[a,dedicated('b')],[dedicated('b'),a]]) {
    assert.throws(()=>planUiStrategies({scenarios:mixed,profiles:[profile]}),/取證識別重複/);
  }
});

/** 建立雙回執、獨立工作階段與可注入錯誤的可信宿主。 */
function fixture(t, fault) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'strategy-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  const log = [];
  const scenarios = [dedicated('a','navigate'),dedicated('b'),dedicated('c','login')];
  function prepare(group) {
    const s = group.scenarios[0];
    const name = fault === 'repeat' ? 'same' : 'case-'+s.id;
    const runId=fault==='drift' && s.id==='b'?'other':'run';
    const ticket = createUiPreparation(root,{runId,groupId:s.id,attempt:1,session:name,version:'v1'});
    if (fault!=='missing' || s.id!=='b') acknowledgeUiAgent(ticket,'ready');
    finishUiPreparation(ticket,s.id==='b' && fault==='blocked' ? 'blocked' : 'ready');
    let current = s.url;
    const actual = () => ({ ...scope, role:s.role, session:name, url:current });
    const execute = async () => {
      log.push(s.id);
      current = s.endUrl ?? s.url;
      if (s.id==='b' && fault==='target') current=support;
      return { passed: !(s.id==='b' && fault==='failed'), evidence: s.id+'.png' };
    };
    return { sessionName:name, preparation:ticket, ready:actual, verify:actual,
      openBlank() { log.push('open'); return { name, close() { log.push('close'); } }; },
      connect() {}, resident:execute, isolated:execute };
  }
  return { opts:{ scenarios, profiles:[], prepare }, log };
}

test('匿名專屬末次取證核對頁面與宿主，錯組及狀態漂移不發布，不容許登入操作',async t=>{
  for(const mode of ['ok','drift','host','token','login']){
    const {opts,log}=fixture(t);
    opts.scenarios=[{...scope,id:'a',role:'anonymous',kind:mode==='login'?'login':'draft'}];
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'final-shot-'));
    t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
    fs.mkdirSync(path.join(root,'.bdd/run/evidence'),{recursive:true});
    fs.writeFileSync(path.join(root,'.bdd/config.json'),JSON.stringify({mask:{selectors:['.mask']}}));
    const prepare=opts.prepare;
    let taken=false;
    const page={
      url:()=>taken && mode==='drift'? support:url,
      context:()=>({pages:()=>[page]}),
      locator: selector => selector === 'css=.mask' ? maskLocator() : { isVisible: () => true, count: () => 0 },
      screenshot({path:file}){
        taken=true;
        fs.writeFileSync(file,Buffer.from('89504e470d0a1a0a00000000','hex'));
      },
    };
    opts.prepare=group=>{
      const host=prepare(group);
      return {...host,
        isolated:()=>({passed:true}),
        openBlank(){
          return {...host.openBlank(),async finish(command,source){
            log.push('finish');
            const receipt=await vm.runInNewContext('('+source+')')(page);
            if(mode==='token')receipt.token='wrong';
            return {result:JSON.stringify(receipt)};
          }};
        },
        finalEvidence:{root,visible:'h1',absent:'.member',options:()=>({filename:'.bdd/run/evidence/a.png'}),
          verifyHost:()=>({...host.ready(),version:mode==='host'&&taken?'v2':'v1'})},
      };
    };
    if(mode==='ok'){
      const rows=await runUiStrategies(opts);
      assert.ok(rows[0].evidence.timing.publishMs>=0);
    }else await assert.rejects(runUiStrategies(opts),e=>e.completed.length===0);
    assert.deepEqual(log,mode==='login'?[]:['open','finish','close']);
    assert.equal(fs.existsSync(path.join(root,'.bdd/run/evidence/a.png')),mode==='ok');
  }
});

test('跨頁、表單與登入分別關閉，不共用工作階段', async t => {
  const {opts,log}=fixture(t);
  const rows=await runUiStrategies(opts);
  assert.deepEqual(log,['open','a','close','open','b','close','open','c','close']);
  assert.deepEqual(rows.map(row=>row.strategy),['resident','isolated','isolated']);
});

test('拒絕重用名稱、票據阻塞、目標漂移或操作失敗，不重試且保留前組證據', async t => {
  for(const mode of ['repeat','blocked','target','failed']) {
    const {opts,log}=fixture(t,mode);
    await assert.rejects(runUiStrategies(opts),e=>e.completed?.length===1 && e.completed[0].scenarioId==='a');
    assert.ok(!log.includes('c'));
    assert.equal(log.at(-1),'close');
    assert.equal(log.filter(x=>x==='open').length, ['repeat','blocked'].includes(mode)?1:2);
  }
});

test('只預開下一組，前組關閉後才放行，計時不收集網頁內容', async t => {
  const {opts,log}=fixture(t);
  const lifecycle=[];
  const prepare=opts.prepare;
  opts.prepare=g=>{
    const host=prepare(g);
    host.connect=()=>log.push('connect');
    return host;
  };
  const rows=await runUiStrategies({...opts,preopen:true,lifecycle});
  assert.equal(rows.length,3);
  assert.deepEqual(log.filter(x=>x!=='open'),['connect','a','close','connect','b','close','connect','c','close']);
  assert.ok(log.indexOf('open',1)<log.indexOf('close'));
  assert.equal(lifecycle.length,3);
  for (const item of lifecycle) {
    assert.ok(item.openMs>=0 && item.closeMs>=0 && item.connectMs>=0 && item.verifyMs>=0);
    assert.equal(item.closed,true);
    assert.ok(!JSON.stringify(item).includes(url));
  }
});

test('前組失敗時關閉下一個空白頁，禁止接續導覽與重送', async t => {
  const {opts,log}=fixture(t,'failed');
  const prepare=opts.prepare;
  opts.prepare=g=>({...prepare(g),connect(){log.push('connect');}});
  await assert.rejects(runUiStrategies({...opts,preopen:true}),e=>e.completed.length===1);
  assert.equal(log.filter(x=>x==='open').length,3);
  assert.equal(log.filter(x=>x==='close').length,3);
  assert.equal(log.filter(x=>x==='connect').length,2);
  assert.ok(!log.includes('c'));
});

test('前組失敗立即取消缺少代理回執的預開等待', {timeout:3000}, async t => {
  const {opts,log}=fixture(t,'missing');
  const prepare=opts.prepare;
  opts.prepare=g=>({...prepare(g),timeoutMs:5000,resident:async()=>({passed:false})});
  await assert.rejects(runUiStrategies({...opts,preopen:true}),e=>e.preopenError?.cause?.name==='AbortError');
  assert.deepEqual(log,['open','close']);
});

test('跨輪票據不得在第二組開啟', async t => {
  const {opts,log}=fixture(t,'drift');
  await assert.rejects(runUiStrategies(opts),e=>e.completed.length===1 && /票據不符/.test(e.cause.message));
  assert.equal(log.filter(x=>x==='open').length,1);
});

test('錯組票據與缺少唯讀核對函式皆在開啟前中止', async t => {
  for (const scenario of [dedicated('a'),read('a')]) {
    const {opts,log}=fixture(t);
    const prepare=opts.prepare;
    opts.scenarios=[scenario];
    opts.profiles=[profile];
    opts.prepare=group=>prepare(scenario.kind==='read'?group:{scenarios:[dedicated('wrong')]});
    await assert.rejects(runUiStrategies(opts),e=>/票據不符|缺少唯讀/.test(e.cause.message));
    assert.deepEqual(log,[]);
  }
});

test('同組第二案重載失敗保留首案證據及實際策略', async t => {
  const {opts,log}=fixture(t);
  const prepare=opts.prepare;
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'route-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(path.join(root,'.bdd/run/evidence'),{recursive:true});
  fs.writeFileSync(path.join(root,'.bdd/config.json'),JSON.stringify({mask:{selectors:['.mask']}}));
  opts.scenarios=[read('a','.second'),read('b','.second')];
  opts.profiles=[profile];
  opts.prepare=group=>{
    const host=prepare(group);
    host.evidence={root,visible:'h1',absent:'.user',options:id=>({filename:'.bdd/run/evidence/'+id+'.png'}),verifyHost:host.verify};
    host.verifyReload=()=>false;
    host.openBlank=name=>({name,close(){log.push('close');},run(cmd,src){
      if(src.includes('page.reload')) return {result:'{"run":"slot","build":"v1","ip":"127.0.0.1"}'};
      if(src.includes('maskColor')){
        const image=JSON.parse(src.match(/"path":("(?:[^"\\]|\\.)*")/)[1]);
        fs.writeFileSync(image,Buffer.from('89504e470d0a1a0a00000000','hex'));
        return {};
      }
      return {result:JSON.stringify(['start','open','end'].map(id=>({id,passed:true})))};
    }});
    return host;
  };
  await assert.rejects(runUiStrategies(opts),e=>e.completed?.[0]?.strategy==='reload' && e.completed[0].scenarioId==='a');
  assert.deepEqual(log,['close']);
});
