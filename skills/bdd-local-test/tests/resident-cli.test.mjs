import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { residentSession, openResidentSession, residentLaunchOptions } from '../scripts/lib/resident-cli.mjs';
import { captureEvidence } from '../scripts/lib/evidence-screenshot.mjs';

/** 用隔離的 CLI 替身檢查程序重用、工作目錄及命令失敗，不啟動瀏覽器。 */
function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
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

test('輕量 Chrome 僅供明確選用的 Windows x64 功能測試，排除衝突與未知 CLI', t=>{
  const {cliPath}=fixture(t);
  const opt={lightweightChrome:true};
  const chrome={channel:'chrome',headless:true};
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
        return {
          filter() { return this; }, first() { return this; },
          isVisible() { return selector === 'css=.mask' ? mode !== 'mask' : mode !== 'hidden'; },
          count() { return mode === 'member' ? 1 : 0; },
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
