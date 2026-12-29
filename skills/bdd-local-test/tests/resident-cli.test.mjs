import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { residentSession, openResidentSession, residentLaunchOptions, guardedFallback, fallbackWorkers } from '../scripts/lib/resident-cli.mjs';
import { assertUiPage, captureEvidence } from '../scripts/lib/evidence-screenshot.mjs';
import { maskLocator } from './evidence-mask-fixture.mjs';
import { residentJobScope } from '../scripts/lib/resident-job.mjs';
import { compileWindowsTool } from '../scripts/lib/windows-compiler.mjs';

/** 用隔離的 CLI 替身檢查程序重用、工作目錄及命令失敗，不啟動瀏覽器。 */
function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-'));
  // Windows 可能稍晚才釋放檔案控制代碼。只重試測試目錄清理，最後仍失敗就回報。
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const cliPath = path.join(cwd, 'playwright-cli.js');
  fs.writeFileSync(cliPath, '// fixture');
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ name: '@playwright/cli', version: '0.1.25' }));
  const folder = path.join(cwd, 'node_modules/playwright-core/lib/tools/cli-client');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(cwd, 'node_modules/playwright-core/package.json'), JSON.stringify({ version: '1.66.0-alpha-2026-11-18' }));
  fs.writeFileSync(path.join(folder, 'program.js'), `
    exports.parseArgs = a => a;
    exports.program = async ({ args }) => {
      const session=args[0].slice(3);
      if(args[1]==='open') return console.log(JSON.stringify({session,pid:process.pid}));
      if(args[1]==='close') return console.log(JSON.stringify({session,status:session==='wrong'?'not-open':'closed'}));
      const value = args[2];
      if (value==='short-console') {
        const child=require('node:child_process').spawn(require('node:path').join(process.env.SystemRoot,'System32','cmd.exe'),
          ['/d','/c','exit','0'],{windowsHide:true,stdio:'ignore'});
        await new Promise((resolve,reject)=>child.once('error',reject).once('close',resolve));
        return console.log(JSON.stringify({result:child.pid}));
      }
      if (value==='hidden-console') {
        const child=require('node:child_process').spawn(require('node:path').join(process.env.SystemRoot,'System32','cmd.exe'),
          ['/d','/q'],{windowsHide:true,stdio:['pipe','ignore','ignore']});
        setTimeout(()=>child.stdin.end('exit\\r\\n'),500);
        await new Promise((resolve,reject)=>child.once('error',reject).once('close',resolve));
        return console.log(JSON.stringify({result:child.pid}));
      }
      if (value==='linger') {
        const child=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],
          {windowsHide:true,detached:true,stdio:'ignore'});
        child.unref();
        return console.log(JSON.stringify({result:child.pid}));
      }
      if (value === 'settle') return console.log(JSON.stringify({result:process.env.PLAYWRIGHT_MCP_TIMEOUT_SETTLE??'default'}));
      if (value === 'stale') return process.send({ok:true,id:0,value:{result:'old'}});
      if (value === 'exit') process.exit(2);
      if (value === 'wait') return new Promise(() => {});
      if (value === 'bad') return console.log('invalid');
      if (value === 'error') return console.log(JSON.stringify({isError:true,error:'private'}));
      console.log(JSON.stringify({result: [process.pid,process.cwd(),...args]}));
    };
  `);
  const events = [];
  const session = { name: 'faq', run() { events.push('fallback'); }, close() { events.push('close'); } };
  const configPath=path.join(cwd,'browser.json');
  fs.writeFileSync(configPath,JSON.stringify({browser:{isolated:true}}));
  return { cwd, cliPath, session, events, configPath };
}

test('監控預熱不接受錯誤設定，同宿主可合併首次編譯',async()=>{
  const {prewarmResidentJob}=await import('../scripts/lib/resident-cli.mjs');
  await assert.rejects(prewarmResidentJob({}),/預熱/);
  if (process.platform!=='win32') {
    await assert.rejects(prewarmResidentJob(),/預熱/);
    return;
  }
  const [cold,warm]=await Promise.all([prewarmResidentJob(),prewarmResidentJob()]);
  assert.ok(Object.isFrozen(cold) && cold.jobToolMs>=0 && cold.jobCompileMs>0);
  assert.equal(cold.jobCacheState,'off');
  assert.equal(warm.jobCacheState,'memory');
  assert.equal(warm.jobCompileMs,0);
  assert.equal(warm.exe,undefined);
});

test('關閉只連線一次，失聯不重送且恢復原方法',{skip:process.platform!=='win32'},async t=>{
  const f=fixture(t);
  const root=path.join(f.cwd,'node_modules/playwright-core/lib/tools');
  fs.mkdirSync(path.join(root,'utils'));
  fs.writeFileSync(path.join(root,'utils/socketConnection.js'),`
    exports.SocketConnection=class { async send(){this.sends++} };
  `);
  fs.writeFileSync(path.join(root,'cli-client/session.js'),`
    const {SocketConnection}=require('../utils/socketConnection');
    exports.Session=class {
      constructor(name){this.name=name;this.calls=0}
      async _connect(){
        this.calls++;
        if(this.name==='missing')return {};
        const socket=this.socket=new SocketConnection();
        socket.sends=0;socket.destroy=()=>{socket.destroyed=true};
        return {socket};
      }
      async canConnect(){const {socket}=await this._connect();socket?.destroy();return !!socket}
      async stop(){
        if(!await this.canConnect())return {wasOpen:false};
        await this._stopDaemon();return {wasOpen:true};
      }
      async _stopDaemon(){
        const {socket}=await this._connect();
        socket.onmessage=()=>{};
        await socket.send({method:'stop',id:7});
        if(this.name==='failed')throw Error('disconnected');
        if(this.name==='unconfirmed')return;
        socket.onmessage({id:7,result:'ok'});
      }
    };
  `);
  fs.writeFileSync(path.join(root,'cli-client/program.js'),`
    const {Session}=require('./session');
    const original=Session.prototype.stop;
    exports.parseArgs=a=>a;
    exports.program=async({args})=>{
      const session=args[0].slice(3);
      if(args[1]==='open')return console.log(JSON.stringify({session,pid:process.pid}));
      const s=new Session(session);
      try {
        const {wasOpen}=await s.stop();
        console.log(JSON.stringify({session,status:wasOpen?'closed':'not-open'}));
      } finally {
        require('fs').writeFileSync(session+'.json',JSON.stringify([s.calls,s.socket?.sends??0,
          !s.socket||s.socket.destroyed,!Object.hasOwn(s,'_connect')&&!Object.hasOwn(s,'canConnect')]));
      }
    };
  `);
  for (const windowsJob of [false,true]) for (const name of ['ok','missing','failed','unconfirmed']) {
    if(windowsJob && name==='unconfirmed') continue;
    const r=await openResidentSession({...f.session,name},{...f,windowsJob,singleSocket:!windowsJob});
    if (name==='ok') {
      await r.close();
      assert.ok(r.metrics.closeSocketReused && r.metrics.stopAcknowledged && r.metrics.closeConnectMs>=0);
    } else await assert.rejects(r.close());
    if(windowsJob) assert.ok(r.metrics.jobDrained);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.cwd,name+'.json'))),[1,name==='missing'?0:1,true,true]);
  }
});

test('工作端中斷後宿主備援關閉拒絕空值也不能算成功',async t=>{
  const f=fixture(t);
  fs.writeFileSync(path.join(f.cwd,'node_modules/playwright-core/lib/tools/cli-client/program.js'),`
    exports.parseArgs=a=>a;
    exports.program=async({args})=>{
      if(args[1]!=='open')throw Error('failure');
      console.log(JSON.stringify({session:args[0].slice(3),pid:process.pid}));
    };
  `);
  for(const reason of [null,undefined,false]){
    const r=await openResidentSession({...f.session,close:()=>Promise.reject(reason)},{...f,singleSocket:true});
    await assert.rejects(r.run('run-code','fail'));
    await assert.rejects(r.close(),e=>e instanceof Error && e.cause===reason);
    assert.equal(r.metrics.closed,false);
  }
});

test('退出寬限只適用專屬 Job，必須早於命令逾時',async t=>{
  const f=fixture(t);
  await assert.rejects(openResidentSession(f.session,{...f,singleSocket:1}),/連線重用/);
  await assert.rejects(openResidentSession(f.session,{...f,chromeExitGraceMs:1000}),/退出寬限/);
  for (const mode of [null,true,'verbose','diagnostic']) {
    await assert.rejects(openResidentSession(f.session,{...f,windowsJobMode:mode}),/監控模式/);
  }
  for (const ms of [-1,1,999,1000.5,60001,true]) {
    await assert.rejects(openResidentSession(f.session,{...f,windowsJob:true,serviceCloseTimeoutMs:ms}),/服務關閉逾時/);
  }
  for (const ms of [-1,1,999,1000.5,2000,30000,true]) {
    await assert.rejects(openResidentSession(f.session,{...f,windowsJob:true,timeoutMs:2000,chromeExitGraceMs:ms}),/退出寬限/);
  }
});

test('僅回收已送出 stop 且父程序相符的逾時瀏覽器，保留缺回覆狀態',{skip:process.platform!=='win32'},async t=>{
  const f=fixture(t);
  const root=path.join(f.cwd,'node_modules/playwright-core/lib/tools');
  const source=path.join(f.cwd,'fixture.cs');
  fs.writeFileSync(source,'class Fixture { static void Main(){ System.Threading.Thread.Sleep(2600); } }');
  const exe=await compileWindowsTool('chrome',source,[]);
  fs.mkdirSync(path.join(root,'utils'));
  fs.writeFileSync(path.join(root,'utils/socketConnection.js'),'exports.SocketConnection=class { async send(){} }');
  fs.writeFileSync(path.join(root,'cli-client/program.js'),`
    const {SocketConnection}=require('../utils/socketConnection');
    let child;
    exports.parseArgs=a=>a;
    exports.program=async({args})=>{
      const session=args[0].slice(3);
      if(args[1]==='open'){
        child=require('node:child_process').spawn(${JSON.stringify(exe)},[],{windowsHide:true,stdio:'ignore'});
        await require('node:events').once(child,'spawn');
        return console.log(JSON.stringify({session,pid:session==='foreign'?process.ppid:process.pid}));
      }
      const socket=new SocketConnection();
      socket.onmessage=()=>{};
      await socket.send({id:1,method:'stop'});
      if(child.exitCode===null) await require('node:events').once(child,'close');
      if(session==='hung')await new Promise(resolve=>setTimeout(resolve,12000));
      if(session!=='foreign')socket.onmessage({id:1,result:'ok'});
      console.log(JSON.stringify({session,status:'closed'}));
    };
  `);
  for (const closeBudgetMs of [999,1000.5,90000,NaN]) {
    await assert.rejects(openResidentSession(f.session,{...f,windowsJob:true,serviceCloseTimeoutMs:1000,closeBudgetMs}),/關閉預算/);
  }
  for (const name of ['hung','natural']) {
    const r=await openResidentSession({...f.session,name},{...f,windowsJob:true,serviceCloseTimeoutMs:1000,closeBudgetMs:1500});
    await Promise.all([r.close(),r.close()]);
    const m=r.metrics;
    assert.ok(m.closed && m.jobDrained && !m.chromeForced && m.chromeExitMs>0);
    assert.ok(m.closeTotalMs>=m.cliCloseMs && m.closeOverrunMs>=0 && m.stopReceiptMs>=0);
    if (name==='hung') assert.ok(m.closeProbes>=2 && m.closeTimeoutReason==='budget' && m.closeDecisionMs>=1500);
    assert.ok(m.openDispatchMs>=m.jobSetupMs && m.workerBootMs>=0 && m.openTransportMs>=0);
    assert.ok(Math.abs(m.workerOverlapMs+m.workerAfterDispatchMs-m.workerWaitMs)<0.01);
    if (name==='natural') assert.ok(m.closeReplyTailMs>=0);
    else assert.ok(m.closeQuietMs>=0 && m.closeDecisionMs-m.closeQuietMs>=1000);
    assert.equal(m.stopAcknowledged,name==='natural');
    assert.equal(m.fallback,name==='hung');
    assert.equal(Boolean(m.serviceTimedOut),name==='hung');
    assert.equal(m.hostCloseMs,undefined);
    if (name==='hung') assert.equal(m.serviceResponseMs,undefined);
  }
  for (const name of ['owned','foreign']) {
    const r=await openResidentSession({...f.session,name},{...f,windowsJob:true,chromeExitGraceMs:1000});
    await r.close();
    const m=r.metrics;
    assert.ok(m.closed && m.jobDrained && m.chromeGraceExpired && m.closeRequestMs>=0);
    assert.equal(m.chromeForced,name==='owned');
    assert.equal(m.stopAcknowledged,name==='owned');
    if (name==='owned') assert.ok(m.chromeExitMs>=950 && m.serviceResponseMs>=950);
    else {
      assert.equal(m.chromeExitMs,undefined);
      assert.equal(m.serviceResponseMs,undefined);
    }
  }
});

test('候補工作端僅能交付一次，來源不符時冷啟動並回收閒置候補',{skip:process.platform!=='win32'},async t=>{
  const f=fixture(t),other=fixture(t),workers=fallbackWorkers();
  const launch=(item,name)=>guardedFallback(name,()=>openResidentSession({...item.session,name},item),workers);
  try {
    const first=await launch(f,'seed');
    workers.prepare(first);
    await first.close();
    const foreign=await launch(other,'foreign');
    await foreign.close();
    assert.equal(foreign.metrics.workerPrewarmed,false);
    const next=await launch(f,'warm');
    await next.close();
    const m=next.metrics;
    assert.ok(m.workerPrewarmed && m.workerReadyMs>=m.workerWaitMs && m.workerLoadMs>=0);
    assert.ok(m.jobDrained && m.closed);
    assert.equal(m.windowsJobMode,'normal');
    assert.equal(m.terminalStarts,undefined);
    assert.equal(m.jobCpuMs,undefined);
    assert.equal(m.chromeStartupMs,undefined);
    const last=await launch(f,'cold');
    await last.close();
    assert.equal(last.metrics.workerPrewarmed,false);
    workers.prepare(last);
  } finally { await workers.close(); }
});

test('同輪只重用監控程序，每組重新綁定並隔離短命 CMD 紀錄',{skip:process.platform!=='win32'},async t=>{
  const f=fixture(t),scope=residentJobScope();
  const launch=name=>scope.launch(()=>openResidentSession({...f.session,name},{...f,windowsJob:true,
    windowsJobMode:name==='next'?'normal':'diagnostic'}));
  let pid;
  try {
    const first=await launch('first');
    const ids=[];
    try {
      await assert.rejects(launch('busy'),/無法借用/);
      for (let i=0;i<12;i++) ids.push((await first.run('run-code','short-console')).result);
    } finally { await first.close(); }
    const metrics=first.metrics;
    pid=metrics.jobMonitorPid;
    assert.equal(metrics.jobMonitorReused,false);
    assert.ok(metrics.jobDrained && Object.isFrozen(metrics.cmdStarts));
    for (const event of metrics.cmdStarts) {
      assert.ok(ids.includes(event.pid) && Object.isFrozen(event));
      assert.equal(event.parentPid,metrics.clientPid);
      assert.equal(event.source,'node');
    }
    assert.ok(metrics.cmdStarts.length+metrics.jobUnidentified>=ids.length);
    t.diagnostic('短命 CMD 辨識 '+metrics.cmdStarts.length+'/'+ids.length+'，未辨識程序 '+metrics.jobUnidentified);
    const next=await launch('next');
    await next.close();
    assert.ok(next.metrics.jobDrained && next.metrics.jobMonitorReused);
    assert.equal(next.metrics.jobMonitorPid,pid);
    assert.ok(Object.isFrozen(next.metrics.cmdStarts));
    assert.equal(next.metrics.windowsJobMode,'normal');
    assert.ok(metrics.jobCpuMs>=0 && metrics.jobPeakMiB>0);
  } finally { await scope.close(); }
  assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
  await assert.rejects(launch('late'),/無法借用/);
});

test('回退獨立納管、辨識隱藏 CMD 的直接來源，且不影響並行工作階段',{skip:process.platform!=='win32'},async t=>{
  const f=fixture(t),other=fixture(t);
  await assert.rejects(guardedFallback('other',()=>openResidentSession(f.session,f)),/名稱不符/);
  const [runner,plain]=await Promise.all([
    guardedFallback(f.session.name,async()=>openResidentSession(f.session,{...f,windowsJobMode:'normal'})),
    openResidentSession(other.session,other),
  ]);
  let reply;
  try { reply=await runner.run('run-code','hidden-console'); }
  finally { await Promise.all([runner.close(),plain.close()]); }
  assert.equal(plain.metrics.jobDrained,undefined);
  const {jobDrained,cmdStarts,clientPid,cmdDropped}=runner.metrics;
  assert.ok(jobDrained);
  assert.equal(cmdDropped,0);
  assert.equal(cmdStarts.length,1);
  const {startedUtc}=cmdStarts[0];
  assert.ok(Number.isFinite(Date.parse(startedUtc)));
  assert.deepEqual(cmdStarts[0],{pid:reply.result,parentPid:clientPid,source:'node',startedUtc});
});

test('未啟用 Job 或缺少目錄時拒絕編譯快取',async t=>{
  const f=fixture(t);
  for (const options of [{windowsJobCache:{directory:f.cwd}},{windowsJob:true,windowsJobCache:{}}]) {
    await assert.rejects(openResidentSession(f.session,{...f,...options}),/編譯快取/);
  }
  assert.deepEqual(f.events,[]);
});

test('監控工具快取核對來源、內容、並行發布、失效及不可用目錄', {skip:process.platform!=='win32'},async t=>{
  // CI 的 TEMP 可能採用 8.3 短路徑。只展開本測試剛建立的目錄，保留工具對連結的拒絕。
  const cwd=fs.realpathSync.native(fixture(t).cwd);
  let sequence=0;
  /** 使用獨立模組實例模擬不同宿主的首度準備。 */
  async function fresh(receipt,directory=cwd) {
    const {prepareResidentTool}=await import('../scripts/lib/resident-job-cache.mjs?host='+sequence++);
    const metrics={};
    const exe=await prepareResidentTool({directory,receipt},metrics);
    return {exe,metrics,prepareResidentTool};
  }
  const [cold,other]=await Promise.all([fresh(),fresh()]);
  for (const host of [cold,other]) {
    assert.equal(host.metrics.jobCacheState,'miss');
    assert.ok(host.metrics.jobCompileMs>0);
  }
  const receipt=cold.metrics.jobCacheReceipt;
  const warm=await fresh(receipt);
  assert.equal(warm.metrics.jobCacheState,'hit');
  assert.equal(warm.metrics.jobCompileMs,0);
  assert.notEqual(cold.exe,warm.exe);
  assert.deepEqual(fs.readFileSync(warm.exe),fs.readFileSync(cold.exe));
  const memory={};
  assert.equal(await warm.prepareResidentTool({directory:cwd,receipt},memory),warm.exe);
  assert.equal(memory.jobCacheState,'memory');
  assert.equal((await fresh({...receipt,key:'0'.repeat(64)})).metrics.jobCacheState,'miss');
  assert.equal((await fresh({...receipt,digest:'../invalid'})).metrics.jobCacheState,'miss');
  const file=path.join(cwd,receipt.digest+'.bin');
  fs.writeFileSync(file,'invalid');
  const rebuilt=await fresh(receipt);
  assert.ok(rebuilt.metrics.jobCompileMs>0);
  assert.equal(fs.readFileSync(file,'utf8'),'invalid');
  fs.unlinkSync(file);
  assert.ok((await fresh(receipt)).metrics.jobCompileMs>0);
  assert.equal((await fresh(receipt,path.join(cwd,'absent'))).metrics.jobCacheState,'bypass');
});

test('Job 不可綁定既有工作階段、其他平台或非布林選項', async t=>{
  const f=fixture(t);
  assert.throws(()=>residentSession(f.session,{...f,windowsJob:true}),/程序群組/);
  await assert.rejects(openResidentSession(f.session,{...f,windowsJob:1}),/程序群組/);
  if (process.platform!=='win32') await assert.rejects(openResidentSession(f.session,{...f,windowsJob:true}),/程序群組/);
  assert.deepEqual(f.events,[]);
});

test('Windows Job 只回收專屬群組的滯留程序，另一組仍可執行', {skip:process.platform!=='win32'},async t=>{
  const a=fixture(t),b=fixture(t);
  const first=await openResidentSession(a.session,{...a,windowsJob:true,contextPipeline:true});
  try {
    const second=await openResidentSession({...b.session,name:'other'},{...b,windowsJob:true});
    try {
      const {result:pid}=await first.run('run-code','linger');
      assert.ok(Number.isSafeInteger(pid) && pid>0);
      process.kill(pid,0);
      await Promise.all([first.close(),first.close()]);
      assert.equal(first.metrics.jobRemaining,1);
      assert.ok(first.metrics.jobDrained && first.metrics.jobDrainMs>=1500);
      assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
      assert.equal((await second.run('run-code','alive')).result[0],second.metrics.clientPid);
    } finally { await second.close(); }
    assert.equal(second.metrics.jobRemaining,0);
    assert.ok(second.metrics.jobDrained && second.metrics.jobSetupMs>0);
  } finally { await first.close(); }
});

test('宿主退出時重試暫時鎖定的工具目錄，其他錯誤立即回報',async t=>{
  const {cwd}=fixture(t);
  const url=new URL('../scripts/lib/windows-compiler.mjs',import.meta.url).href;
  const script=`
    import fs from 'node:fs';
    import { temporaryWindowsTool } from ${JSON.stringify(url)};
    const remove=fs.rmSync;
    let calls=0;
    fs.rmSync=(dir, options)=>{
      if (++calls<=2) throw Object.assign(Error('cleanup-'+calls),{code:process.argv[1]});
      return remove(dir,options);
    };
    temporaryWindowsTool('exit-test');
  `;
  const run=code=>promisify(execFile)(process.execPath,['--input-type=module','-e',script,code],
    {cwd,windowsHide:true,timeout:30000,env:{...process.env,TMP:cwd,TEMP:cwd,TMPDIR:cwd}});
  await run('EBUSY');
  assert.deepEqual(fs.readdirSync(cwd).filter(name=>name.startsWith('bdd-exit-test-')),[]);
  await assert.rejects(run('EINVAL'),error=>error.stderr.includes('cleanup-1'));
});

test('Windows 宿主直接退出先回收監控與子程序，再移除暫存執行檔', {skip:process.platform!=='win32'},async t=>{
  const {cwd,cliPath,configPath}=fixture(t);
  const moduleUrl=new URL('../scripts/lib/resident-cli.mjs',import.meta.url).href;
  const script=`
    import { openResidentSession } from ${JSON.stringify(moduleUrl)};
    const runner=await openResidentSession({name:'unexpected',run(){},close(){}},
      ${JSON.stringify({cwd,cliPath,configPath,windowsJob:true})});
    const {result}=await runner.run('run-code','linger');
    process.stdout.write(String(result),()=>process.exit(0));
  `;
  const {stdout,stderr}=await promisify(execFile)(process.execPath,['--input-type=module','-e',script],
    {cwd,windowsHide:true,timeout:30000,env:{...process.env,TMP:cwd,TEMP:cwd}});
  assert.equal(stderr,'');
  assert.deepEqual(fs.readdirSync(cwd).filter(name=>name.startsWith('bdd-resident-job-')),[]);
  const pid=Number(stdout);
  assert.ok(Number.isSafeInteger(pid) && pid>0);
  for(let i=0;i<100;i++){
    try { process.kill(pid,0); }
    catch (error) { assert.equal(error.code,'ESRCH'); return; }
    await new Promise(resolve=>setTimeout(resolve,50));
  }
  assert.fail('宿主退出後子程序未回收');
});

test('Windows Job 在工作端異常時仍驗證排空並保留原本備援', {skip:process.platform!=='win32'},async t=>{
  const f=fixture(t);
  const runner=await openResidentSession(f.session,{...f,windowsJob:true,contextPipeline:true});
  try { await assert.rejects(runner.run('run-code','exit')); }
  finally { await runner.close(); }
  assert.deepEqual(f.events,['close']);
  assert.ok(runner.metrics.fallback && runner.metrics.jobDrained);
});

test('輕量 Chrome 僅供明確選用的 Windows x64 功能測試，排除衝突與未知 CLI', t=>{
  const {cliPath}=fixture(t);
  const opt={lightweightChrome:true};
  const chrome={channel:'chrome',headless:true};
  assert.throws(()=>residentLaunchOptions(cliPath,{compactChrome:true}),/選項/);
  assert.throws(()=>residentLaunchOptions(cliPath,{...opt,compactChrome:1}),/選項/);
  assert.deepEqual(residentLaunchOptions(undefined,{...opt,compactChrome:true}),chrome);
  assert.throws(()=>residentLaunchOptions(cliPath,{lightweightChrome:1}),/選項/);
  assert.throws(()=>residentLaunchOptions(cliPath,{...opt,allowHeadlessShell:true}),/選項/);
  assert.deepEqual(residentLaunchOptions(undefined,opt),chrome);
  assert.deepEqual(residentLaunchOptions(cliPath),chrome);
  if (process.platform!=='win32' || process.arch!=='x64') {
    assert.deepEqual(residentLaunchOptions(cliPath,opt),chrome);
    return;
  }
  assert.deepEqual(residentLaunchOptions(cliPath,opt),{...chrome,
    args:['--disable-background-mode','--disable-gpu','--disable-gpu-shader-disk-cache']});
  const compact=residentLaunchOptions(cliPath,{...opt,compactChrome:true});
  assert.deepEqual(compact.args.slice(-3),['--disable-component-extensions-with-background-pages',
    '--disable-software-rasterizer','--renderer-process-limit=2']);
  assert.ok(!compact.args.includes('--no-sandbox'));
  assert.throws(()=>residentLaunchOptions(cliPath,{...opt,memorySaver:true}),/選項/);
  assert.throws(()=>residentLaunchOptions(cliPath,{...opt,compactChrome:true,memorySaver:1}),/選項/);
  const lean=residentLaunchOptions(cliPath,{...opt,compactChrome:true,memorySaver:true});
  assert.deepEqual(lean.args,[...compact.args,'--js-flags=--optimize-for-size']);
  const prior=process.env.PLAYWRIGHT_MCP_BROWSER;
  try {
    process.env.PLAYWRIGHT_MCP_BROWSER='firefox';
    assert.throws(()=>residentLaunchOptions(cliPath,opt),/衝突/);
  } finally {
    if (prior===undefined) delete process.env.PLAYWRIGHT_MCP_BROWSER;
    else process.env.PLAYWRIGHT_MCP_BROWSER=prior;
  }
});

test('僅明確選用且同版 Shell 可用時改走隔離 Chromium，否則保留 Chrome', t=>{
  const {cliPath,cwd}=fixture(t);
  const chrome={channel:'chrome',headless:true};
  const opt={allowHeadlessShell:true};
  assert.throws(()=>residentLaunchOptions(cliPath,{allowHeadlessShell:1}));
  assert.deepEqual(residentLaunchOptions(undefined,opt),chrome);
  assert.deepEqual(residentLaunchOptions(cliPath,opt),chrome);
  const priorCache=process.env.PLAYWRIGHT_BROWSERS_PATH;
  t.after(()=>{
    if(priorCache===undefined)delete process.env.PLAYWRIGHT_BROWSERS_PATH;
    else process.env.PLAYWRIGHT_BROWSERS_PATH=priorCache;
  });
  process.env.PLAYWRIGHT_BROWSERS_PATH=cwd;
  const dir=path.join(cwd,'chromium_headless_shell-1255');
  const exe=path.join(dir,'chrome-headless-shell-win64','chrome-headless-shell.exe');
  fs.mkdirSync(path.dirname(exe),{recursive:true});
  const manifest=path.join(cwd,'node_modules/playwright-core/browsers.json');
  fs.writeFileSync(manifest,JSON.stringify({browsers:[{name:'chromium-headless-shell',revision:'1255'}]}));
  fs.writeFileSync(exe,'fixture');
  assert.deepEqual(residentLaunchOptions(cliPath,opt),chrome);
  fs.writeFileSync(path.join(dir,'INSTALLATION_COMPLETE'),'');
  fs.writeFileSync(exe,'');
  assert.deepEqual(residentLaunchOptions(cliPath,opt),chrome);
  fs.writeFileSync(exe,'fixture');
  assert.deepEqual(residentLaunchOptions(cliPath),chrome);
  assert.deepEqual(residentLaunchOptions(cliPath,opt),chrome);
  const pe=Buffer.alloc(64+94);
  pe.write('MZ');
  pe.writeUInt32LE(64,60);
  pe.write('PE',64);
  pe.writeUInt16LE(0x8664,68);
  pe.writeUInt16LE(70,84);
  pe.writeUInt16LE(0x20b,88);
  pe.writeUInt16LE(3,156);
  fs.writeFileSync(exe,pe);
  assert.deepEqual(residentLaunchOptions(cliPath,opt),chrome);
  pe.writeUInt16LE(2,156);
  fs.writeFileSync(exe,pe.subarray(0,157));
  assert.deepEqual(residentLaunchOptions(cliPath,opt),chrome);
  fs.writeFileSync(exe,pe);
  assert.deepEqual(residentLaunchOptions(cliPath,opt),
    process.platform==='win32' && process.arch==='x64'?{headless:true,chromiumSandbox:true,executablePath:exe}:chrome);
  if(process.platform==='win32' && process.arch==='x64'){
    const prior=process.env.PLAYWRIGHT_MCP_EXECUTABLE_PATH;
    try {
      process.env.PLAYWRIGHT_MCP_EXECUTABLE_PATH='override';
      assert.throws(()=>residentLaunchOptions(cliPath,opt),/衝突/);
      assert.deepEqual(residentLaunchOptions(cliPath),chrome);
    } finally {
      if(prior===undefined)delete process.env.PLAYWRIGHT_MCP_EXECUTABLE_PATH;
      else process.env.PLAYWRIGHT_MCP_EXECUTABLE_PATH=prior;
    }
  }
});

/** 測試只在自己的暫存目錄載入全域設定，並於結束後還原環境。 */
function pipelineFixture(t){
  const f=fixture(t);
  for(const key of ['PWTEST_CLI_GLOBAL_CONFIG','PLAYWRIGHT_MCP_TIMEOUT_SETTLE']){
    const prior=process.env[key];
    t.after(()=>{
      if(prior===undefined)delete process.env[key];
      else process.env[key]=prior;
    });
  }
  process.env.PWTEST_CLI_GLOBAL_CONFIG=f.cwd;
  delete process.env.PLAYWRIGHT_MCP_TIMEOUT_SETTLE;
  return f;
}

test('管線尊重環境及全域等待，無法驗證設定也不啟動',async t=>{
  const f=pipelineFixture(t);
  const open=()=>openResidentSession(f.session,{...f,contextPipeline:true}).then(s=>s.close());
  process.env.PLAYWRIGHT_MCP_TIMEOUT_SETTLE='0';
  await assert.rejects(open(),/等待/);
  delete process.env.PLAYWRIGHT_MCP_TIMEOUT_SETTLE;
  const dir=path.join(f.cwd,'.playwright');
  fs.mkdirSync(dir);
  for(const source of ['{"timeouts":{"settle":200}}','{']){
    fs.writeFileSync(path.join(dir,'cli.config.json'),source);
    await assert.rejects(open(),/全域等待/);
  }
  assert.deepEqual(f.events,[]);
});

test('動態管線保留每段的逾時額度，錯誤額度不得派送或改變一般命令', async t => {
  const f = pipelineFixture(t);
  const s = await openResidentSession(f.session, { ...f, contextPipeline: true });
  const timers = [];
  try {
    const schedule = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
      timers.push(ms);
      return schedule(fn, ms, ...args);
    });
    for (const units of [0, 1.5, 9, Infinity, '4']) await assert.rejects(s.runCode('bad', units), /操作數/);
    await assert.rejects(s.run('run-code', 'bad', 2));
    const pids = [];
    for (const units of [1, 4, 8]) pids.push((await s.runCode('ok', units)).result[0]);
    assert.deepEqual(pids, Array(3).fill(s.metrics.clientPid));
    assert.equal(s.metrics.runCodeCount, 3);
  } finally { await s.close(); }
  assert.deepEqual(timers.filter(ms => ms >= 90000), [90000, 360000, 720000, 90000]);
  assert.deepEqual(f.events, []);
});

test('管線只設定專用子程序並逐次核對回執，計時不含命令內容',async t=>{
  const f=pipelineFixture(t);
  const prior=process.env.PLAYWRIGHT_MCP_TIMEOUT_SETTLE;
  const s=await openResidentSession(f.session,{...f,contextPipeline:true});
  try {
    assert.equal((await s.run('run-code','settle')).result,'0');
    assert.equal(process.env.PLAYWRIGHT_MCP_TIMEOUT_SETTLE,prior);
    await s.run('run-code','private');
    const m=s.metrics;
    assert.equal(m.runCodeCount,2);
    assert.ok(m.ipcMs>=0 && m.parseMs>=0 && m.cliMs>=0 && m.roundTripMs>=m.cliMs);
    assert.ok(!JSON.stringify(m).includes('private'));
  } finally { await s.close(); }
  assert.deepEqual(f.events,[]);
});

test('管線拒絕舊回執且只備援清理一次，既有 session 與自訂等待不得套用',async t=>{
  const f=pipelineFixture(t);
  const opt={...f,contextPipeline:true};
  assert.throws(()=>residentSession(f.session,opt));
  await assert.rejects(openResidentSession(f.session,{...f,contextPipeline:1}).then(s=>s.close()));
  const s=await openResidentSession(f.session,opt);
  t.after(()=>s.close());
  await assert.rejects(s.run('run-code','stale'));
  await assert.rejects(s.run('run-code','a'));
  await Promise.all([s.close(),s.close()]);
  assert.deepEqual(f.events,['close']);
  fs.writeFileSync(f.configPath,JSON.stringify({browser:{isolated:true},timeouts:{settle:100}}));
  await assert.rejects(openResidentSession(f.session,opt).then(s=>s.close()),/等待/);
});

test('管線回執無效、CLI 回報錯誤及工作端中斷都不累計、不得重播',async t=>{
  const f=pipelineFixture(t);
  for(const fault of ['bad','error','exit']){
    f.events.length=0;
    const s=await openResidentSession(f.session,{...f,contextPipeline:true});
    try {
      await assert.rejects(s.run('run-code',fault),e=>!e.message.includes('private'));
      await assert.rejects(s.run('run-code','after'));
      assert.equal(s.metrics.runCodeCount,0);
    } finally { await s.close(); }
    assert.deepEqual(f.events,['close']);
  }
});

test('同一客戶端開啟、執行及關閉，兩組程序互異且清理可重入', async t => {
  const f=fixture(t);
  const clients=[];
  t.after(()=>Promise.all(clients.map(s=>s.close())));
  for (const name of ['one','two']) {
    const s=await openResidentSession({...f.session,name},f);
    clients.push(s);
    const {result}=await s.run('run-code','a');
    assert.equal(result[0],s.metrics.clientPid);
    assert.equal(result[0],s.metrics.serverPid);
    assert.ok(s.metrics.openCommandMs>=0 && s.metrics.workerOverheadMs>=0);
    assert.ok(s.metrics.openMs>=s.metrics.openCommandMs);
    assert.equal(result[2],'-s='+name);
  }
  assert.notEqual(clients[0].metrics.clientPid,clients[1].metrics.clientPid);
  for (const s of clients) {
    await Promise.all([s.close(),s.close()]);
    assert.ok(s.metrics.cliCloseMs>=0 && s.metrics.workerExitMs>=0 && s.metrics.closed);
    await assert.rejects(s.run('run-code','after'));
  }
  assert.deepEqual(f.events,[]);
});

test('關閉回執異常回報失敗，工作程序中斷由原宿主清理', async t=>{
  for(const name of ['wrong','exit']){
    const f=fixture(t);
    const s=await openResidentSession({...f.session,name},f);
    if(name==='exit') {
      await assert.rejects(s.run('run-code','exit'));
      await s.close();
    } else await assert.rejects(s.close());
    assert.deepEqual(f.events,['close']);
    assert.ok(s.metrics.fallback);
  }
});

test('未核准版本或設定沿用登入資料時不得啟動', async t=>{
  const f=fixture(t);
  await assert.rejects(openResidentSession(f.session,{...f,cliPath:undefined}),/版本/);
  for (const browser of [{},{isolated:true,userDataDir:'x'},{isolated:true,contextOptions:{storageState:'x'}},
    {isolated:true,remoteEndpoint:'x'},{isolated:true,cdpEndpoint:'x'},{isolated:true,initPage:['x']},{isolated:true,initScript:['x']}]) {
    fs.writeFileSync(f.configPath,JSON.stringify({browser}));
    await assert.rejects(openResidentSession(f.session,f),/隔離/);
  }
  assert.deepEqual(f.events,[]);
});

test('同一具名 CLI 連續呼叫只啟動一次，拒絕並行及關閉後操作', async t => {
  const f = fixture(t);
  const s = residentSession(f.session, f);
  t.after(() => s.close());
  const first = s.run('run-code', 'a');
  await assert.rejects(s.run('run-code', 'b'));
  const { result } = await first;
  assert.deepEqual(result.slice(1), [f.cwd, '-s=faq', 'run-code', 'a', '--json']);
  assert.equal((await s.run('run-code', 'b')).result[0], result[0]);
  await assert.rejects(s.run('open', 'x'));
  await Promise.all([s.close(), s.close()]);
  await assert.rejects(s.run('run-code', 'c'));
  assert.deepEqual(f.events, ['close']);
});

test('宿主關閉失敗後可重試清理，不可重開命令', async t => {
  const f = fixture(t);
  let count = 0;
  f.session.close = () => { if (++count === 1) throw Error('cleanup'); };
  const s = residentSession(f.session, f);
  await assert.rejects(s.close(), /cleanup/);
  await assert.rejects(s.run('run-code', 'x'));
  await Promise.all([s.close(), s.close()]);
  assert.equal(count, 2);
});

test('版本未驗證沿用原命令，名稱與逾時設定錯誤不得啟動', t => {
  const f = fixture(t);
  assert.throws(() => residentSession({ ...f.session, name: 'x y' }, f));
  assert.throws(() => residentSession(f.session, { ...f, timeoutMs: 0 }));
  assert.equal(residentSession(f.session, { cwd: f.cwd }), f.session);
  fs.writeFileSync(path.join(f.cwd, 'node_modules/playwright-core/package.json'), '{}');
  assert.equal(residentSession(f.session, f), f.session);
  fs.writeFileSync(path.join(f.cwd, 'package.json'), '{}');
  assert.equal(residentSession(f.session, f), f.session);
});

test('命令等待中關閉也能停止程序且只回收一次', async t => {
  const f = fixture(t);
  const s = residentSession(f.session, f);
  const waiting = assert.rejects(s.run('run-code', 'wait'));
  await Promise.all([waiting, s.close(), s.close()]);
  assert.deepEqual(f.events, ['close']);
});

for (const mode of ['exit', 'bad', 'error', 'wait']) {
  test('常駐執行失敗停止，不重送或回傳原文 ' + mode, async t => {
    const f = fixture(t);
    const s = residentSession(f.session, { ...f, timeoutMs: mode === 'wait' ? 150 : 15000 });
    t.after(() => s.close());
    await assert.rejects(s.run('run-code', mode), e => !e.message.includes('private'));
    await assert.rejects(s.run('run-code', 'a'));
    await s.close();
    assert.deepEqual(f.events, ['close']);
  });
}

test('頁面核對並行啟動三個唯讀定位，等待期間開啟分頁必須拒絕', async () => {
  const guard = {url:'http://localhost/', visible:'h1', absent:'.member', initialAbsent:'.dirty'};
  const calls = [];
  const pages = [{}];
  let finish;
  const visible = new Promise(resolve => { finish = resolve; });
  const task = assertUiPage({
    url: () => guard.url,
    context: () => ({pages: () => pages}),
    locator(selector) {
      calls.push(selector);
      return {isVisible: () => visible, count: () => 0};
    },
  }, guard);
  assert.deepEqual(calls, ['css=h1','css=.member','css=.dirty']);
  pages.push({});
  finish(true);
  await assert.rejects(task, /目標已改變/);
});

test('快速啟動只允許專屬管線，拒絕共用工作目錄與上層目錄', async t => {
  const f=fixture(t);
  for (const opts of [{fastBlank:true},{fastBlank:1},{cliCompileCache:f.cwd}]) {
    await assert.rejects(openResidentSession(f.session,{...f,...opts}),/快速啟動/);
  }
  for (const cliCompileCache of [f.cwd,path.dirname(f.cwd),'relative']) {
    await assert.rejects(openResidentSession(f.session,{...f,contextPipeline:true,windowsJob:true,cliCompileCache}),/快取目錄/);
  }
});

test('靜態截圖只在完整穩定的範圍裁切，漂移不發布也不重拍', async t => {
  for (const mode of ['ok','edge','animation','drift','detached','missing','remote','skip','allow','invalid','empty','postMask','group','complex']) {
    const { cwd } = fixture(t);
    const filename = '.bdd/run/evidence/static.png';
    fs.mkdirSync(path.dirname(path.join(cwd,filename)), {recursive:true});
    const selectors=mode==='group'?['.mask','form input','.group:first-child .item:nth-child(3) span']:
      mode==='complex'?['.mask','input[type="email"]']:['.mask'];
    fs.writeFileSync(path.join(cwd,'.bdd/config.json'), JSON.stringify({mask:{selectors}}));
    let shots=0, disposed=false, clip;
    const url='http://localhost/faq';
    const element={
      isConnected:true,
      getAnimations:()=>mode==='animation'?[{playState:'running'}]:[],
      getBoundingClientRect:()=>({x:mode==='edge'?-1:1.25,y:2,width:mode==='drift' && shots?8:7,height:10}),
    };
    const window={}; window.top=window;
    const document={fonts:{status:'loaded'},querySelectorAll:selector=>{
      assert.equal(selector,'.area');
      return [mode==='detached' && shots?{}:element];
    }};
    const handle={
      evaluate:(fn,selector)=>vm.runInNewContext('('+fn.toString()+')',{
        window,document,getComputedStyle:()=>({visibility:'visible'}),
      })(element,selector),
      dispose:()=>{disposed=true;},
    };
    function save(opts) {
      shots++;
      assert.deepEqual(Array.from(opts.mask,loc=>loc.selector),mode==='complex'?selectors:[selectors.join(', ')]);
      assert.equal(opts.maskColor,'#000000');
      clip=opts.clip;
      fs.writeFileSync(opts.path,Buffer.from('89504e470d0a1a0a00000000','hex'));
    }
    const locator={
      first(){return this;}, filter(){return this;}, count:()=>0, isVisible:()=>true,
      scrollIntoViewIfNeeded(){}, elementHandle:()=>handle, screenshot:save,
    };
    const page={url:()=>url,context:()=>({pages:()=>[1]}),
      locator:selector=>selectors.includes(selector.slice(4)) || selector.startsWith('css=.mask, ')
        ? { ...maskLocator({ visible: () => !(mode === 'postMask' && shots) }), selector: selector.slice(4) } : locator,
      viewportSize:()=>({width:100,height:100}),screenshot:save};
    const session={async run(cmd,source) {
      return {result:JSON.stringify(await vm.runInNewContext('('+source+')')(page))};
    }};
    const guard={url:mode==='remote'?'https://example.org/':url,visible:'h1',absent:'.member',timed:true,verifyHost(){}};
    const staticClipTargets={skip:['.unknown'],allow:['.area'],invalid:[''],empty:[]}[mode];
    const task=captureEvidence(session,cwd,{filename,target:mode==='missing'?undefined:'.area',staticClip:true,staticClipTargets},guard);
    if (['drift','detached','missing','remote','invalid','postMask'].includes(mode)) {
      await assert.rejects(task,/靜態|mask/);
      assert.equal(fs.existsSync(path.join(cwd,filename)),false);
    } else {
      const {timing}=await task;
      const clipped=['ok','allow','group','complex'].includes(mode);
      assert.equal(timing.clipped,clipped);
      assert.equal(timing.clipPath,clipped?'clip':['skip','empty'].includes(mode)?'skipped':'element');
      if (clipped) assert.deepEqual({...clip},{x:1,y:2,width:8,height:10});
      else assert.equal(clip,undefined);
    }
    const attempted=!['missing','remote','invalid'].includes(mode);
    assert.equal(shots,attempted?1:0);
    assert.equal(disposed,attempted && !['skip','empty'].includes(mode));
  }
});

test('單次取證前後核對目標與匿名狀態，主機核實失敗不能發布暫存圖', async t => {
  for (const mode of ['ok','url','member','extra','hidden','host','after','mask']) {
    const { cwd } = fixture(t);
    const filename = '.bdd/run/evidence/one.png';
    fs.mkdirSync(path.dirname(path.join(cwd, filename)), { recursive: true });
    fs.writeFileSync(path.join(cwd, '.bdd/config.json'), JSON.stringify({ mask: { selectors: ['.mask'] } }));
    let calls = 0, captured = false, checks = 0;
    const url = 'http://localhost/faq';
    const page = {
      url: () => mode === 'url' || (mode === 'after' && captured) ? url + '/changed' : url,
      context: () => ({ pages: () => mode === 'extra' ? [1,2] : [1] }),
      locator(selector) {
        if (selector === 'css=.mask') return maskLocator({ visible: () => mode !== 'mask' });
        return {
          isVisible: () => mode !== 'hidden',
          count: () => Number(mode === 'member'),
        };
      },
      screenshot(opts) {
        assert.equal(opts.maskColor, '#000000');
        captured = true;
        fs.writeFileSync(opts.path, Buffer.from('89504e470d0a1a0a00000000', 'hex'));
      },
    };
    const session = { async run(command, code) {
      calls++;
      await vm.runInNewContext('(' + code + ')')(page);
    } };
    const guard = { url, visible: 'h1', absent: '.member', verifyHost() {
      if (++checks === 2 && mode === 'host') throw Error('host');
    } };
    const task = captureEvidence(session, cwd, { filename }, guard);
    if (mode === 'ok') { await task; assert.equal(checks, 2); }
    else await assert.rejects(task);
    assert.equal(calls, 1);
    assert.equal(fs.existsSync(path.join(cwd, filename)), mode === 'ok');
    assert.deepEqual(fs.readdirSync(path.join(cwd, '.bdd')).sort(), ['config.json','run']);
  }
});
