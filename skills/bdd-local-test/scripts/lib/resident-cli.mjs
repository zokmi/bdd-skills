import fs from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import os from 'node:os';
import { fork } from 'node:child_process';
import { guardResidentWorker } from './resident-job.mjs';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';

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

const fallbackScope=new AsyncLocalStorage();
const origins=new WeakMap();

/** 只載入 CLI 套件，未取得本次票據與 Job 前不執行任何瀏覽器命令。 */
function startWorker(entry,cwd,pipeline,name) {
  const env={...process.env,NO_UPDATE_NOTIFIER:'1',
    ...(pipeline?{PLAYWRIGHT_MCP_TIMEOUT_SETTLE:'0'}:{})};
  const start=performance.now();
  const child=fork(new URL('./resident-worker.mjs',import.meta.url),name?[entry,name]:[entry],{
    cwd,execArgv:[],windowsHide:true,stdio:['ignore','ignore','ignore','ipc'],
    serialization:pipeline?'advanced':'json',env,
  });
  const worker={entry,cwd,env,child,start,stopped:new Promise(resolve=>child.once('close',resolve))};
  child.once('error',()=>{worker.failed=true;});
  child.once('message',reply=>{
    if (reply?.ready===true) {
      worker.ready=performance.now();
      worker.loadMs=reply.loadMs;
    }
  });
  return worker;
}

/** 每輪最多保留一個未命名的候補。只向相同來源、目錄與環境的回退工作階段交付一次。 */
export function fallbackWorkers() {
  let spare,ended=false;
  return {
    /** 限已啟用專屬 Job 的來源，不預先開瀏覽器。 */
    prepare(runner) {
      const origin=origins.get(runner);
      if (!origin || spare || ended) return;
      try { spare=startWorker(origin.entry,origin.cwd,false); }
      catch { /* 未派送任何命令，實際借用時再建立。 */ }
    },
    /** 未就緒時仍可交付，IPC 會依序等待工作端載入。 */
    take(entry,cwd) {
      if (ended || !spare || spare.failed || !spare.child.connected || spare.entry!==entry ||
          spare.cwd!==cwd || !isDeepStrictEqual(spare.env,{...process.env,NO_UPDATE_NOTIFIER:'1'})) return;
      const worker=spare;
      spare=undefined;
      return worker;
    },
    /** 回收未使用的候補，包括控制端關閉失敗及提前中斷。 */
    async close() {
      ended=true;
      if (!spare) return;
      if (spare.child.exitCode===null && !spare.child.killed) spare.child.kill();
      await spare.stopped;
    },
  };
}

/** 限定本次回退工廠建立的 CLI 沿用 Job 保護，不影響其他並行工作階段。 */
export function guardedFallback(name, factory, workers) {
  return fallbackScope.run({name,workers},()=>factory(name));
}

/** 全程使用單一具名 CLI 客戶端。windowsJob 僅供全新專屬工作階段。singleSocket 讓一般專屬工作階段重用關閉探測連線。 */
export async function openResidentSession(session, options) {
  const fallbackName=fallbackScope.getStore()?.name;
  if (fallbackName!==undefined) {
    if (session?.name!==fallbackName) throw Error('回退工作階段名稱不符');
    options={...options,windowsJob:true};
  }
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
function clientFor(session, { cliPath, cwd, timeoutMs = 90000, contextPipeline = false, windowsJob = false, singleSocket = false, windowsJobCache, chromeExitGraceMs=0, serviceCloseTimeoutMs=0 }, owned = false) {
  const name = session?.name;
  if (typeof singleSocket !== 'boolean' || (singleSocket && !owned)) throw Error('連線重用只適用於全新專屬工作階段');
  if (serviceCloseTimeoutMs!==0 && (!windowsJob || !owned || !Number.isSafeInteger(serviceCloseTimeoutMs) ||
      serviceCloseTimeoutMs<1000 || serviceCloseTimeoutMs>60000)) throw Error('服務關閉逾時設定不符');
  if (chromeExitGraceMs!==0 && (!windowsJob || !owned || !Number.isSafeInteger(chromeExitGraceMs) ||
      chromeExitGraceMs<1000 || chromeExitGraceMs>=Math.min(timeoutMs,30000))) throw Error('Chrome 退出寬限設定不符');
  if (windowsJobCache!==undefined && (!windowsJob || typeof windowsJobCache?.directory!=='string')) {
    throw Error('編譯快取需要專屬程序群組及快取目錄');
  }
  if (typeof windowsJob!=='boolean' || (windowsJob && (!owned || process.platform!=='win32'))) {
    throw Error('程序群組只適用於 Windows 全新專屬工作階段');
  }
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
  let client, pending, closing, stopped, drainJob;
  let dispatched=false;
  let failed = false;

  /** 中止目前命令並淘汰程序，不切回其他執行端重試。 */
  function stop(message) {
    failed = true;
    if (pending) {
      clearTimeout(pending.timer);
      clearTimeout(pending.release);
      clearTimeout(pending.watch);
      pending.reject(Error(message));
      pending = undefined;
    }
    if (client && client.exitCode === null && !client.killed) client.kill();
  }

  /** 確認 Chrome 已退出且 Job 無額外程序後，保留退出後寬限並再查一次。 */
  async function checkService(command) {
    if (pending!==command || !drainJob) return;
    let exited;
    try { exited=await drainJob.browserExit(); }
    catch { if (pending===command) stop('無法驗證瀏覽器退出'); return; }
    if (pending!==command) return;
    if (!Number.isSafeInteger(exited) || exited<metrics.stopUtcMs || exited>Date.now()) {
      command.confirmExit=undefined;
      command.watch=setTimeout(checkService,500,command);
      return;
    }
    if (command.confirmExit!==exited) {
      command.confirmExit=exited;
      const elapsed=Math.max(0,Date.now()-exited);
      command.watch=setTimeout(checkService,Math.max(1000,serviceCloseTimeoutMs-elapsed),command);
      return;
    }
    /** 主程序退出且宿主未收到完成回執，改由本組 Job 排空。 */
    metrics.serviceTimedOut=true;
    metrics.stopAcknowledged=false;
    stop('CLI 服務關閉逾時');

  }

  /** 使用獨立 IPC 通道，避免不同目錄、工作階段或輸出互相干擾。 */
  function launch() {
    const start = performance.now();
    const warm=owned && windowsJob && !contextPipeline && fallbackScope.getStore()?.workers?.take(entry,cwd);
    const worker=warm || startWorker(entry,cwd,contextPipeline,name);
    client=worker.child;
    stopped=worker.stopped;
    client.on('error', () => stop('常駐 CLI 無法通訊'));
    client.once('exit', () => stop('常駐 CLI 已結束'));
    client.on('message', reply => {
      if (reply?.ready===true && !reply.ok) return;
      if (pending?.close && reply?.stopWritten===true && metrics.stopUtcMs===undefined &&
          Number.isSafeInteger(reply.stopUtcMs) && Number.isFinite(reply.closeRequestMs) && reply.closeRequestMs>=0) {
        /** stop 寫入完成的 UTC 時間，供核心退出時刻比對。 */
        metrics.stopUtcMs=reply.stopUtcMs;
        /** 工作端開始執行 close 至 stop 寫入完成的毫秒數。 */
        metrics.closeRequestMs=reply.closeRequestMs;
        /** stop 是否沿用本次存活探測的管線。 */
        metrics.closeSocketReused=reply.closeSocketReused===true;
        /** 初次建立關閉管線的毫秒數。 */
        if (Number.isFinite(reply.closeConnectMs)) metrics.closeConnectMs=reply.closeConnectMs;
        if (serviceCloseTimeoutMs && drainJob && serviceCloseTimeoutMs<timeoutMs) {
          pending.watch=setTimeout(checkService,serviceCloseTimeoutMs,pending);
        }
        if (chromeExitGraceMs && drainJob) {
          pending.release=setTimeout(()=>{
            /** 寬限到期後已要求監控端核對，不代表實際終止。 */
            metrics.chromeGraceExpired=true;
            drainJob?.releaseChrome();
          },chromeExitGraceMs);
        }
        return;
      }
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
        /** 從 fork 到收到工作端就緒訊息，包含預熱期間。 */
        metrics.workerReadyMs=worker.ready-worker.start;
        /** 在本次借用後仍需等待工作端的毫秒數。 */
        metrics.workerWaitMs=Math.max(0,worker.ready-start);
        /** CLI 套件載入毫秒數。 */
        metrics.workerLoadMs=worker.loadMs;
        /** 是否取得本輪候補。 */
        metrics.workerPrewarmed=Boolean(warm);
        /** 服務建立、監聽時間、管線連線及連線至空白頁回執。 */
        for (const key of ['daemonReadyMs','listeningUtcMs','cliConnectMs','blankReadyMs']) {
          if (Number.isFinite(reply.open[key])) metrics[key]=reply.open[key];
        }
        metrics.workerOverheadMs = performance.now()-start-reply.open.commandMs;
        metrics.openCommandMs = reply.open.commandMs;
      }
      if (pending.close && reply.close && reply.close.stopUtcMs===metrics.stopUtcMs) {
        /** 僅明確收到 stop 成功回覆為真。 */
        metrics.stopAcknowledged=reply.close.stopAcknowledged===true;
        /** stop 寫入後至服務回覆的毫秒數，缺少回覆時不填。 */
        if (metrics.stopAcknowledged && Number.isFinite(reply.close.serviceResponseMs)) {
          metrics.serviceResponseMs=reply.close.serviceResponseMs;
        }
      }
      clearTimeout(pending.timer);
      clearTimeout(pending.release);
      clearTimeout(pending.watch);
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
      pending = { resolve, reject, timer, id, sent:performance.now(), operation:typeof source==='string', close:source.close===true };
      try { client.send(contextPipeline?{id,source}:source, error => { if (error) stop('常駐 CLI 傳送失敗'); }); }
      catch { stop('常駐 CLI 已斷線'); }
    });
  }

  /** 只接受本組空白頁的啟動回執。 */
  async function open(file) {
    const start = performance.now();
    if (windowsJob) {
      launch();
      drainJob=await guardResidentWorker(client,()=>stop('程序群組監控已中斷'),windowsJobCache,metrics);
      if (failed) throw Error('程序群組啟動失敗');
      /** 包含首次編譯及 Job 綁定的毫秒數。 */
      metrics.jobSetupMs=performance.now()-start;
    }
    dispatched=true;
    const reply = await request({open:file,session:name});
    metrics.openMs = performance.now()-start;
    if (reply.session !== name || reply.result?.isError || !Number.isSafeInteger(reply.pid) || reply.pid<1) {
      throw Error('具名 CLI 啟動回執不符');
    }
    metrics.serverPid = reply.pid;
    metrics.clientPid = client.pid;
  }

  /** 優先由仍可用的同名客戶端關閉，失敗時只補做宿主清理，不重送操作。 */
  async function closeClient() {
    let problem;
    if (owned && metrics.serverPid && !failed && !pending) {
      const start = performance.now();
      try {
        // 本宿主自建、版本已鎖定的工作階段，沿用同一條已核實連線送出一次 stop。
        const reply = await request({close:true,singleSocket:windowsJob || singleSocket});
        if (reply.session !== name || reply.status !== 'closed') throw Error('具名 CLI 關閉回執不符');
        if (singleSocket && metrics.stopAcknowledged !== true) throw Error('未確認 CLI 服務停止');
        metrics.closed = true;
      } catch (error) {
        if (!metrics.serviceTimedOut) problem=error;
      }
      finally { metrics.cliCloseMs = performance.now()-start; }
    }
    const start = performance.now();
    stop('常駐 CLI 正在關閉');
    await stopped;
    metrics.workerExitMs = performance.now()-start;
    if (metrics.serviceTimedOut && drainJob) return;
    if (!metrics.closed && (!owned || dispatched)) {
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

  /** 即使 CLI 或宿主清理失敗，也必須驗證這次工作階段的程序群組。 */
  async function cleanup() {
    let problem;
    try { await closeClient(); }
    catch (error) { problem=error instanceof Error ? error : Error('工作階段清理失敗',{cause:error}); }
    if (drainJob) {
      const start=performance.now();
      const drain=drainJob;
      drainJob=undefined;
      try {
        /** 等待自然退出後仍需要限定群組回收的程序數。 */
        metrics.jobRemaining=await drain();
        /** 僅在作業系統確認專屬群組為空後設為 true。 */
        metrics.jobDrained=true;
        if (metrics.serviceTimedOut) {
          metrics.fallback=true;
          metrics.closed=true;
        }
      } catch (error) {
        metrics.jobDrained=false;
        if (problem) throw new AggregateError([problem,error],'CLI 與程序群組清理失敗');
        throw error;
      } finally {
        /** 等待及清理專屬群組的毫秒數。 */
        metrics.jobDrainMs=performance.now()-start;
      }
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
        if (!metrics.closed && metrics.jobDrained!==false) closing = undefined;
        throw error;
      });
    },
  };
  if (owned && windowsJob) origins.set(runner,{entry,cwd});
  return { runner, open };
}
