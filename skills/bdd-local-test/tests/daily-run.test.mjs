import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { runDaily } from '../scripts/lib/daily-run.mjs';
import { measureWorker } from '../scripts/lib/run-handoff.mjs';

const url = 'http://127.0.0.1:5123/';
const checks = [{id:'heading',role:'heading',text:'Order 1'}, {id:'state',role:'status',text:'paid'}];

/** 每輪使用不同私有目錄。 */
function options(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'daily-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  return {dir,runId:'R1'};
}

/** 模擬具名 CLI，實際執行產生的檢查。 */
function browser(calls, target=url) {
  return async (command, code) => {
    calls.push(command);
    const page = {goto:async()=>{},url:()=>typeof target==='function'?target():target,
      getByRole:role=>({innerText:async()=>role==='heading'?'Order 1':'paid'})};
    return {result:await vm.runInNewContext(code)(page)};
  };
}

test('自動合併唯讀檢查，逐條回傳，並收集本輪工作端時間', async t => {
  const opts = options(t), calls = [];
  const {result,profile} = await runDaily(opts, async run => {
    await measureWorker('browserStart',async()=>{});
    await run.phase('apiAction',async()=>{});
    return run.readText({url,checks,cli:browser(calls)});
  });
  assert.deepEqual(calls,['run-code']);
  assert.deepEqual(result,[{id:'heading',actual:'Order 1'},{id:'state',actual:'paid'}]);
  assert.equal(profile.counts.cliCalls,1);
  assert.equal(profile.spanCount,3);
  assert.ok(profile.browserStartMs>=0);
  assert.ok(!fs.readFileSync(path.join(opts.dir,'profile.json'),'utf8').includes('paid'));
});

test('錯誤預期、錯頁與不完整回執均中止，不重送且保存計時', async t => {
  let reads = 0;
  for (const [cli, expected, reason] of [
    [browser([]),[checks[0],{...checks[1],text:'pending'}],/mismatch-state/],
    [browser([],url+'other'),checks,/target/],
    [browser([],()=>++reads===4?url+'other':url),checks,/target/],
    [async()=>({result:'bad payload'}),checks,/唯讀回執格式錯誤$/],
    [async()=>({result:[]}),checks,/回執不完整/],
  ]) {
    const opts=options(t);
    await assert.rejects(runDaily(opts,run=>run.readText({url,cli,checks:expected})),reason);
    assert.equal(JSON.parse(fs.readFileSync(path.join(opts.dir,'profile.json'))).counts.cliCalls,1);
  }
  assert.equal(reads,4);
});

test('第九項錯誤時只交回已驗的完整區段，保留未確認清單', async t => {
  const calls = [];
  const many = Array.from({length:8},(_,i)=>({...checks[0],id:'id'+i}));
  const all = [...many,{...checks[1],text:'pending'},checks[0]];
  await assert.rejects(runDaily(options(t),run=>run.readText({url,cli:browser(calls),checks:all})),error=>{
    assert.deepEqual(error.completed.map(r=>r.id),many.map(r=>r.id));
    assert.deepEqual(error.unconfirmed,['state','heading']);
    assert.match(error.message,/mismatch-state/);
    return true;
  });
  assert.equal(calls.length,2);
});

test('拒絕遠端網址、重複識別和非唯讀操作，送出前檢查', async t => {
  const calls=[];
  for (const change of [{url:'https://example.org/'},{checks:[checks[0],checks[0]]},{checks:[{...checks[0],action:'click'}]}]) {
    await assert.rejects(runDaily(options(t),run=>run.readText({url,checks,cli:browser(calls),...change})));
  }
  assert.deepEqual(calls,[]);
});

test('計時保存衝突不重做操作，不遮蔽原錯誤', async t => {
  const opts=options(t);
  await runDaily(opts,async()=>1);
  let calls=0;
  const outcome=await runDaily(opts,async()=>++calls);
  assert.equal(outcome.result,1);
  assert.equal(outcome.profile,null);
  await assert.rejects(runDaily(opts,async()=>{throw Error('original')}),/original/);
});

test('同程序批次交接受輪次與單次標記保護，建立票據不冒充派送',async t=>{
  const opts=options(t);
  const file=path.join(opts.dir,'batch.json');
  const group={groupId:'G',attempt:1,assignmentSha256:'a'.repeat(64),environmentRefs:['env'],
    fixtureRefs:['venue'],engineeringChecks:[]};
  fs.writeFileSync(file,JSON.stringify({version:1,runId:'other',groups:[group]}));
  const {profile}=await runDaily(opts,async run=>{
    await assert.rejects(run.handoffs(file));
    fs.writeFileSync(file,JSON.stringify({version:1,runId:opts.runId,groups:[group]}));
    const [ticket]=await run.handoffs(file);
    assert.equal(ticket.groupId,'G');
    assert.equal(fs.existsSync(path.join(ticket.workerDir,'sent.json')),false);
    await assert.rejects(run.handoffs(file));
  });
  assert.ok(Number.isFinite(profile.handoffMs));
  assert.equal(profile.counts.agentDispatches,null);
});

test('跨八項自動拆段、保持順序，並行輪次不混入另一輪', async t => {
  const calls = [];
  const many = Array.from({length:9},(_,i)=>({...checks[0],id:'id'+i}));
  const [a,b] = await Promise.all([
    runDaily(options(t),run=>run.readText({url,cli:browser(calls),checks:many})),
    runDaily(options(t),()=>measureWorker('report',async()=>1)),
  ]);
  assert.deepEqual(a.result.map(row=>row.id),many.map(row=>row.id));
  assert.equal(a.profile.counts.cliCalls,2);
  assert.equal(a.profile.reportMs,null);
  assert.equal(b.profile.uiActionMs,null);
  assert.equal(b.profile.spanCount,1);
});

test('錯序、異值、錯誤狀態或偽造部分回執皆拒收', async t => {
  const rows = checks.map(({id,text})=>({id,actual:text}));
  for (const reply of [{result:rows.slice().reverse()},{result:[rows[0],{id:'state',actual:'pending'}]},
    {isError:true,result:rows},{result:rows.slice(1)}]) {
    await assert.rejects(runDaily(options(t),run=>run.readText({url,checks,cli:async()=>reply})),/回執/);
  }
});
