import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createBuildHost } from '../scripts/lib/build-host.mjs';
import { runDaily } from '../scripts/lib/daily-run.mjs';
import { scheduleEngineering } from '../scripts/lib/engineering-scheduler.mjs';
import { contractExample } from './contract-example.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(),'bdd-prep-'));
const ids = Array.from({length:8},(_,i)=>'G'+i);
/** 計算單項經過時間，保留百分之一毫秒。 */
const elapsed = start => Math.round((performance.now()-start)*100)/100;

/** 建立只監聽回圈的隔離服務。 */
async function listen(handle) {
  const server = http.createServer(handle);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  return {
    url:'http://127.0.0.1:'+server.address().port+'/',
    close:()=>new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve())),
  };
}

/** 同一批八個獨立讀者，保留冷啟動、暖重用與來源變更重建。 */
async function environment(batch) {
  const source = fs.mkdtempSync(path.join(root,'source-'));
  const cache = fs.mkdtempSync(path.join(root,'cache-'));
  for (const id of ids) fs.writeFileSync(path.join(source,id),id);
  let builds=0,starts=0,probes=0,closes=0;
  const host=createBuildHost({
    source,cache,inputs:['.'],dependencies:()=>process.version,
    build(dir) {
      builds++;
      const pages=ids.map(id=>fs.readFileSync(path.join(source,id),'utf8'));
      fs.writeFileSync(path.join(dir,'pages.json'),JSON.stringify(pages));
    },
    async start({dir,version}) {
      starts++;
      const data=fs.readFileSync(path.join(dir,'pages.json'),'utf8');
      const service=await listen((req,res)=>{
        res.setHeader('X-Build',version);
        if (req.url.startsWith('/probe/')) res.end(req.url.slice(7));
        else res.end(data);
      });
      return {url:service.url,async close(){await service.close();closes++;}};
    },
    async probe(service,challenge) {
      probes++;
      const response=await fetch(service.url+'probe/'+challenge,{redirect:'error'});
      return {challenge:await response.text(),version:response.headers.get('x-build')};
    },
  });
  const request={revision:'R',recipe:'pages',isolationId:'local'};
  const times={};
  try {
    for (const stage of ['cold','warm','changed']) {
      if (stage==='changed') fs.writeFileSync(path.join(source,ids[0]),'updated');
      const checks=ids.map((id,i)=>async artifact=>{
        const response=await fetch(artifact.url,{redirect:'error'});
        assert.equal(response.headers.get('x-build'),artifact.version);
        assert.equal((await response.json())[i],stage==='changed'&&i===0?'updated':id);
        return id;
      });
      const start=performance.now();
      const rows=[];
      if(batch) rows.push(...await host.runReady(request,checks));
      else for(const check of checks) rows.push(await host.run(request,check));
      times[stage]=elapsed(start);
      assert.deepEqual(rows,ids);
    }
  } finally { await host.close(); }
  assert.deepEqual([builds,starts,closes],[2,2,2]);
  return {...times,builds,starts,closes,probes};
}

/** 合成主檔只經本機 API 補建。兩側讀相同八個鍵並補兩筆，另以 SQLite 查回。 */
async function fixtures(batch) {
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE fixtures(alias TEXT PRIMARY KEY,id TEXT NOT NULL)');
  const insert=db.prepare('INSERT INTO fixtures(alias,id) VALUES(?,?)');
  const read=db.prepare('SELECT id FROM fixtures WHERE alias=?');
  for(const id of ids.slice(0,6)) insert.run(id,'item-'+id);
  let reads=0,writes=0;
  const service=await listen(async(req,res)=>{
    if(req.method!=='POST'||!['/create','/read'].includes(req.url)) return res.writeHead(404).end();
    let body='',keys;
    try {
      for await(const part of req) {
        body+=part;
        if(body.length>4096) return res.writeHead(413).end();
      }
      keys=JSON.parse(body);
    } catch { return res.writeHead(400).end(); }
    if(req.url==='/create'){
      if(!ids.includes(keys?.alias)||read.get(keys.alias)) return res.writeHead(409).end();
      writes++;
      insert.run(keys.alias,'item-'+keys.alias);
      res.end(JSON.stringify({id:'item-'+keys.alias,evidence:'create-'+writes}));
      return;
    }
    if(!Array.isArray(keys)||!keys.every(k=>ids.includes(k?.alias))) return res.writeHead(400).end();
    reads++;
    res.end(JSON.stringify(keys.map(k=>{
      const value=read.get(k.alias);
      return {...k,subject:'test',role:'owner',tenant:'test',target:'local',authorized:true,evidence:'read-'+reads,
        ...(value?{status:'found',visible:true,state:'ready',id:value.id}:{status:'missing'})};
    }).reverse()));
  });
  try {
    const dir=fs.mkdtempSync(path.join(root,'data-'));
    const scope={environment:'test',databaseTarget:'local',account:'demo',tenant:'test',role:'owner',
      dataScope:['venue'],url:service.url,api:service.url,writeAuthorized:true};
    /** 只使用本機測試服務，拒絕重新導向。 */
    const post=async(route,data)=>(await fetch(service.url+route,{method:'POST',body:JSON.stringify(data),redirect:'error'})).json();
    const options={project:'benchmark',scope,authenticate:()=>({...scope,subject:'test',authorized:true,fixtureOwner:true}),
      readMany:keys=>post('read',keys),createOne:item=>post('create',item)};
    const requests=ids.map(alias=>({alias,type:'venue',resourceId:'venue',owner:'org',requiredState:'ready'}));
    const start=performance.now();
    const {result,profile}=await runDaily({dir,runId:'R'},async run=>{
      if(batch) return run.fixtures({...options,requests});
      const rows=[];
      for(const item of requests) rows.push(...await run.fixtures({...options,requests:[item]}));
      return rows;
    });
    const ms=elapsed(start);
    assert.deepEqual(result.map(r=>r.id),ids.map(id=>read.get(id).id));
    assert.equal(result.filter(r=>r.created).length,2);
    assert.equal(profile.counts.fixtureReused,6);
    assert.equal(writes,2);
    assert.equal(reads,batch?2:10);
    assert.equal(result.filter(r=>r.created).every(r=>r.id.startsWith('item-')),true);
    return {ms,reads,writes};
  } finally { await service.close(); db.close(); }
}

/** 固定原件內容和一位執行端，每組必須具備自己的送出、接收及執行回執。 */
async function handoffs(batch) {
  const dir=fs.mkdtempSync(path.join(root,'handoff-'));
  /** 固定原件並以實際寫入內容產生回執。 */
  const write=(file,object)=>{
    const data=JSON.stringify(object);
    fs.writeFileSync(file,data);
    return createHash('sha256').update(data).digest('hex');
  };
  const runId='R',file=path.join(dir,'batch.json'),plan=path.join(dir,'plan.json');
  const approvedPlan={path:plan,sha256:write(plan,{runId,ids})};
  const groups=ids.map(groupId=>{
    const assignment={...contractExample('assignment'),runId,groupId,agent:'A',approvedPlan,scenarios:[],
      environment:{uiUrl:null,apiUrl:null,databaseTarget:null,writeAuthorized:false,confirmationBasis:'工程'},
      account:{role:null,credentialRef:null},browser:{tool:null,isolationId:null,chromiumArg:null},
      resources:[],dataScope:[],engineeringChecks:[{id:groupId,path:'x',action:'測試',expected:'通過',evidence:'報告'}]};
    const assignmentSha256=write(path.join(dir,groupId+'.json'),assignment);
    return {groupId,assignmentSha256,attempt:1,environmentRefs:['build'],fixtureRefs:[],engineeringChecks:[groupId]};
  });
  write(file,{version:1,runId,groups});
  const cli=fileURLToPath(new URL('../scripts/bdd.mjs',import.meta.url));
  const start=performance.now();
  const {result:tickets}=await runDaily({dir,runId},run=>batch ? run.handoffs(file) :
    JSON.parse(execFileSync(process.execPath,[cli,'run','handoff','--dir',dir,'--run-id',runId,'--batch',file],
      {windowsHide:true})).tickets);
  const dispatchMs=elapsed(start);
  const jobs=tickets.map(ticket=>({ticket,assignmentFile:path.join(dir,ticket.groupId+'.json')}));
  const rows=await scheduleEngineering(jobs,{open:()=>({prepare(){},close(){},execute(keys){
    return keys.map(id=>({id,passed:true}));
  }})});
  const ms=elapsed(start);
  assert.deepEqual(rows.map(row=>row.rows[0].id),ids);
  assert.ok(rows.every(row=>row.status==='passed'));
  for(const ticket of tickets) for(const name of ['sent.json','received.json']){
    assert.ok(fs.statSync(path.join(ticket.workerDir,name)).isFile());
  }
  return {ms,dispatchMs,groups:tickets.length};
}

try {
  const rounds=Number(process.argv[2]??4);
  assert.ok(Number.isInteger(rounds)&&rounds>0&&rounds<=50);
  for(let i=0;i<rounds;i++){
    for(const batch of i%2?[true,false]:[false,true]){
      console.log(JSON.stringify({pair:i+1,mode:batch?'batch':'serial',environment:await environment(batch),
        fixtures:await fixtures(batch),handoffs:await handoffs(batch)}));
    }
  }
} finally { fs.rmSync(root,{recursive:true,force:true,maxRetries:3}); }
