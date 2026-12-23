import fs from 'node:fs';
import path from 'node:path';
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

/** 包裝本組已啟動的具名空白工作階段。僅接受可信宿主產生的 run-code，失敗後禁止重送。 */
export function residentSession(session, options) {
  return clientFor(session, options).runner;
}

/** 全程使用單一具名 CLI 客戶端。宿主只提供全新專屬名稱、可信設定與異常清理。 */
export async function openResidentSession(session, options) {
  const file = options.configPath;
  if (typeof file !== 'string' || !path.isAbsolute(file) || !fs.lstatSync(file).isFile()) throw Error('需要本機設定檔');
  const { browser } = JSON.parse(fs.readFileSync(file,'utf8'));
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
function clientFor(session, { cliPath, cwd, timeoutMs = 90000 }, owned = false) {
  const name = session?.name;
  if (typeof name !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(name) || !path.isAbsolute(cwd) ||
      typeof session.run !== 'function' || typeof session.close !== 'function' ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000) throw Error('常駐 CLI 設定不符');
  const entry = clientEntry(cliPath);
  if (!entry && owned) throw Error('尚未驗證此 CLI 版本');
  if (!entry) return { runner:session };
  const metrics = { closed:false, fallback:false };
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
    client = fork(new URL('./resident-worker.mjs', import.meta.url), [entry, name], {
      cwd, execArgv: [], windowsHide: true, stdio: ['ignore','ignore','ignore','ipc'],
      env: { ...process.env, NO_UPDATE_NOTIFIER: '1' },
    });
    stopped = new Promise(resolve => client.once('close', resolve));
    client.on('error', () => stop('常駐 CLI 無法通訊'));
    client.once('exit', () => stop('常駐 CLI 已結束'));
    client.on('message', reply => {
      if (!pending || reply?.ok !== true || !reply.value || reply.value.isError) return stop('常駐 CLI 命令失敗');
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
      pending = { resolve, reject, timer };
      try { client.send(source, error => { if (error) stop('常駐 CLI 傳送失敗'); }); }
      catch { stop('常駐 CLI 已斷線'); }
    });
  }

  /** 只接受本組空白頁的啟動回執。 */
  async function open(file) {
    const reply = await request({open:file});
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
