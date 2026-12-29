import { randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { loadPilotHarness, openPilotCluster } from './service-db.mjs';
import { checkPrewarmPolicy, parsePrewarmQueue, runEnvironmentQueue } from '../../skills/bdd-environment-prepare/scripts/prewarm-queue.mjs';

/** 僅接受這個工作樹的標準 IPv4 loopback URL，避免寬鬆 URL 解析改寫目的地。 */
export function pilotOrigin(raw) {
  const url = new URL(raw);
  const index = Number(url.hostname.split('.').at(-1));
  if (url.origin !== raw || url.protocol !== 'http:' || url.hostname !== '127.0.0.' + index ||
    index < 2 || index > 254 || !(Number(url.port) >= 1024)) throw Error('工作樹網址不符');
  return url;
}

/** 挑戰值只供宿主兌換一次，瀏覽器持有另一個無法由腳本讀取的 cookie。 */
export function createSessions() {
  const pending = new Map();
  const active = new Set();
  return {
    /** 建立獨立的挑戰與 cookie，等待宿主授權。 */
    issue() {
      const challenge = randomUUID(), cookie = randomUUID();
      pending.set(challenge, { cookie, expires: Date.now() + 60_000 });
      return { challenge, cookie };
    },
    /** 由已驗證的宿主兌換仍有效的挑戰。 */
    authorize(challenge) {
      const session = pending.get(challenge);
      pending.delete(challenge);
      if (!session || session.expires <= Date.now()) return false;
      active.add(session.cookie);
      return true;
    },
    /** 工作階段最晚在本次服務停止時失效。 */
    accepts: cookie => active.has(cookie),
  };
}

/** 在測試匯出的同源腳本中執行。SDK 只需合成身分，伺服器一律另驗 HttpOnly cookie。 */
export function installBrowserSession(browser, actorId) {
  const namespace = '/session-auth.invalid';
  const storageKey = namespace + '-' + crypto.randomUUID();
  browser.sessionStorage.setItem(namespace, storageKey);
  browser.sessionStorage.setItem(storageKey, JSON.stringify({
    user: { id: actorId }, access_token: 'fixture', refresh_token: 'fixture',
    token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600,
  }));
  const fetchLocal = browser.fetch.bind(browser);
  // DailyTask browserTransport 的全域 fetch 會以 URL 與 init 傳入 Supabase RPC。
  browser.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, browser.location.href);
    if (url.origin === browser.location.origin) return fetchLocal(input, init);
    if (init?.method !== 'POST' || !['dt_status', 'dt_read'].some(name =>
      url.href === 'https://auth.invalid/rest/v1/rpc/' + name)) throw Error('僅允許本機唯讀測試');
    const headers = new Headers(init.headers);
    headers.delete('authorization');
    headers.delete('apikey');
    return fetchLocal(browser.location.origin + url.pathname, { ...init, headers, credentials: 'same-origin', redirect: 'error' });
  };
}

/** 匿名健康檢查和登入挑戰都依連線端 IP 限制，避免大量建立工作階段。 */
function requestLimiter() {
  const clients = new Map();
  return ip => {
    let budget = clients.get(ip);
    if (!budget || budget.reset <= Date.now()) {
      budget = { reset: Date.now() + 60_000, count: 0 };
      clients.set(ip, budget);
    }
    return ++budget.count <= 120;
  };
}

/** 拒絕過大或非 JSON 物件的輸入，錯誤時不反射內容。 */
async function readBody(req) {
  let size = 0;
  const parts = [];
  for await (const part of req) {
    size += part.length;
    if (size > 4096) throw new RangeError();
    parts.push(part);
  }
  const value = JSON.parse(Buffer.concat(parts).toString('utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SyntaxError();
  return value;
}

/** 在原本的 CSP meta 後加入同源同步腳本，不修改正式建置檔與行內腳本雜湊。 */
async function dailyPage() {
  const html = await readFile('out/app/today/index.html', 'utf8');
  const policy = /<head><meta http-equiv="Content-Security-Policy" content="[^"]+">/;
  if (!html.match(policy)?.[0].includes("connect-src 'self' https://auth.invalid;")) {
    throw Error('需要 DailyTask 官方測試匯出');
  }
  return html.replace(policy, '$&<script src="/pilot-browser.js"></script>');
}

const types = {
  '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2',
  '.png': 'image/png', '.ico': 'image/x-icon', '.webp': 'image/webp', '.txt': 'text/plain',
};

const assetLimit = 1024 * 1024;

/** 預讀和一般讀取都須確認解析後仍位於受測建置目錄內。 */
async function readAsset(path, limit = Infinity) {
  if (!types[extname(path)] || !/^\/[a-zA-Z0-9_./~@-]+$/.test(path) || path.includes('..')) return;
  const root = await realpath('out');
  const file = await realpath(resolve(root, '.' + path)).catch(() => null);
  if (!file?.startsWith(root + sep)) return;
  if (limit !== Infinity && (await stat(file)).size > limit) return;
  return readFile(file);
}

/** 同一建置預讀首屏最多 32 份腳本與樣式，未命中仍走原本的授權及讀檔路徑。 */
export async function warmAssets(html, load = readAsset) {
  const paths = new Set();
  for (const match of html.matchAll(/\s(?:src|href)="(\/_next\/static\/[\w./~-]+\.(?:css|js))"/g)) {
    if (!match[1].includes('..')) paths.add(match[1]);
    if (paths.size === 32) break;
  }
  const cache = new Map();
  const queue = [...paths];
  for (let i = 0; i < queue.length; i += 4) {
    await Promise.all(queue.slice(i, i + 4).map(async path => {
      try {
        const body = await load(path, assetLimit);
        if (Buffer.isBuffer(body) && body.length <= assetLimit) cache.set(path, body);
      } catch { /* 預讀失敗時由實際瀏覽器請求重新查證。 */ }
    }));
  }
  return cache;
}

/** 限本輪的匿名計數，僅在宿主授權停止時回傳。 */
export function denialCounts() {
  const counts = { unauthorized: 0, forbidden: 0, rateLimited: 0 };
  return {
    /** 只記三種拒絕狀態的次數，不接收來源、權杖、網址或內容。 */
    record(status) {
      if (status === 401) counts.unauthorized++;
      if (status === 403) counts.forbidden++;
      if (status === 429) counts.rateLimited++;
    },
    /** 僅交由持有授權的服務擁有者查核。 */
    summary: () => ({ ...counts }),
  };
}

/** 隔離宿主與瀏覽器工作階段。靜態預讀內容也只提供給已授權瀏覽器。 */
export function createHandler({ origin, runId, version, grant, db, html, assets, stop, instance = randomUUID() }) {
  const denials = denialCounts();
  const usage = { logins: 0, documents: 0 };
  const sessions = createSessions();
  const permit = requestLimiter();
  const identity = { runId, role: 'admin', tenant: 'local', subject: 'pilot' };
  const expected = Buffer.from('Bearer ' + grant);
  return async (req, res) => {
    const { headers, method, url } = req;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    /** 在統一的回應出口統計拒絕與限流事件。 */
    const json = (status, data = {}) => {
      denials.record(status);
      return res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    };
    if (headers.host !== origin.host || (headers.origin && headers.origin !== origin.origin)) return json(403);
    const token = Buffer.from(headers.authorization ?? '');
    const host = token.length === expected.length && timingSafeEqual(token, expected);
    const cookie = /(?:^|;\s*)dtPilot=([^;]+)/.exec(headers.cookie ?? '')?.[1];
    const browser = sessions.accepts(cookie);
    if (!browser && !host && !permit(req.socket.remoteAddress)) return json(429);
    if (method === 'GET' && url === '/health') {
      return json(200, { ready: true, runId, version, databaseTarget: 'daily', instance });
    }
    if (method === 'GET' && url === '/_bdd/session') {
      if (host) return json(200, { ...identity, databaseTarget: 'daily', writeAuthorized: true, resource: 'tasks' });
      if (headers.authorization) return json(401);
      if (browser) return json(200, { ...identity, version });
      const issued = sessions.issue();
      res.setHeader('Set-Cookie', 'dtPilot=' + issued.cookie + '; HttpOnly; SameSite=Strict; Path=/');
      return json(200, { challenge: issued.challenge });
    }
    if (host) {
      if (method === 'POST' && url === '/_bdd/authorize') {
        const { challenge } = await readBody(req);
        if (!sessions.authorize(challenge)) return json(403);
        usage.logins++;
        return json(200, { ...identity, version });
      }
      if (method === 'POST' && url === '/_bdd/stop') {
        res.setHeader('Connection', 'close');
        res.once('finish', () => stop(headers['x-bdd-next']));
        return json(200, { stopping: true, denials: denials.summary(), usage, databaseTimings: db?.databaseTimings });
      }
      if (method === 'POST' && url === '/tasks') {
        const body = await readBody(req);
        const { key, title } = body;
        const id = headers['idempotency-key'];
        if (Object.keys(body).length !== 2 || typeof key !== 'string' || !/^[\w.-]{1,96}$/.test(key) ||
          typeof title !== 'string' || !title.trim() || title.trim() !== title || title.length > 200 ||
          !/^[a-f0-9]{64}$/i.test(id)) return json(400);
        await db.createTask(key, title, id);
        return json(201, { key });
      }
      const task = /^\/tasks\/([\w.-]{1,96})$/.exec(url);
      if (method === 'GET' && task) {
        try {
          return json(200, await db.getTask(task[1]));
        } catch (error) {
          if (error.message === 'DT_FORBIDDEN') return json(404);
          throw error;
        }
      }
      return json(404);
    }
    if (!browser) return json(401);
    if (method === 'POST' && ['/rest/v1/rpc/dt_status', '/rest/v1/rpc/dt_read'].includes(url)) {
      if (headers.origin !== origin.origin) return json(403);
      const { request } = await readBody(req);
      if (!request || typeof request !== 'object' || Array.isArray(request)) return json(400);
      if (url.endsWith('dt_status')) return json(200, await db.status());
      if (!['agenda', 'calendar'].includes(request.action) || 'ownerId' in request || 'teamId' in request) return json(403);
      return json(200, await db.read(request));
    }
    if (method !== 'GET') return json(403);
    if (url === '/app/today/') {
      usage.documents++;
      return res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "connect-src 'self'; img-src 'self' data:; font-src 'self'; frame-ancestors 'none'; form-action 'none'",
        'X-Run': runId, 'X-Role': identity.role, 'X-Build': version,
        'X-Tenant': identity.tenant, 'X-Subject': identity.subject,
      }).end(html);
    }
    if (url === '/pilot-browser.js') {
      return res.writeHead(200, { 'Content-Type': 'text/javascript' })
        .end('(' + installBrowserSession.toString() + ')(window,' + JSON.stringify(db.actorId) + ');');
    }
    const path = url.split('?')[0];
    const body = assets?.get(path) ?? await readAsset(path);
    if (!body) return res.writeHead(404).end();
    return res.writeHead(200, { 'Content-Type': types[extname(path)] }).end(body);
  };
}

/** 啟動任何子程序前移除預熱設定與兩種來源的授權，接續輪限同一工作樹的另一埠。 */
function pilotRounds(env) {
  const { DT_PILOT_GRANT: legacy, DT_PILOT_NEXT_GRANT: legacyNext, DT_PILOT_BUILD: version,
    BDD_SERVICE_TOKEN: token, BDD_SERVICE_NEXT_TOKEN: nextToken,
    BDD_PREWARM_QUEUE: raw, BDD_PREWARM_POLICY: policy } = env;
  delete env.BDD_PREWARM_QUEUE;
  delete env.BDD_PREWARM_POLICY;
  delete env.BDD_SERVICE_TOKEN;
  delete env.BDD_SERVICE_NEXT_TOKEN;
  delete env.DT_PILOT_GRANT;
  delete env.DT_PILOT_NEXT_GRANT;
  checkPrewarmPolicy(policy, raw !== undefined);
  if ((token !== undefined || nextToken !== undefined) &&
      (raw === undefined || legacy !== undefined || legacyNext !== undefined)) {
    throw Error('服務授權須搭配預熱清單，且不可混用舊版授權');
  }
  const grant = token ?? legacy, nextGrant = nextToken ?? legacyNext;
  const first = {
    origin: pilotOrigin(env.DT_PILOT_ORIGIN), runId: env.DT_PILOT_RUN,
    instance: env.DT_PILOT_INSTANCE ?? randomUUID(), grant, version,
  };
  const rounds = [first];
  const { DT_PILOT_NEXT_ORIGIN: origin, DT_PILOT_NEXT_RUN: runId, DT_PILOT_NEXT_INSTANCE: instance } = env;
  if ([origin, runId, nextGrant, instance].some(value => value !== undefined)) {
    const next = { origin: pilotOrigin(origin), runId, instance, grant: nextGrant, version };
    if (first.origin.hostname !== '127.0.0.4' || next.origin.hostname !== first.origin.hostname ||
      first.origin.port === next.origin.port || first.runId === runId || grant === nextGrant ||
      first.instance.toLowerCase() === instance?.toLowerCase()) throw Error('測試接續參數不符');
    rounds.push(next);
  }
  for (const round of rounds) {
    if (![round.runId, version].every(value => value && /^[\w.-]{1,96}$/.test(value)) ||
      !round.grant || !/^[\x21-\x7e]{24,4096}$/.test(round.grant) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(round.instance)) {
      throw Error('測試參數不符');
    }
  }
  if (raw !== undefined) {
    const queue = parsePrewarmQueue(raw);
    if (queue.length !== rounds.length || queue.some((item, index) => {
      const round = rounds[index];
      return item.runId !== round.runId || item.origin !== round.origin.origin || item.instance !== round.instance ||
        item.version !== version || item.databaseTarget !== 'daily';
    })) throw Error('預熱清單與測試接續參數不符');
  }
  return { rounds, policy };
}

/** 每輪獨立監聽與計數，送畢停止回執並關閉所有連線後才交回接續指示。 */
async function serveRound(round, signal) {
  const { origin } = round;
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5000 });
  let stopping = false;
  let requested;
  /** 只採用第一個停止原因，逾時與訊號皆不接續。 */
  function stop(nextRunId) {
    if (stopping) return;
    stopping = true;
    requested = nextRunId;
    // finish 只保證資料交給作業系統。先正常送完停止回執，僅強制結束逾期的連線。
    const deadline = setTimeout(() => server.closeAllConnections(), 2000);
    deadline.unref();
    server.close(() => clearTimeout(deadline));
  }
  const cancel = () => stop();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const handle = createHandler({ ...round, stop });
    server.on('request', (req, res) => {
      if (stopping) return res.writeHead(503, { Connection: 'close' }).end();
      handle(req, res).catch(error => {
        if (res.headersSent) return res.destroy();
        const invalid = error instanceof SyntaxError || error instanceof RangeError || error.message === 'DT_INVALID';
        const conflict = ['DT_REQUEST_REUSED', 'DT_CONFLICT'].includes(error.message);
        res.writeHead(invalid ? 400 : conflict ? 409 : 500, { 'Content-Type': 'application/json' }).end('{}');
      });
    });
    await new Promise((done, fail) => {
      if (round.onReady) server.once('listening', round.onReady);
      server.once('error', fail).once('close', done).listen(Number(origin.port), origin.hostname);
    });
    return requested;
  } finally {
    signal.removeEventListener('abort', cancel);
    stop();
  }
}

/** 預讀與首輪 PostgreSQL 並行。只共用本次建置的靜態檔，十五分鐘期限涵蓋兩輪與清理。 */
export async function runPilot(env, { harness, loadPage = dailyPage, loadAsset, serve = serveRound } = {}) {
  const { rounds, policy } = pilotRounds(env);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  const timeout = setTimeout(cancel, 15 * 60_000);
  let assets;
  try {
    const [html, databaseHarness] = await Promise.all([loadPage(), harness ?? loadPilotHarness()]);
    if (typeof html !== 'string') throw Error('測試匯出內容不符');
    assets = warmAssets(html, loadAsset);
    await runEnvironmentQueue(rounds, {
      signal: controller.signal, policy,
      prepare: (round, prewarmed) => openPilotCluster(databaseHarness, prewarmed),
      activate: cluster => cluster.database(),
      async serve(round, db, onReady, signal) {
        const files = await assets;
        if (!signal.aborted) return serve({ ...round, db, html, assets: files, onReady }, signal);
      },
    });
  } finally {
    clearTimeout(timeout);
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
    await assets;
  }
}

if (import.meta.main) {
  // 僅在獨立服務宿主啟用，須早於首次載入 DailyTask 的 embedded-postgres。
  if (process.platform === 'win32') await import('../../skills/bdd-local-test/scripts/lib/windows-background-entry.mjs');
  runPilot(process.env).catch(() => {
    console.error('DailyTask 本機驗證服務啟動或清理失敗');
    process.exitCode = 1;
  });
}
