import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runDaily } from '../scripts/lib/daily-run.mjs';
import * as batch from '../scripts/lib/fixture-batch.mjs';

/** 模擬專用測試 API，查回故意反序，以業務鍵核實。 */
function setup(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'fixture-batch-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const url='http://127.0.0.1:4001/';
  const scope={environment:'test',databaseTarget:'db',role:'manager',tenant:'t',account:'m',
    dataScope:['venues'],url,api:url,writeAuthorized:true};
  const session={...scope,subject:'user',authorized:true,fixtureOwner:true};
  const item={type:'venue',resourceId:'venues',alias:'a',owner:'org',requiredState:'open'};
  const other={...item,alias:'b'};
  const ids=new Map([['a','1']]);
  const calls=[];
  const input={project:'test',scope,requests:[item,other,item],authenticate:()=>session,
    readMany(keys){
      calls.push(keys.map(k=>k.alias).join(','));
      return keys.map(k=>({...k,target:'db',tenant:'t',role:'manager',subject:'user',authorized:true,
        evidence:'read-1',...(ids.has(k.alias)?{status:'found',id:ids.get(k.alias),state:'open',visible:true}
          :{status:'missing'})})).reverse();
    },
    createOne(k){calls.push('create');ids.set(k.alias,'2');return {id:'2',evidence:'create-1'};},
  };
  return {input,session,calls,ids,start:fn=>runDaily({dir,runId:'R'},fn??(run=>run.fixtures(input)))};
}

test('預覽保留原需求順序，查詢同鍵去重，拒絕越界、越權與互斥條件',t=>{
  const {input:{requests,scope},calls}=setup(t);
  const [first,second]=requests;
  assert.equal(typeof batch.validateFixtureRequests,'function');
  const {keys,queries}=batch.validateFixtureRequests(requests,scope);
  assert.deepEqual(keys.map(key=>queries.get(key)),requests);
  assert.deepEqual([...queries.values()],[first,second]);
  assert.equal(batch.validateFixtureRequests(Array(128).fill(first),scope).keys.length,128);
  for(const items of [[],Array(129).fill(first)]){
    assert.throws(()=>batch.validateFixtureRequests(items,scope),/批次大小/);
  }
  for(const change of [{resourceId:'other'},{extra:true}]){
    assert.throws(()=>batch.validateFixtureRequests([{...first,...change}],scope),/需求欄位/);
  }
  for(const change of [{owner:'other'},{requiredState:'closed'}]){
    assert.throws(()=>batch.validateFixtureRequests([first,{...first,...change}],scope),/條件互斥/);
  }
  assert.deepEqual(calls,[]);
});

test('唯讀查詢只回報核實的缺口及證據，不含完整回應或重複項目',async t=>{
  const {input,calls,start}=setup(t);
  input.requests.push(input.requests[1]);
  const read=input.readMany;
  input.readMany=keys=>read(keys).map(row=>({...row,detail:'private'}));
  input.createOne=undefined;
  await assert.rejects(start(),error=>{
    assert.deepEqual(error.missing,[{item:input.requests[1],missing:true,evidence:'read-1'}]);
    return true;
  });
  assert.deepEqual(calls,['a,b']);
});

test('同鍵去重、批次查補、查回後依需求順序交付，下一批重新核實',async t=>{
  const {input,calls,start}=setup(t);
  const {result,profile}=await start(async run=>{
    const first=await run.fixtures(input);
    await run.fixtures(input);
    return first;
  });
  assert.deepEqual(result.map(row=>row.id),['1','2','1']);
  assert.equal(result[1].created,true);
  assert.equal(result[1].creationEvidence,'create-1');
  assert.deepEqual(calls,['a,b','create','a,b','a,b']);
  assert.equal(profile.counts.fixtureRequests,6);
  assert.equal(profile.counts.fixtureReused,5);
  assert.ok(Number.isFinite(profile.fixtureMs));
});

test('合法需求即使查詢失敗也計入分母，重用率只計已核實的交付',async t=>{
  for(const first of [false,true]){
    const {input,start}=setup(t);
    const {profile}=await start(async run=>{
      if(first) await run.fixtures({...input,requests:[input.requests[0]]});
      await assert.rejects(run.fixtures({...input,readMany:()=>[]}));
    });
    assert.equal(profile.counts.fixtureRequests,first?4:3);
    assert.equal(profile.counts.fixtureReused,first?1:0);
    assert.equal(profile.fixtureReuseRate,first?0.25:0);
  }
});

test('拒絕、漏回、重複、錯身分、狀態不符、缺證據及未授權都不得補建',async t=>{
  for(const fault of ['denied','partial','duplicate','owner','role','subject','tenant','target','state','evidence','readonly','agent','conflict','id']){
    const {input,calls,start,session}=setup(t);
    if(fault==='readonly') input.scope.writeAuthorized=false;
    if(fault==='agent') session.fixtureOwner=false;
    if(fault==='conflict') input.requests.push({...input.requests[0],requiredState:'closed'});
    const read=input.readMany;
    input.readMany=keys=>{
      const rows=read(keys);
      if(fault==='partial') return rows.slice(1);
      if(fault==='duplicate') return [rows[0],rows[0]];
      if(fault==='denied') rows[0].authorized=false;
      if(fault==='id') rows[0].id='already-present';
      if(['owner','role','subject','tenant','target','state','evidence'].includes(fault)) rows[1][fault]='';
      return rows;
    };
    await assert.rejects(start());
    assert.ok(!calls.includes('create'),fault);
  }
});

test('補建逾時先查回、停止後續寫入，不把不明來源列為本輪新增',async t=>{
  const {start,input,calls,ids}=setup(t);
  input.requests.push({...input.requests[0],alias:'c'});
  input.createOne=k=>{calls.push('create');ids.set(k.alias,'2');throw Error('private');};
  await assert.rejects(start(),e=>e.message.includes('查回') && !e.message.includes('private') &&
    e.checked?.[0].id==='2' && e.checked[0].created!==true);
  assert.deepEqual(calls,['a,b,c','create','b']);
});

test('身分指向其他環境、資料庫或 API 時連查詢也不可送出',async t=>{
  for(const key of ['environment','databaseTarget','url','api']){
    const {start,session,calls}=setup(t);
    session[key]='other';
    await assert.rejects(start());
    assert.deepEqual(calls,[]);
  }
});

test('補建後既有資料一起再確認，原 ID 被替換時不可交付，仍保留新增回執',async t=>{
  const {start,input,ids}=setup(t);
  const create=input.createOne;
  input.createOne=k=>{ids.set('a','9');return create(k);};
  await assert.rejects(start(),e=>e.attempted[0].id==='2');
});

test('補建 ID 與既有或先前新增資料撞號時立即停寫，查回不可重複認領',async t=>{
  for(const conflict of ['existing','new']){
    const {start,input,calls,ids}=setup(t);
    input.requests.push(...['c','d'].map(alias=>({...input.requests[0],alias})));
    const id=conflict==='existing'?'1':'2';
    input.createOne=k=>{
      calls.push('create');
      ids.set(k.alias,id);
      return {id,evidence:'write-'+k.alias};
    };
    await assert.rejects(start(),error=>{
      assert.equal(error.checked.at(-1).created,false);
      assert.equal(error.checked.at(-1).id,id);
      assert.equal(error.checked.filter(row=>row.created).length,conflict==='existing'?0:1);
      return true;
    });
    assert.deepEqual(calls,conflict==='existing'?['a,b,c,d','create','b']:['a,b,c,d','create','create','b,c']);
  }
});

test('同一輪不並行補建，查回結果不依賴呼叫端可變物件',async t=>{
  const {start,input,calls}=setup(t);
  await start(async run=>{
    const task=run.fixtures(input);
    input.requests[1].alias='replaced';
    await assert.rejects(run.fixtures(input),/使用中/);
    assert.deepEqual((await task).map(r=>r.id),['1','2','1']);
  });
  assert.equal(calls.filter(c=>c==='create').length,1);
});

test('查回 ID 不同及身分撤銷都中止，未查明不得以同輪再次補建',async t=>{
  for(const fault of ['id','revoked','unknown']){
    const {start,input,session,calls}=setup(t);
    const create=input.createOne;
    input.createOne=k=>{
      if(fault==='unknown'){calls.push('create');throw Error('lost');}
      const row=create(k);
      if(fault==='revoked') session.revoked=true;
      return {...row,id:'different'};
    };
    await start(async run=>{
      await assert.rejects(run.fixtures(input));
      if(fault==='unknown') await assert.rejects(run.fixtures(input));
    });
    assert.equal(calls.filter(c=>c==='create').length,1);
  }
});
