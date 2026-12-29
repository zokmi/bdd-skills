import test from 'node:test';
import assert from 'node:assert/strict';
import { promisify } from 'node:util';
import { execFileSync } from 'node:child_process';
import { protectLaunches, browserEnvironment } from '../scripts/lib/windows-background.mjs';

test('Windows 背景工作端保留引數、回呼、IPC 及管道，省略選項時仍隱藏', () => {
  const record = (...args) => args;
  const api = { spawn: record, fork: record, execFile: record, spawnSync:record, execFileSync:record,
    exec:record, execSync:record };
  record[promisify.custom] = (...args) => ['promise', ...args];
  promisify(record);
  const args = Object.freeze(['a b', '&']);
  const options = Object.freeze({ windowsHide:false, stdio:['pipe','ignore','ignore','ipc'], detached:true });
  const callback = () => {};
  protectLaunches(api, 'linux');
  assert.equal(api.spawn, record);
  protectLaunches(api, 'win32');
  const wrapped = api.spawn;
  protectLaunches(api, 'win32');
  assert.equal(api.spawn, wrapped);
  for (const name of ['spawn', 'execFile', 'fork', 'spawnSync', 'execFileSync']) {
    assert.deepEqual(api[name]('file', args, options), ['file', args, { ...options, windowsHide:true }]);
    assert.deepEqual(api[name]('file', args), ['file', args, { windowsHide:true }]);
  }
  assert.deepEqual(api.execFile('f', callback), ['f', { windowsHide:true }, callback]);
  assert.deepEqual(api.exec('f', callback), ['f', { windowsHide:true }, callback]);
  assert.deepEqual(api.execSync('f'), ['f', { windowsHide:true }]);
  assert.deepEqual(promisify(api.execFile)('f', args), ['promise','f',args,{ windowsHide:true }]);
  assert.equal(options.windowsHide,false);
});

test('Windows 預載會沿瀏覽器程序鏈傳至下層，第三方省略選項仍不開窗',
  { skip:process.platform !== 'win32' }, () => {
    // 在真正建立 OS 程序前攔下呼叫，測試失敗也不會彈出視窗。
    const probe = `
      const cp = require('node:child_process');
      cp.ChildProcess.prototype.spawn = function(options) {
        process.stdout.write(JSON.stringify([options.windowsHide, options.file]));
        throw Error('observed');
      };
      try { cp.spawn('initdb.exe', []); }
      catch (e) { if (e.message !== 'observed') throw e; }
    `;
    const parent = `require('node:child_process').execFileSync(process.execPath,
      ['-e',${JSON.stringify(probe)}], {stdio:['ignore','inherit','ignore'],windowsHide:true})`;
    const out = execFileSync(process.execPath,['-e',parent],
      { windowsHide:true, encoding:'utf8', env:browserEnvironment(process.env) });
    assert.deepEqual(JSON.parse(out),[true,'initdb.exe']);
  });

test('瀏覽器與其 Node 工作端取得獨立預載設定，不污染父程序', () => {
  const env = Object.freeze({Node_Options:'--no-warnings', OTHER:'ok'});
  assert.deepEqual(browserEnvironment(env, 'linux'),env);
  for (const platform of ['win32', 'linux']) {
    const scoped = browserEnvironment({ ...env, bdd_service_next_token:'fixture', BDD_UI_TOKEN:'fixture',
      BDD_API_TOKEN:'fixture', DT_PILOT_GRANT:'fixture' }, platform);
    assert.deepEqual(scoped,browserEnvironment(env, platform));
  }
  const win = browserEnvironment(env, 'win32');
  assert.deepEqual(Object.keys(win).sort(),['NODE_OPTIONS','OTHER']);
  assert.match(win.NODE_OPTIONS,/^--no-warnings --import=file:\/\/\/.*windows-background-entry\.mjs$/);
  assert.equal(browserEnvironment(win,'win32').NODE_OPTIONS,win.NODE_OPTIONS);
});

test('工作端的 ESM、CommonJS、Promise 與子程序結束碼一致', () => {
  const entry = new URL('../scripts/lib/windows-background-entry.mjs', import.meta.url).href;
  const script = `
    import { createRequire } from 'node:module';
    import { promisify } from 'node:util';
    import { spawn, execFile, execFileSync } from 'node:child_process';
    import assert from 'node:assert/strict';
    assert.equal(spawn, createRequire(import.meta.url)('child_process').spawn);
    const {stdout} = await promisify(execFile)(process.execPath, ['-p','42'], {windowsHide:true});
    assert.equal(stdout.trim(),'42');
    assert.throws(()=>execFileSync(process.execPath,['-e','process.exit(7)'],{windowsHide:true}),e=>e.status===7);
    assert.throws(()=>spawn('bad\\0path',[]),{code:'ERR_INVALID_ARG_VALUE'});
    process.stdout.write('ok');
  `;
  assert.equal(execFileSync(process.execPath,['--import',entry,'--input-type=module','-e',script],
    { windowsHide:true, encoding:'utf8' }),'ok');
});
