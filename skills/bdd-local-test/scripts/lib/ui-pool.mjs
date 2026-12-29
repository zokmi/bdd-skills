import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parentPort } from 'node:worker_threads';

/** 固定控制頁只持有本輪新分頁，不在控制頁登入或導覽。 */
async function beginRound(control) {
  const root = control.context();
  const browser = root.browser();
  if (control.url() !== 'about:blank' || root.pages().length !== 1 || control.bddPage ||
      (await root.cookies()).length || browser.contexts().length !== 1) throw Error();
  const context = await browser.newContext({
    javaScriptEnabled: true, serviceWorkers: 'block', acceptDownloads: false,
  });
  try {
    control.bddPage = await context.newPage();
    return true;
  } catch (error) {
    await context.close();
    throw error;
  }
}

/** 確認整個操作環境已釋放，包含新增的分頁、儲存空間及 Cookie。 */
async function endRound(control) {
  const context = control.bddPage.context();
  if (context === control.context()) throw Error();
  await context.close();
  delete control.bddPage;
  return control.url() === 'about:blank' && control.context().browser().contexts().length === 1;
}

/** 每輪只把既有動態命令交給新分頁，任何清理失敗均禁止再借。 */
async function lease(browser, name) {
  const ready = await browser.runCode(beginRound.toString());
  if (ready.result !== 'true') throw Error();
  return {
    name,
    /** 原本的登入與分段預算維持不變，固定包裝只經過專屬 IPC。 */
    runCode(source, units) {
      return browser.runCode('async control => (' + source + ')(control.bddPage)', units);
    },
    /** 此處關閉當輪環境，完整 Job 仍由工作端持有。 */
    async close() {
      const reply = await browser.runCode(endRound.toString());
      if (reply.result !== 'true') throw Error();
    },
  };
}

/** 一個隔離工作端持有一個專屬 Job。啟動、每輪授權及最終回收循序執行。 */
export async function serveUiPool(openBlank, runBrowser) {
  const cwd = await mkdtemp(join(tmpdir(), 'bdd-ui-'));
  let browser;
  try {
    browser = await openBlank('bdd-ui-' + randomUUID(), cwd, true, true);
    parentPort.postMessage({ supported: Boolean(browser) });
    while (browser) {
      const [data] = await once(parentPort, 'message');
      if (data.close) break;
      const result = await runBrowser(data, name => lease(browser, name));
      parentPort.postMessage(result);
      if (result.status !== 'passed') break;
    }
  } finally {
    try { await browser?.close(); }
    finally { await rm(cwd, { recursive: true, force: true, maxRetries: 3 }); }
  }
}

/** 將單一預熱工作端限定在同一條管線，不允許並行借用或關閉後借用。 */
export function poolFor(startWorker, isolated) {
  let worker, warming, closing, active, exited;
  let supported = false, ended = false, reused = false, browserStartMs;
  /** 工作端離線時中止尚未收到回覆的要求，授權閉包僅可用一次。 */
  function receive(grant) {
    return new Promise((resolve, reject) => {
      /** 登入核准後等待本輪唯一的結果。 */
      async function reply(message) {
        if (!Object.hasOwn(message, 'challenge')) return resolve(message);
        const authorize = grant;
        grant = undefined;
        let allowed = false;
        try { await authorize(message.challenge); allowed = true; } catch { /* 拒絕授權。 */ }
        if (!ended) {
          worker.once('message', reply);
          worker.postMessage(allowed);
        }
      }
      worker.once('message', reply);
      exited.then(() => reject(Error('UI 工作端已停止')));
    });
  }
  /** 僅 Windows 鎖定版本可啟動專屬瀏覽器，其他平台沿用原路徑。 */
  async function start() {
    if (process.platform !== 'win32') return;
    const at = performance.now();
    worker = startWorker();
    exited = new Promise(resolve => {
      worker.once('error', () => { ended = true; });
      worker.once('exit', code => { ended = true; resolve(code); });
    });
    const ready = await receive();
    if (typeof ready?.supported !== 'boolean') throw Error('UI 預熱回執不符');
    supported = ready.supported;
    browserStartMs = Math.round(performance.now() - at);
  }
  /** 關閉與預熱或執行重疊時，等候該次操作交還所有權再排空 Job。 */
  async function shutdown() {
    await Promise.allSettled([warming, active]);
    if (worker && !ended) worker.postMessage({ close: true });
    if (await exited) throw Error('UI 工作端清理失敗');
  }
  const pool = Object.freeze({
    /** 同一管線只預熱一次。 */
    async warm() {
      if (closing) throw Error('UI 管線已關閉');
      await (warming ??= start());
    },
    /** 重複關閉共用同一份驗證結果。 */
    close() { return closing ??= shutdown(); },
  });
  /** 保留本輪等待時間，啟動成本與是否為後續借用另外標示。 */
  async function execute(data, grant) {
    const at = performance.now();
    await pool.warm();
    if (!supported) return isolated(data, grant);
    if (ended) throw Error('UI 工作端已停止');
    const waited = performance.now() - at;
    const result = receive(grant);
    worker.postMessage(data);
    const report = await result;
    if (report.status !== 'passed') {
      if (await exited) return { ...report, status: 'blocked', reason: 'cleanup' };
    }
    if (report.timings) {
      report.timings.openMs += Math.round(waited);
      report.timings.browserStartMs = browserStartMs;
      report.timings.browserReused = reused;
    }
    reused = true;
    return report;
  }
  /** 呼叫端只持有公開的預熱與清理介面，派送函式保留在計畫驗證模組內。 */
  async function run(data, grant) {
    if (active || closing) throw Error('UI 管線不可用');
    try { return await (active = execute(data, grant)); }
    finally { active = undefined; }
  }
  return { pool, run };
}
