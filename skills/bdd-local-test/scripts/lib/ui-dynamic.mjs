import { request } from 'node:http';
import { parseEvidence } from './assessment-input.mjs';
import { validCode } from './run-handoff.mjs';
import { validateUiBatches } from './ui-batch.mjs';

const simple = /^[.#]?[A-Za-z_][\w-]*(?:[.#][A-Za-z_][\w-]*)*$/;
const uuid = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;

/** 僅接受規範化的絕對唯讀路徑，禁止重複、保留端點及查詢。 */
function checkPaths(paths) {
  if (!Array.isArray(paths) || paths.length > 32 || new Set(paths).size !== paths.length ||
      paths.some(path => typeof path !== 'string' || path.length > 256 || /^\/_bdd(?:\/|$)/i.test(path) ||
        !/^\/[\w-]+(?:\/[\w-]+)*$/.test(path))) throw Error();
}

/** 文件須是目前來源下的絕對路徑，禁止空白分段、點段、編碼繞道與登入端點。 */
function checkDocument(origin, path) {
  if (typeof path !== 'string' || origin.length + path.length > 512 || /^\/_bdd(?:\/|$)/i.test(path) ||
      !/^\/(?:[\w.-]+\/)*[\w.-]*$/.test(path) || new URL(origin + path).pathname !== path) throw Error();
}

/** 沿用匿名批次的結構驗證，動態操作限固定語法及非空文字。 */
export function validateDynamic(spec, target, runId) {
  const { batches, ...expected } = spec;
  const { auth } = expected;
  checkDocument(target.origin, target.pathname);
  if (target.hostname === '127.0.0.1' ||
      !auth || Object.keys(auth).length !== 4 || ![auth.role, auth.subject].every(validCode) ||
      auth.role === 'anonymous' || typeof auth.ready !== 'string' || auth.ready.length > 256 ||
      !simple.test(auth.ready)) throw Error();
  checkPaths(auth.readPaths);
  const normalized = structuredClone(batches);
  for (const [index, batch] of normalized.entries()) {
    if (Object.hasOwn(batch, 'visit')) {
      if (!index) throw Error();
      checkDocument(target.origin, batch.visit);
      delete batch.visit;
    }
    let needsConfirmation = false;
    for (const step of batch.steps) {
      if (step.action === 'click') {
        if (needsConfirmation) throw Error();
        needsConfirmation = true;
      } else if (['visible', 'text', 'contains'].includes(step.action)) needsConfirmation = false;
      if (step.action === 'contains') {
        if (typeof step.expected !== 'string' || !step.expected.trim()) throw Error();
        step.action = 'text';
      }
      if (step.action === 'click' ? !/^button[.#][A-Za-z_][\w-]*$/.test(step.selector) :
          !simple.test(step.selector)) throw Error();
    }
    if (needsConfirmation) throw Error();
  }
  validateUiBatches(normalized);
  dynamicCommands({ ...expected, runId }, batches);
}

/** 比對獨立設定的實際授權範圍。憑證僅留在宿主閉包，不傳入工作端。 */
export function dynamicGrant({ url, auth, tenant, version, runId }) {
  const { origin } = new URL(url);
  const { BDD_UI_TOKEN: token, BDD_UI_READ_PATHS: paths } = process.env;
  let allowed;
  try {
    allowed = JSON.parse(paths);
    checkPaths(allowed);
  } catch { throw Error('UI 唯讀路徑授權格式不符'); }
  if (!token || !/^[\x21-\x7e]{1,4096}$/.test(token) || origin !== process.env.BDD_UI_ORIGIN ||
      tenant !== process.env.BDD_UI_TENANT || auth.role !== process.env.BDD_UI_ROLE ||
      auth.subject !== process.env.BDD_UI_SUBJECT || auth.readPaths.some(path => !allowed.includes(path))) throw Error();
  const expected = { runId, version, tenant, role: auth.role, subject: auth.subject };
  /** 一次性提交空白工作階段的公開挑戰碼，拒絕重導與身分漂移。 */
  return async challenge => {
    if (typeof challenge !== 'string' || !uuid.test(challenge)) throw Error();
    const response = await new Promise((resolve, reject) => {
      const req = request(origin + '/_bdd/authorize', {
        method: 'POST', agent: false, signal: AbortSignal.timeout(5000),
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      }, resolve);
      req.on('error', reject);
      req.end(JSON.stringify({ challenge }));
    });
    try {
      if (response.statusCode !== 200 || 'location' in response.headers || 'set-cookie' in response.headers ||
          !/^application\/json(?:;|$)/i.test(response.headers['content-type'])) throw Error();
      let size = 0;
      const chunks = [];
      for await (const chunk of response) {
        size += chunk.length;
        if (size > 4096) throw Error();
        chunks.push(chunk);
      }
      const actual = parseEvidence(Buffer.concat(chunks));
      if (Object.keys(actual).length !== Object.keys(expected).length ||
          Object.entries(expected).some(([key, value]) => actual[key] !== value)) throw Error();
    } finally { response.destroy(); }
  };
}

/** 只在具名 CLI 的 Node 端持有 Cookie 與檢查函式。受測網頁與清單均不能指定執行程式。 */
async function bootstrap(page, target, origin) {
  const context = page.context();
  const { auth, version, runId, tenant } = target;
  const { role, subject, ready, readPaths } = auth;
  const expected = { runId, version, tenant, role, subject };
  const endpoint = origin + '/_bdd/session';
  const options = { maxRedirects: 0, maxRetries: 0, timeout: 5000 };
  if (page.url() !== 'about:blank' || context.pages().length !== 1 || (await context.cookies()).length) throw Error();
  let blocked = false;
  let url = 'about:blank';
  let next;
  let pending = 0;
  let reads = 0;
  /** 只透過共用 Cookie 的請求端點核對登入，不跟隨重新導向。 */
  async function session(initial = false, timeout = options.timeout) {
    const response = await context.request.get(endpoint, { ...options, timeout });
    const headers = response.headers();
    if (response.status() !== 200 || response.url() !== endpoint || 'location' in headers ||
        (!initial && 'set-cookie' in headers) ||
        !/^application\/json(?:;|$)/i.test(headers['content-type'])) throw Error();
    const raw = await response.text();
    if (raw.length > 4096) throw Error();
    const data = JSON.parse(raw);
    // 契約只含平坦字串欄位，字串外的冒號數必須與解析後鍵數一致，防止重複鍵覆蓋。
    const fields = initial ? 1 : Object.keys(expected).length;
    if (Object.keys(data).length !== fields || Object.values(data).some(value => typeof value !== 'string') ||
        raw.replace(/"(?:[^"\\]|\\.)*"/g, '').split(':').length !== fields + 1) throw Error();
    return data;
  }
  const { challenge } = await session(true);
  const cookies = await context.cookies(target.url);
  if (cookies.length !== 1 || !cookies[0].httpOnly || !cookies[0].value) throw Error();
  /** 確認服務認得這個專屬的瀏覽器身分。 */
  async function verify() {
    // 畫面骨架可能已可見，但首屏或按鈕觸發的查詢仍在傳輸中。
    const deadline = Date.now() + 6000;
    while (!blocked) {
      while (pending && !blocked && Date.now() < deadline) await page.waitForTimeout(50);
      const remaining = deadline - Date.now();
      if (blocked || remaining <= 0) throw Error();
      const before = reads;
      const actual = await session(false, Math.min(options.timeout, remaining));
      const current = await context.cookies();
      if (Object.entries(expected).some(([key, value]) => actual[key] !== value) ||
          current.length !== 1 || !current[0].httpOnly || current[0].value !== cookies[0].value ||
          current[0].name !== cookies[0].name || blocked || page.frames().length !== 1 ||
          context.pages().length !== 1 || page.url() !== url || Date.now() >= deadline) throw Error();
      // 核對中才發出的唯讀查詢也必須完成。只重查身分，不重送授權、導覽或操作。
      if (!pending && reads === before) return;
    }
    throw Error();
  }
  /** 僅允許同源靜態資源及指定的唯讀 RPC。未核對的 GET 預載直接取消。 */
  async function intercept(route) {
    if (blocked) return route.abort();
    const req = route.request();
    const path = req.url().startsWith(origin + '/') ? req.url().slice(origin.length) : '';
    const method = req.method();
    const type = req.resourceType();
    const documentSeen = url !== 'about:blank';
    const main = req.url() === next && req.isNavigationRequest() && method === 'GET' &&
      req.frame() === page.mainFrame();
    const asset = documentSeen && method === 'GET' && ['script', 'stylesheet', 'font', 'image'].includes(type) &&
      /^\/(?!_bdd\/)(?:[\w./~-]|%5[bBdD])+\.(?:m?js|css|png|jpe?g|webp|svg|ico|gif|woff2?|ttf)(?:\?[\w.=&-]+)?$/i.test(path);
    const rpc = documentSeen && method === 'POST' && ['fetch', 'xhr'].includes(type) && readPaths.includes(path);
    if ((!main && !asset && !rpc) || req.redirectedFrom() ||
        Object.keys(req.headers()).some(key => /^(?:authorization|x-(?:http-)?method(?:-override)?|x-(?:original|rewrite)-url)$/i.test(key))) {
      if (method !== 'GET' || req.isNavigationRequest()) blocked = true;
      return route.abort();
    }
    if (main) {
      url = next;
      next = undefined;
    }
    if (rpc) { pending++; reads++; }
    try {
      const response = await route.fetch(options);
      const headers = response.headers();
      const status = response.status();
      if (response.url() !== req.url() || status >= 300 && status < 400 || 'location' in headers ||
          'set-cookie' in headers || 'refresh' in headers || /attachment/i.test(headers['content-disposition'])) throw Error();
      if (main) {
        if (status !== 200 || !/^text\/html(?:;|$)/i.test(headers['content-type']) ||
            headers['x-run'] !== runId || headers['x-build'] !== version || headers['x-role'] !== role ||
            headers['x-subject'] !== subject || headers['x-tenant'] !== tenant) throw Error();
        const policy = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
          "connect-src " + origin + "; object-src 'none'; frame-src 'none'; worker-src 'none'; " +
          "base-uri 'none'; form-action 'none'; img-src 'self' data:";
        headers['content-security-policy'] = [headers['content-security-policy'], policy].filter(Boolean).join(', ');
      }
      if (rpc && !response.ok()) throw Error();
      await route.fulfill({ response, headers });
    } catch {
      blocked = true;
      await route.fulfill({ status: 403, contentType: 'text/plain', body: 'blocked' }).catch(() => {});
    } finally { if (rpc) pending--; }
  }
  context.on('page', () => { blocked = true; });
  page.on('download', () => { blocked = true; });
  await context.routeWebSocket('**/*', socket => socket.close());
  await context.route('**/*', intercept);
  /** 從核准導覽至指定元素可見，逐份計時且每次取得新回應。 */
  async function navigate(destination) {
    if (url !== 'about:blank' && !await page.locator('css=' + ready).isVisible()) throw Error();
    const current = await context.cookies(destination);
    if (current.length !== 1 || current[0].value !== cookies[0].value || blocked) throw Error();
    next = destination;
    const started = Date.now();
    const response = await page.goto(destination, { waitUntil: 'domcontentloaded', timeout: 15000 });
    if (next || blocked || response?.status() !== 200 || response.url() !== destination ||
        page.url() !== destination) throw Error();
    await page.locator('css=' + ready).waitFor({ state: 'visible', timeout: 10000 });
    return Math.max(0, Date.now() - started);
  }
  /** 等點擊發起的查詢完成，再等瀏覽器呈現新資料。期間有新查詢就重新核對，絕不重點。 */
  async function afterClick() {
    const deadline = Date.now() + 6000;
    while (!blocked && Date.now() < deadline) {
      const before = reads;
      if (pending) { await page.waitForTimeout(50); continue; }
      await page.waitForFunction(() => new Promise(resolve => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
      }), undefined, { timeout: 2000 });
      if (!pending && before === reads) return;
    }
    throw Error();
  }
  /** 每次斷言都重新取值，避免在畫面骨架出現時過早比對。 */
  async function perform({ selector, action, expected }) {
    const locator = page.locator('css=' + selector);
    const timeout = 5000;
    if (action === 'click') {
      const button = locator.and(page.locator('css=button[type="button"]:not([form]):not([formaction]):not(form *)'));
      await button.click({ timeout });
      await afterClick();
      return;
    }
    await locator.waitFor({ state: action === 'hidden' ? 'hidden' : 'visible', timeout });
    if (action !== 'text' && action !== 'contains') return;
    const deadline = Date.now() + timeout;
    while (!blocked && Date.now() < deadline) {
      const text = (await locator.innerText({ timeout })).trim();
      if ((action === 'text' ? text === expected : text.includes(expected)) && await locator.isVisible()) return;
      await page.waitForTimeout(50);
    }
    throw Error();
  }
  /** 同一命令逐段核對，僅導覽段回傳文件耗時，遇首個失敗即停。 */
  page.bddSteps = async batches => {
    const results = [];
    for (const { id, visit, steps } of batches) {
      let phase = 'identity', documentMs;
      try {
        await verify();
        if (url === 'about:blank' || visit) {
          phase = 'document';
          documentMs = await navigate(visit ? origin + visit : target.url);
          phase = 'identity';
          await verify();
        }
        const rows = [];
        for (const step of steps) {
          if (blocked || page.url() !== url) throw Error();
          try {
            await perform(step);
            rows.push({ id: step.id, passed: true });
          } catch {
            rows.push({ id: step.id, passed: false });
            break;
          }
        }
        await verify();
        results.push({ id, rows, ...(documentMs !== undefined && { documentMs }) });
        if (!rows.at(-1).passed) break;
      } catch {
        results.push({ id, phase });
        break;
      }
    }
    return results;
  };
  return challenge;
}

/** 預覽及執行共用完整命令，按實際輪次與 JSON 跳脫後的長度保留 Windows 命令列餘量。 */
function dynamicCommands(target, batches) {
  const origin = JSON.stringify(new URL(target.url).origin);
  const start = 'async page => (' + bootstrap.toString() + ')(page,' + JSON.stringify(target) + ',' + origin + ')';
  const limit = 14000;
  if (start.length > limit) throw Error();
  /** 只用已驗證的區段資料組裝固定呼叫，保留原順序與欄位跳脫。 */
  const command = items => 'async page => page.bddSteps(' + JSON.stringify(items) + ')';
  const groups = [];
  for (let offset = 0; offset < batches.length;) {
    // 單次 CLI 有逾時上限，僅合併少量相鄰區段。
    const items = batches.slice(offset, offset + 4);
    let code = command(items);
    while (items.length > 1 && (code.length > limit || items.reduce((n, item) => n + item.steps.length, 0) > 4)) {
      items.pop();
      code = command(items);
    }
    if (code.length > limit) throw Error();
    // 每段保留原本的逾時額度，首次導覽及每次 visit 另計一份。
    const units = items.length + Number(offset === 0) + items.filter(item => item.visit).length;
    groups.push({ batches: items, code, units });
    offset += items.length;
  }
  return { start, groups };
}

/** 接受逐項、依序且完整的回執，只輸出原件所核准的步驟代碼及結論。 */
function receipt(batch, rows, session, last) {
  if (!Array.isArray(rows) || rows.length > batch.steps.length) throw Error();
  const steps = [];
  for (const [index, row] of rows.entries()) {
    if (row?.id !== batch.steps[index].id || typeof row.passed !== 'boolean' ||
        Object.keys(row).length !== 2 || (!row.passed && (!last || index !== rows.length - 1))) throw Error();
    steps.push({ id: row.id, passed: row.passed });
    if (!row.passed) throw Object.assign(Error(), { batchId: batch.id, stepId: row.id, steps });
  }
  if (steps.length !== batch.steps.length) throw Error();
  return { id: batch.id, steps, evidence: { type: 'dom', session, batchId: batch.id } };
}

/** 授權後才開啟業務頁。僅採納首次導覽或 visit 所回報的非負整數毫秒。 */
export async function runDynamic({ batches, target, open, setPhase, port }) {
  const commands = dynamicCommands(target, batches);
  const session = await open();
  const completed = [];
  let failure;
  /** 僅執行已核對的固定命令，解析具名 CLI 回執。 */
  async function run(code, units = 1) {
    return JSON.parse((await session.runCode(code, units)).result);
  }
  try {
    setPhase('session');
    const challenge = await run(commands.start);
    if (typeof challenge !== 'string' || !uuid.test(challenge)) throw Error();
    setPhase('authorization');
    const authorized = new Promise(resolve => port.once('message', resolve));
    port.postMessage({ challenge });
    if (await authorized !== true) throw Error();
    for (const group of commands.groups) {
      setPhase('identity');
      const results = await run(group.code, group.units);
      setPhase('receipt');
      if (!Array.isArray(results) || results.length > group.batches.length) throw Error();
      for (const [index, batch] of group.batches.entries()) {
        const result = results[index];
        if (result?.id !== batch.id) throw Error();
        const timed = Object.hasOwn(result, 'documentMs');
        if (Object.keys(result).length !== (timed ? 3 : 2)) throw Error();
        if (timed && (!Array.isArray(result.rows) || (completed.length && !batch.visit) ||
            !Number.isSafeInteger(result.documentMs) || result.documentMs < 0)) throw Error();
        if (result.phase === 'identity' || result.phase === 'document') {
          setPhase(result.phase);
          throw Error();
        }
        const item = receipt(batch, result.rows, session.name, index === results.length - 1);
        if (timed) item.evidence.documentMs = result.documentMs;
        completed.push(item);
      }
    }
  } catch (error) {
    failure = error instanceof Error ? error : Error('UI 執行中斷');
  }
  try { await session.close(); }
  catch (error) {
    const problem = new AggregateError(failure ? [failure, error] : [error]);
    if (failure?.stepId) {
      const { batchId, stepId, steps } = failure;
      Object.assign(problem, { batchId, stepId, steps });
    }
    failure = problem;
  }
  if (failure) throw Object.assign(failure, { completed });
  return completed;
}
