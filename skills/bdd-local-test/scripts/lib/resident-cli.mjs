import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fork } from 'node:child_process';
import { createRequire } from 'node:module';

/** 僅使用已實測的 Microsoft CLI 套件接口，未知版本在派送任何命令前沿用原 session。 */
function clientEntry(cliPath) {
  if (typeof cliPath !== 'string' || !path.isAbsolute(cliPath) || path.basename(cliPath) !== 'playwright-cli.js') return;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(cliPath), 'package.json'), 'utf8'));
    if (pkg.name !== '@playwright/cli' || pkg.version !== '0.1.25') return;
    const require = createRequire(cliPath);
    const core = JSON.parse(fs.readFileSync(require.resolve('playwright-core/package.json'), 'utf8'));
    if (core.version !== '1.66.0-alpha-2026-11-18') return;
    return require.resolve('playwright-core/lib/tools/cli-client/program');
  } catch { return; }
}

/** 讀取 Windows PE 子系統，避免無主控台的 CLI 啟動文字模式 Shell 時彈出終端。 */
function isWindowedShell(file) {
  const fd=fs.openSync(file,'r');
  try {
    const header=Buffer.alloc(64);
    if (fs.readSync(fd,header,0,64,0)!==64 || header.readUInt16LE(0)!==0x5a4d) return false;
    const offset=header.readUInt32LE(60);
    const pe=Buffer.alloc(94);
    // PE 簽章與 COFF 標頭共 24 位元組，PE32+ 選用標頭的 Subsystem 位於第 68 位元組。
    return offset>=64 && fs.readSync(fd,pe,0,94,offset)===94 && pe.readUInt32LE(0)===0x4550 &&
      pe.readUInt16LE(4)===0x8664 && pe.readUInt16LE(20)>=70 && pe.readUInt16LE(24)===0x20b &&
      pe.readUInt16LE(92)===2;
  } finally { fs.closeSync(fd); }
}

/**
 * 建立匿名隔離測試的啟動選項，兩種最佳化互斥。
 * @param {string} cliPath 已核對的本機 CLI 路徑。
 * @param {object} [options] 瀏覽器啟動策略。
 * @param {boolean} [options.allowHeadlessShell] 允許同版且無主控台的 Shell。
 * @param {boolean} [options.lightweightChrome] 僅用於無 GPU、擴充功能或視覺驗收需求的 Chrome 功能測試。
 */
export function residentLaunchOptions(cliPath, { allowHeadlessShell = false, lightweightChrome = false } = {}) {
  if (typeof allowHeadlessShell !== 'boolean' || typeof lightweightChrome !== 'boolean' ||
      (allowHeadlessShell && lightweightChrome)) throw Error('瀏覽器選項不符');
  const chrome = { channel:'chrome', headless:true };
  if ((!allowHeadlessShell && !lightweightChrome) || process.platform !== 'win32' ||
      process.arch !== 'x64' || !clientEntry(cliPath)) return chrome;
  if (process.env.PLAYWRIGHT_MCP_EXECUTABLE_PATH || process.env.PLAYWRIGHT_MCP_BROWSER ||
      process.env.PWTEST_CLI_EXECUTABLE_PATH) throw Error('啟動選項與瀏覽器環境設定衝突');
  if (lightweightChrome) {
    return { ...chrome, args:['--disable-background-mode','--disable-gpu','--disable-gpu-shader-disk-cache'] };
  }
  try {
    const require = createRequire(cliPath);
    const root = path.dirname(require.resolve('playwright-core/package.json'));
    // 已鎖定的 Windows x64 套件只讀安裝清單，避免宿主重複載入整套 Playwright。
    const { browsers } = JSON.parse(fs.readFileSync(path.join(root,'browsers.json'),'utf8'));
    const revision = browsers.find(b=>b.name==='chromium-headless-shell')?.revision;
    if (typeof revision!=='string' || !/^[0-9]+$/.test(revision)) return chrome;
    const cache = process.env.PLAYWRIGHT_BROWSERS_PATH || process.env.npm_config_playwright_browsers_path ||
      process.env.npm_package_config_playwright_browsers_path || path.join(process.env.LOCALAPPDATA,'ms-playwright');
    if (!path.isAbsolute(cache)) return chrome;
    const dir = path.join(cache,'chromium_headless_shell-'+revision);
    const file = path.join(dir,'chrome-headless-shell-win64','chrome-headless-shell.exe');
    if (!fs.lstatSync(path.join(dir,'INSTALLATION_COMPLETE')).isFile()) return chrome;
    const stat = fs.lstatSync(file);
    if (stat.isFile() && isWindowedShell(file)) {
      return { headless:true, chromiumSandbox:true, executablePath:file };
    }
  } catch { /* 未安裝或無法核對時，在派送前沿用 Chrome。 */ }
  return chrome;
}

/** 包裝本組已啟動的具名空白工作階段。僅接受可信宿主產生的 run-code，失敗後禁止重送。 */
export function residentSession(session, options) {
  return clientFor(session, options).runner;
}

/** 依鎖定 CLI 的設定來源檢查既有等待，無法辨認的全域設定不可被覆寫。 */
function checkSettle(cwd, timeouts) {
  if (timeouts?.settle!==undefined || process.env.PLAYWRIGHT_MCP_TIMEOUT_SETTLE!==undefined) {
    throw Error('管線不得覆寫既有等待設定');
  }
  const root=process.env.PWTEST_CLI_GLOBAL_CONFIG ?? os.homedir();
  const file=path.resolve(cwd,root,'.playwright','cli.config.json');
  let config;
  try { config=JSON.parse(fs.readFileSync(file,'utf8')); }
  catch (error) {
    if (error.code==='ENOENT') return;
    throw Error('無法確認 CLI 全域等待設定');
  }
  if (config?.timeouts?.settle!==undefined) throw Error('管線不得覆寫全域等待設定');
}

/** 全程使用單一具名 CLI 客戶端。宿主只提供全新專屬名稱、可信設定與異常清理。 */
export async function openResidentSession(session, options) {
  const file = options.configPath;
  if (typeof file !== 'string' || !path.isAbsolute(file) || !fs.lstatSync(file).isFile()) throw Error('需要本機設定檔');
  const { browser, timeouts } = JSON.parse(fs.readFileSync(file,'utf8'));
  if (options.contextPipeline) checkSettle(options.cwd,timeouts);
  const forbidden = ['userDataDir','cdpEndpoint','remoteEndpoint','initPage','initScript'];
  if (browser?.isolated !== true || forbidden.some(key=>Object.hasOwn(browser,key)) ||
      Object.hasOwn(browser.contextOptions ?? {},'storageState')) {
    throw Error('需要全新隔離瀏覽器');
  }
  const { runner, open } = clientFor(session, options, true);
  try {
    await open(file);
    return runner;
  } catch (error) {
    try { await runner.close(); }
    catch (cleanup) { throw new AggregateError([error,cleanup],'具名 CLI 開啟與清理失敗'); }
    throw error;
  }
}

/** 依工作階段所有權區分既有瀏覽器及完整生命週期模式。 */
function clientFor(session, { cliPath, cwd, timeoutMs = 90000, contextPipeline = false }, owned = false) {
  const name = session?.name;
  if (typeof contextPipeline!=='boolean' || (contextPipeline && !owned) ||
      typeof name !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(name) || !path.isAbsolute(cwd) ||
      typeof session.run !== 'function' || typeof session.close !== 'function' ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000) throw Error('常駐 CLI 設定不符');
  const entry = clientEntry(cliPath);
  if (!entry && owned) throw Error('尚未驗證此 CLI 版本');
  if (!entry) return { runner:session };
  const metrics = { closed:false, fallback:false };
  // 只累計成功的 run-code。往返涵蓋 IPC、工作端 CLI 和宿主解析，單位為毫秒。
  if (contextPipeline) Object.assign(metrics,{
    /** 成功的 run-code 次數，不包含開啟與關閉。 */
    runCodeCount:0,
    /** 宿主送出到完成外層回執解析。 */
    roundTripMs:0,
    /** 往返扣除工作端處理及宿主解析，含排程與編解碼。 */
    ipcMs:0,
    /** 工作端執行 CLI 的總時間。 */
    cliMs:0,
    /** 宿主核對及解析外層 CLI 回執的總時間。 */
    parseMs:0,
  });
  let sequence=0;
  let client, pending, closing, stopped;
  let failed = false;

  /** 中止目前命令並淘汰程序，不切回其他執行端重試。 */
  function stop(message) {
    failed = true;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(Error(message));
      pending = undefined;
    }
    if (client && client.exitCode === null && !client.killed) client.kill();
  }

  /** 使用獨立 IPC 通道，避免不同目錄、工作階段或輸出互相干擾。 */
  function launch() {
    const start = performance.now();
    client = fork(new URL('./resident-worker.mjs', import.meta.url), [entry, name], {
      cwd, execArgv: [], windowsHide: true, stdio: ['ignore','ignore','ignore','ipc'],
      serialization:contextPipeline?'advanced':'json',
      env: { ...process.env, NO_UPDATE_NOTIFIER: '1',
        ...(contextPipeline ? {PLAYWRIGHT_MCP_TIMEOUT_SETTLE:'0'} : {}) },
    });
    stopped = new Promise(resolve => client.once('close', resolve));
    client.on('error', () => stop('常駐 CLI 無法通訊'));
    client.once('exit', () => stop('常駐 CLI 已結束'));
    client.on('message', reply => {
      if (!pending || reply?.ok !== true) return stop('常駐 CLI 命令失敗');
      if (contextPipeline) {
        const received=performance.now();
        if (pending.id!==reply.id || typeof reply.text!=='string' ||
            !Number.isFinite(reply.workerMs) || !Number.isFinite(reply.cliMs) ||
            reply.cliMs<0 || reply.workerMs<reply.cliMs) return stop('常駐 CLI 回執不符');
        try { reply.value=JSON.parse(reply.text); }
        catch { return stop('常駐 CLI 回執無效'); }
        if (pending.operation && reply.value && !reply.value.isError &&
            typeof reply.value==='object' && !Array.isArray(reply.value)) {
          const parsed=performance.now();
          metrics.runCodeCount++;
          metrics.roundTripMs+=parsed-pending.sent;
          metrics.ipcMs+=Math.max(0,received-pending.sent-reply.workerMs);
          metrics.cliMs+=reply.cliMs;
          metrics.parseMs+=parsed-received;
        }
      }
      if (!reply.value || typeof reply.value!=='object' || Array.isArray(reply.value) || reply.value.isError) {
        return stop('常駐 CLI 命令失敗');
      }
      if (reply.open && owned && !metrics.serverPid) {
        metrics.workerOverheadMs = performance.now()-start-reply.open.commandMs;
        metrics.openCommandMs = reply.open.commandMs;
      }
      clearTimeout(pending.timer);
      pending.resolve(reply.value);
      pending = undefined;
    });
  }

  /** 同時間只接受一個 IPC 請求。 */
  function request(source) {
    if (!client) launch();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => stop('常駐 CLI 逾時'), timeoutMs);
      const id=++sequence;
      pending = { resolve, reject, timer, id, sent:performance.now(), operation:typeof source==='string' };
      try { client.send(contextPipeline?{id,source}:source, error => { if (error) stop('常駐 CLI 傳送失敗'); }); }
      catch { stop('常駐 CLI 已斷線'); }
    });
  }

  /** 只接受本組空白頁的啟動回執。 */
  async function open(file) {
    const start = performance.now();
    const reply = await request({open:file});
    metrics.openMs = performance.now()-start;
    if (reply.session !== name || reply.result?.isError || !Number.isSafeInteger(reply.pid) || reply.pid<1) {
      throw Error('具名 CLI 啟動回執不符');
    }
    metrics.serverPid = reply.pid;
    metrics.clientPid = client.pid;
  }

  /** 優先由仍可用的同名客戶端關閉，失敗時只補做宿主清理，不重送操作。 */
  async function cleanup() {
    let problem;
    if (owned && metrics.serverPid && !failed && !pending) {
      const start = performance.now();
      try {
        const reply = await request({close:true});
        if (reply.session !== name || reply.status !== 'closed') throw Error('具名 CLI 關閉回執不符');
        metrics.closed = true;
      } catch (error) { problem = error; }
      finally { metrics.cliCloseMs = performance.now()-start; }
    }
    const start = performance.now();
    stop('常駐 CLI 正在關閉');
    await stopped;
    metrics.workerExitMs = performance.now()-start;
    if (!metrics.closed) {
      metrics.fallback = owned;
      const at = performance.now();
      try { await session.close(); metrics.closed = true; }
      catch (error) {
        if (problem) throw new AggregateError([problem,error],'CLI 與宿主清理失敗');
        throw error;
      } finally { metrics.hostCloseMs = performance.now()-at; }
    }
    if (problem) throw problem;
  }

  const runner = {
    name,
    /** 回傳客戶端與服務程序代號、關閉分段毫秒數、備援與完成狀態的副本。 */
    get metrics() { return { ...metrics }; },
    /** 單一程序循序處理同一具名工作階段的操作。 */
    async run(command, source, ...extra) {
      if (failed || closing || pending || session.name !== name || command !== 'run-code' ||
          typeof source !== 'string' || !source.trim() || extra.length) throw Error('常駐 CLI 不可用或命令不符');
      return request(source);
    },
    /** 同一次清理共用結果，只有宿主清理未完成才允許重試。 */
    close() {
      return closing ??= cleanup().catch(error => {
        if (!metrics.closed) closing = undefined;
        throw error;
      });
    },
  };
  return { runner, open };
}
