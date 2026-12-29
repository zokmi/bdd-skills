import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker, parentPort, workerData } from 'node:worker_threads';
import { assertUiPage } from './evidence-screenshot.mjs';
import { validCode } from './run-handoff.mjs';
import { runUiBatches, validateUiBatches } from './ui-batch.mjs';
import { dynamicGrant, runDynamic, validateDynamic } from './ui-dynamic.mjs';
import { poolFor, serveUiPool } from './ui-pool.mjs';
import { runPlaywrightCli, windowsPlaywrightCliPath } from './worktree-cli.mjs';

/** 共用本機目標及清單上限，動態模式另檢查登入與唯讀操作契約。 */
function validate(spec, runId) {
  const { url, version, tenant, batches } = spec;
  const dynamic = Object.hasOwn(spec, 'auth');
  if (Object.keys(spec).length !== (dynamic ? 5 : 4) || ![runId, version, tenant].every(validCode) ||
      typeof url !== 'string' || url.length > 512 ||
      !/^http:\/\/127\.0\.0\.[1-9]\d{0,2}:[1-9]\d{3,4}\/[A-Za-z0-9/_.-]*$/.test(url)) throw Error();
  const target = new URL(url);
  if (target.href !== url || +target.port < 1024 || target.hostname === '127.0.0.255') throw Error();
  if (dynamic) validateDynamic(spec, target, runId);
  else validateUiBatches(batches);
  const steps = batches.flatMap(batch => batch.steps);
  if (!dynamic) for (const { action, selector } of steps) {
    const pattern = action === 'click' ? /^details#[A-Za-z_][\w-]* > summary$/ :
      /^[.#]?[A-Za-z_][\w-]*(?:[.#][A-Za-z_][\w-]*)*$/;
    if (!pattern.test(selector)) throw Error();
  }
  for (const batch of batches) {
    if (JSON.stringify(batch.steps).length > 11000) throw Error();
  }
  return { batches: batches.length, steps: steps.length, clicks: steps.filter(step => step.action === 'click').length };
}

/** 只匯出已核准的區段與步驟代碼，未知回執不當作通過。 */
function report(batches, status, reason, completed = [], failure) {
  const items = batches.map(({ id, steps }, index) => {
    const done = completed[index];
    const failed = failure?.batchId === id;
    const rows = done?.steps ?? (failed ? failure.steps : []);
    return {
      id, status: done ? 'passed' : failed ? 'failed' : 'not-run',
      steps: steps.map(({ id }, i) => ({ id, status: rows[i] ? (rows[i].passed ? 'passed' : 'failed') : 'not-run' })),
      ...(done ? { evidence: done.evidence } : {}),
    };
  });
  return { status, ...(reason && { reason }), items };
}

/** 同一個核對函式用於宿主及瀏覽器，只擷取服務提供且通過比對的公開代碼。 */
function identify(status, headers, expected) {
  const actual = { version: headers['x-build'], tenant: headers['x-tenant'], role: headers['x-role'] };
  if (status !== 200 || !/^text\/html(?:;|$)/i.test(headers['content-type']) ||
      'location' in headers || 'set-cookie' in headers || 'refresh' in headers ||
      headers['x-run'] !== expected.runId || actual.version !== expected.version ||
      actual.tenant !== expected.tenant || actual.role !== 'anonymous') throw Error('UI 服務不符');
  return actual;
}

/** 先查實際監聽端點，不帶憑證、不跟隨重導，逾時或前置不符時不啟動瀏覽器。 */
function probe(target) {
  const url = new URL(target.url);
  return new Promise((resolve, reject) => {
    const req = request(url, { method: 'HEAD', agent: false, signal: AbortSignal.timeout(5000) }, res => {
      res.resume();
      try {
        if (res.socket.remoteAddress !== url.hostname || res.socket.remotePort !== +url.port) throw Error();
        resolve(identify(res.statusCode, res.headers, target));
      } catch (error) { reject(error); }
    });
    req.on('error', reject);
    req.end();
  });
}

/** 僅在具名 CLI 內執行。只准首次主文件 GET，核對回應後才交給瀏覽器，不跟隨跳轉。 */
async function navigate(page, target, check) {
  const context = page.context();
  if (page.url() !== 'about:blank' || context.pages().length !== 1 || (await context.cookies()).length) throw Error();
  let dispatched = false;
  let observed;
  await context.route('**/*', async route => {
    const req = route.request();
    if (dispatched || req.url() !== target.url || req.method() !== 'GET' ||
        !req.isNavigationRequest() || req.frame() !== page.mainFrame()) return route.abort();
    dispatched = true;
    try {
      const res = await route.fetch({ maxRedirects: 0, maxRetries: 0, timeout: 5000 });
      if (res.url() !== target.url) throw Error();
      observed = check(res.status(), res.headers(), target);
      await route.fulfill({ response: res });
    } catch {
      // 導覽直接中斷可能觸發瀏覽器重試，改以本機拒絕頁結束，不交付原始回應。
      observed = undefined;
      await route.fulfill({ status: 403, contentType: 'text/plain', body: 'blocked' });
    }
  });
  const response = await page.goto(target.url, { waitUntil: 'domcontentloaded', timeout: 10000 });
  if (!observed || response?.status() !== 200 || response.url() !== target.url || page.url() !== target.url) return null;
  return observed;
}

/** 每段操作前後重查匿名標記、頁面數與 Cookie，避免跨身分借用回執。 */
async function inspect(page, url, check) {
  await check(page, {
    url, visible: 'body[data-bdd-role="anonymous"]', absent: '[data-bdd-role]:not([data-bdd-role="anonymous"])',
  });
  if ((await page.context().cookies()).length || page.frames().length !== 1) throw Error();
  return { url: page.url(), role: await page.locator('body').getAttribute('data-bdd-role') };
}

/** 僅在私有目錄開啟全新具名工作階段，支援專屬 Job 時讓工具編譯與常駐客戶端載入重疊。 */
async function openBlank(name, cwd, dynamic = false, residentOnly = false) {
  const configPath = join(cwd, 'config.json');
  await writeFile(configPath, JSON.stringify({ browser: {
    browserName: 'chromium', isolated: true, launchOptions: { channel: 'chrome', headless: true },
    contextOptions: { javaScriptEnabled: dynamic, serviceWorkers: 'block', acceptDownloads: false },
  } }), { flag: 'wx', mode: 0o600 });
  /** 僅接收固定操作及由本模組組裝的程式，沿用具名 CLI 及其命令逾時。 */
  const run = (...args) => runPlaywrightCli(name, args, { cwd });
  /** 合併操作仍保留原本逐段及導覽的時間上限，清單不能指定等待時間。 */
  const runCode = (code, units) => runPlaywrightCli(name, ['run-code', code], { cwd, units });
  /** 核對已關閉本次持有的工作階段。 */
  const close = async () => {
    const reply = await run('close');
    if (reply.session !== name || reply.status !== 'closed') throw Error();
  };
  if (dynamic && process.platform === 'win32') {
    const cliPath = windowsPlaywrightCliPath();
    const { openResidentSession, supportsResidentPipeline } = await import('./resident-cli.mjs');
    // 只在派送前選擇客戶端。常駐模式自行處理啟動失敗的清理，禁止改走一般模式重開。
    if (supportsResidentPipeline(cliPath, cwd)) {
      return openResidentSession({ name, run, close }, {
        cliPath, cwd, configPath, contextPipeline: true, windowsJob: true, fastBlank: true, checkName: true,
        // 只在 Chrome 確認自然退出後回收逾時的專屬服務，仍須驗證整個 Job 排空。
        serviceCloseTimeoutMs: 1000,
      });
    }
  }
  if (residentOnly) return;
  // 一般模式也須先核對名稱，衝突時不得關閉其他工作階段。
  const { browsers } = await run('list');
  if (browsers.some(browser => browser.name === name)) throw Error();
  try {
    const reply = await run('open', 'about:blank', '--config=' + configPath);
    if (reply.session !== name || !Number.isSafeInteger(reply.pid) || reply.pid <= 0) throw Error();
    return { name: reply.session, run, runCode, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** 接上批次執行器並量測動態開啟與首批操作。操作中斷或清理失敗都不能補跑。 */
async function runBrowser({ batches, target, identity }, lease) {
  const sessionName = 'bdd-ui-' + randomUUID();
  const cwd = lease ? undefined : await mkdtemp(join(tmpdir(), 'bdd-ui-'));
  let phase = 'browser';
  let service;
  let result;
  const timings = {};
  let opened;
  try {
    const completed = target.auth ? await runDynamic({
      batches, target, port: parentPort,
      /** 從準備設定至具名工作階段開啟完成，排除登入。 */
      async open() {
        const started = performance.now();
        const session = lease ? await lease(sessionName) : await openBlank(sessionName, cwd, true);
        opened = performance.now();
        timings.openMs = Math.round(opened - started);
        return session;
      },
      /** 記錄登入挑戰與授權成功的耗時，以及包含登入的首批合併命令耗時。 */
      setPhase(value) {
        phase = value;
        if (value === 'identity') timings.loginMs ??= Math.round(performance.now() - opened);
        if (value === 'receipt') timings.firstBatchMs ??= Math.round(performance.now() - opened);
      },
    }) : await runUiBatches({
      batches, sessionName, openBlank: name => openBlank(name, cwd),
      ready: () => ({ ...identity, url: target.url, session: sessionName }),
      /** 以瀏覽器實際收到的回應識別此份文件。 */
      async connect(session) {
        phase = 'document';
        const source = 'async page => (' + navigate.toString() + ')(page,' + JSON.stringify(target) + ',' + identify.toString() + ')';
        service = JSON.parse((await session.run('run-code', source)).result);
        if (!service) throw Error();
      },
      /** 核實不可導覽的文件及即時匿名身分。 */
      async verify(session) {
        phase = 'identity';
        const source = 'async page => (' + inspect.toString() + ')(page,' + JSON.stringify(target.url) + ',' + assertUiPage.toString() + ')';
        const page = JSON.parse((await session.run('run-code', source)).result);
        if (page.role !== service.role) throw Error();
        phase = 'receipt';
        return { ...service, url: page.url, session: session.name };
      },
      /** 只在段落回執及操作後身分都核實後發布 DOM 證據，不輸出頁面文字。 */
      capture(session, id) {
        return { type: 'dom', session: session.name, batchId: id };
      },
    });
    result = report(batches, 'passed', undefined, completed);
  } catch (error) {
    const cleanup = error instanceof AggregateError || error.completed?.length === batches.length;
    const reason = cleanup ? 'cleanup' : error.stepId ? 'assertion' : phase;
    result = report(batches, reason === 'assertion' ? 'failed' : 'blocked', reason, error.completed, error);
  } finally {
    try { if (cwd) await rm(cwd, { recursive: true, force: true, maxRetries: 3 }); }
    catch { result = { ...result, status: 'blocked', reason: 'cleanup' }; }
  }
  if (timings.openMs !== undefined) result.timings = timings;
  return result;
}

/** 隔離 CLI 子程序環境，禁止繼承 BDD 憑證、Node 啟動參數或外部瀏覽器設定。 */
function startIsolated(workerData) {
  const env = {};
  for (const key of ['PATH', 'PATHEXT', 'HOME', 'TEMP', 'TMP', 'TMPDIR', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
    'SystemRoot', 'SYSTEMDRIVE', 'WINDIR', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'COMSPEC', 'LANG']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return new Worker(new URL(import.meta.url), { env, execArgv: [], workerData });
}

/** 單輪或不支援常駐管線時保留獨立工作端。 */
function isolated(data, grant) {
  return new Promise((resolve, reject) => {
    const worker = startIsolated({ uiBatch: data });
    worker.on('message', async message => {
      if (!Object.hasOwn(message, 'challenge')) return resolve(message);
      const authorize = grant;
      grant = undefined;
      try {
        await authorize(message.challenge);
        worker.postMessage(true);
      } catch { worker.postMessage(false); }
    });
    worker.once('error', reject);
    worker.once('exit', () => reject(Error('UI 工作端已停止')));
  });
}

if (parentPort && workerData?.uiBatch) parentPort.postMessage(await runBrowser(workerData.uiBatch));
if (parentPort && workerData?.uiPool) await serveUiPool(openBlank, runBrowser);

const pools = new WeakMap();

/** 建立本次管線專用的空白瀏覽器，呼叫端負責於最終清理等待 close。 */
export function createUiPool() {
  const { pool, run } = poolFor(() => startIsolated({ uiPool: true }), isolated);
  pools.set(pool, run);
  return pool;
}

/** 驗證整份清單並固定副本，只有首次執行才允許連線及建立工作階段。 */
export function planUiBatch(spec, runId, pool) {
  let plan, summary;
  try {
    plan = structuredClone(spec);
    summary = validate(plan, runId);
  } catch { throw Error('UI 批次計畫不符'); }
  let used = false;
  return {
    summary,
    /** 每份已核對的計畫只執行一次，失敗後禁止自動重送。 */
    async execute() {
      if (used) return report(plan.batches, 'blocked', 'consumed');
      used = true;
      const { batches, ...expected } = plan;
      const target = { ...expected, runId };
      let identity, grant;
      try {
        if (target.auth) grant = dynamicGrant(target);
        else identity = await probe(target);
      } catch { return report(batches, 'blocked', target.auth ? 'authorization' : 'target'); }
      try {
        const data = { batches, target, identity };
        return pool && grant ? await pools.get(pool)(data, grant) : await isolated(data, grant);
      } catch { return report(batches, 'blocked', 'browser'); }
    },
  };
}
