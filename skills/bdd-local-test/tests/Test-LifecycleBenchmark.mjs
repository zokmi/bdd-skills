import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runDaily } from '../scripts/lib/daily-run.mjs';
import { openResidentSession, residentLaunchOptions } from '../scripts/lib/resident-cli.mjs';
import { runPlaywrightCli } from '../scripts/lib/worktree-cli.mjs';
import { createUiPreparation, acknowledgeUiAgent, finishUiPreparation } from '../scripts/lib/ui-preparation.mjs';

const [cliPath, count='2', strategy, launch] = process.argv.slice(2);
assert.ok(launch === undefined || (strategy==='shared' && ['baseline','light','overlap'].includes(launch)));
const reuse = strategy==='shared' && launch!=='baseline' && launch!=='overlap';
assert.ok(strategy === undefined || strategy === 'shared');
const rounds = Number(count);
assert.ok(cliPath && Number.isInteger(rounds) && rounds > 0 && rounds <= 50);
const viewport = { width:1280, height:720 };
const states = ['paid','pending'];
const db = new DatabaseSync(':memory:');
db.exec("CREATE TABLE orders(id INTEGER PRIMARY KEY,state TEXT NOT NULL); INSERT INTO orders VALUES(1,'paid'),(2,'pending')");
const read = db.prepare('SELECT id, state FROM orders WHERE id=?');
const version = randomUUID();
const hits = [];
const server = http.createServer((request,response) => {
  const match = /^\/(api|order)\/([12])$/.exec(request.url);
  if (!match) return response.writeHead(404).end();
  const order = read.get(Number(match[2]));
  response.setHeader('X-Build',version);
  if (match[1] === 'api') {
    response.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(order));
    return;
  }
  hits.push(order.id);
  response.writeHead(200,{'Content-Type':'text/html'}).end(
    '<h1>Order '+order.id+'</h1><p role="status">'+order.state+'</p>');
});

/** 同一個服務和兩筆訂單，兩側使用相同版本的具名 CLI、Chrome 設定、放行與查回。 */
async function sample(root, configPath, mode) {
  const base = 'http://127.0.0.1:' + server.address().port;
  const dir = mkdtempSync(join(root,'run-'));
  const runId = randomUUID();
  const groups = states.map((text,index) => {
    const groupId = String(index + 1);
    const preparation = createUiPreparation(dir,{runId,groupId,attempt:1,session:'test-'+randomUUID(),version});
    // 隔離基準提供固定回執，代理交接延遲另測。
    finishUiPreparation(preparation,'ready');
    acknowledgeUiAgent(preparation,'ready');
    return { preparation, url:base+'/order/'+groupId, role:'anonymous', tenant:'public', isolationId:'bench',
      checks:[{id:'title',role:'heading',text:'Order '+groupId},{id:'state',role:'status',text}] };
  });
  let opened = 0, closed = 0, verified = 0, shutdown, finalStart;
  /** 僅在兩組都使用相同的空白啟動方式，包含關閉回執與完整工作端退出。 */
  async function openBlank(name) {
    const run = (...args) => runPlaywrightCli(name,args,{cwd:dir,cliPath});
    const client = await openResidentSession({name,run,close:()=>run('close')},
      {cliPath,cwd:dir,configPath,singleSocket:reuse});
    opened++;
    return { name:client.name, run:client.run, async close() {
      await client.close();
      assert.equal(client.metrics.closed,true);
      assert.equal(client.metrics.fallback,false);
      if (strategy === 'shared') {
        const {closeRequestMs,serviceResponseMs,stopAcknowledged,closeSocketReused,workerExitMs} = client.metrics;
        assert.equal(stopAcknowledged,true);
        assert.equal(closeSocketReused,reuse);
        shutdown = {closeRequestMs,serviceResponseMs,stopAcknowledged,closeSocketReused,workerExitMs};
      }
      closed++;
    }};
  }
  /** 每案前後核對實際版本、HTTP 狀態、格式、內容與獨立資料查回。 */
  async function verify(groupId) {
    if (verified===3) finalStart=performance.now();
    const id = Number(groupId);
    const response = await fetch(base+'/api/'+id,{redirect:'error'});
    assert.equal(response.status,200);
    assert.equal(response.headers.get('content-type'),'application/json');
    const expected = { id, state:states[id-1] };
    assert.deepEqual(await response.json(),expected);
    assert.deepEqual({...read.get(id)},expected);
    verified++;
    return {url:base+'/order/'+id,version:response.headers.get('x-build'),role:'anonymous',
      tenant:'public',isolationId:'bench',session:groups[id-1].preparation.session};
  }
  hits.length = 0;
  const shared = mode === 'shared' ? {name:'host-'+randomUUID(),viewport,
    parallelFinalCheck:strategy==='shared' && launch!=='baseline'} : undefined;
  const start = performance.now();
  const {result,profile} = await runDaily({dir,runId},run=>run.readGroups({groups,openBlank,verify,shared}));
  const ms = Math.round(performance.now()-start);
  assert.deepEqual(hits,[1,2]);
  assert.equal(verified,4);
  assert.equal(opened,shared?1:2);
  assert.equal(closed,opened);
  assert.equal(profile.counts.cliCalls,shared?5:6);
  assert.equal(result.length,groups.length);
  for (const [i,row] of result.entries()) {
    assert.equal(row.mode,shared?'context':'standalone');
    assert.equal(row.groupId,String(i+1));
    assert.deepEqual(row.observed,groups[i].checks.map(({id,text})=>({id,actual:text})));
  }
  console.log(JSON.stringify({mode,ms,opened,closed,verified,cliCalls:profile.counts.cliCalls,
    openMs:profile.browserStartMs,closeMs:profile.browserCloseMs,uiMs:profile.uiActionMs,
    finalMs:Math.round(performance.now()-finalStart),shutdown,status:'PASSED'}));
}

const root = mkdtempSync(join(tmpdir(),'bdd-life-'));
try {
  const configPath = join(root,'browser.json');
  const launchOptions=residentLaunchOptions(cliPath,{lightweightChrome:launch==='light'});
  if (launch==='light') assert.ok(launchOptions.args?.includes('--disable-background-mode'));
  writeFileSync(configPath,JSON.stringify({browser:{isolated:true,browserName:'chromium',
    launchOptions,
    contextOptions:{viewport,deviceScaleFactor:1,serviceWorkers:'block',acceptDownloads:false}}}),{flag:'wx'});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  for (let i=0;i<rounds;i++) {
    const modes = strategy ? [strategy] : i%2 ? ['standalone','shared'] : ['shared','standalone'];
    for (const mode of modes) await sample(root,configPath,mode);
  }
} finally {
  if (server.listening) await new Promise(resolve=>server.close(resolve));
  db.close();
  // Windows 暫時鎖定時只重試本次臨時目錄清理，不重送驗收或關閉命令。
  rmSync(root,{recursive:true,force:true,maxRetries:8,retryDelay:200});
}
