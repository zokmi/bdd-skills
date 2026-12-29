import { createApi } from '../api.mjs';
import { assertNoCredentials, assertRoleName, isValidToken } from './api-helpers.mjs';
import { assertSlotIp } from './routing.mjs';
import { bindApiClaim } from './api-write-claim.mjs';
import { executeWrites, validWritePath } from './api-write-batch.mjs';
import { hash } from './run-registry.mjs';

/** 只接受契約明列的物件欄位，錯誤不得夾帶外部輸入。 */
function hasOnlyFields(value, names) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(name => names.includes(name));
}

/** 僅接受標準的 slot 來源，排除替代 IP 寫法、帳密、路徑與無效埠。 */
function targetIp(target) {
  if (typeof target !== 'string' || !URL.canParse(target)) throw Error('API target 須為 slot 來源');
  const url = new URL(target);
  if (!['http:', 'https:'].includes(url.protocol) || url.origin !== target || url.port === '0') {
    throw Error('API target 須為標準的 HTTP(S) slot 來源');
  }
  return assertSlotIp(url.hostname);
}

/** 只比較 JSON 純量，檢查欄位名與預期值後複製路徑，避免預覽後被改寫。 */
function planAssertion(assertion) {
  if (!hasOnlyFields(assertion, ['path', 'equals'])) throw Error('JSON 斷言格式錯誤');
  const { path, equals } = assertion;
  if (!Array.isArray(path) || !path.every(key => typeof key === 'string' && key.length) ||
      !(equals === null || typeof equals === 'boolean' || typeof equals === 'string' || Number.isFinite(equals))) {
    throw Error('JSON 斷言須使用字串陣列路徑及純量預期值');
  }
  for (const key of path) assertNoCredentials({ [key]: true });
  assertNoCredentials(assertion);
  return { path: [...path], equals };
}

/** 讀寫共用欄位檢查，拒絕透過參數變更方法、身分或憑證。 */
function checkParameter(name) {
  const key = name.replace(/[._-]/g, '');
  assertNoCredentials({ [key]: true });
  const identity = /(?:role|account|subject|tenant|user|identity|principal|impersonate)(?:id|name|key|s)?$/i;
  if (identity.test(key) || /^(?:(?:x?http)?method(?:override)?|auth|session(?:id)?|accesskey|signature|credential|uid|sub|actas)$/i.test(key)) {
    throw Error('禁止改寫方法或使用身分參數');
  }
}

/** 固定使用 GET，阻擋來源、路徑及查詢欄位的覆寫，先驗完全部斷言。 */
function planRequest(target, request, index) {
  const label = 'API 第 ' + (index + 1) + ' 項';
  if (!hasOnlyFields(request, ['path', 'status', 'json'])) throw Error(label + ' 格式錯誤');
  const { path, status, json } = request;
  if (typeof path !== 'string' || !/^\/(?!\/)[\w./~-]*(?:\?[\w.-]+=[\w.~-]*(?:&[\w.-]+=[\w.~-]*)*)?$/.test(path) ||
      path.split('?')[0].split('/').some(part => part === '.' || part === '..')) {
    throw Error(label + ' 須使用同一目標的絕對路徑');
  }
  if (!Number.isInteger(status) || status < 200 || status >= 600 || (status >= 300 && status < 400)) {
    throw Error(label + ' 須提供 2xx、4xx 或 5xx 狀態碼');
  }
  if (json !== undefined && (!Array.isArray(json) || !json.length)) throw Error(label + ' 的 json 須為非空陣列');
  const url = new URL(target + path);
  if (url.origin !== target || url.href !== target + path) throw Error(label + ' 目標或路徑不符');
  try {
    assertNoCredentials(path);
    for (const name of url.searchParams.keys()) checkParameter(name);
    return { address: url.href, status, json: json?.map(planAssertion) };
  } catch {
    throw Error(label + ' 含禁止的查詢參數、疑似憑證或無效的 JSON 斷言');
  }
}

/** 寫入範圍和業務鍵限用短代碼，鍵必須可直接組成一段回查路徑。 */
function code(value) {
  return typeof value === 'string' && /^[\w-][\w.-]{0,95}$/.test(value);
}

/** 僅允許一般 JSON 欄位，逐層檢查巢狀物件與陣列，阻擋方法或擁有者覆寫。 */
function checkBody(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return;
  if (Array.isArray(value)) return value.forEach(checkBody);
  if (typeof value !== 'object') throw Error('無效的 JSON 值');
  for (const [name, child] of Object.entries(value)) {
    checkParameter(name);
    const normalized = name.replace(/[_-]/g, '').toLowerCase();
    if (!/^[a-zA-Z][\w-]*$/.test(name) || (normalized === 'key' && name !== 'key') ||
        /^(?:owner(?:id|name|key)?|constructor|prototype|idempotencykey|databasetarget|writeauthorized)$/.test(normalized)) {
      throw Error('禁止的寫入欄位');
    }
    checkBody(child);
  }
}

/** 鎖定新增和回查使用同一鍵，操作鍵排除輪次、執行權及可變的請求內容。 */
function planWrite({ target, write }, item, index, seen) {
  try {
    if (!hasOnlyFields(item, ['method', 'path', 'key', 'body', 'status', 'verify'])) throw Error();
    const { key, path, body, method, status, verify } = item;
    if (method !== 'POST' || status !== 201 || !validWritePath(path) || !code(key) || seen.has(key) ||
        !body || !Object.hasOwn(body, 'key') || body.key !== key || verify?.path !== path + '/' + key ||
        verify.status !== 200) throw Error();
    checkBody(body);
    assertNoCredentials(body);
    const lookup = planRequest(target, verify, index);
    const keys = lookup.json?.filter(assertion => assertion.path.length === 1 && assertion.path[0] === 'key');
    if (keys?.length !== 1 || keys[0].equals !== key) throw Error();
    seen.add(key);
    const operation = hash(JSON.stringify([write.databaseTarget, write.tenant, write.resource, key]));
    return { key, path, body, operation, verify: lookup };
  } catch {
    throw Error('API 第 ' + (index + 1) + ' 項寫入規格、業務鍵或回查不符');
  }
}

/** 授權參數與整份規格通過後才繫結獨占執行權。預覽不連線也不登記寫入。 */
function planWrites(spec, options, ip, bind) {
  const { target, role, write } = spec;
  const { runId, dir, allowWrite } = options;
  const fields = ['group', 'claimId', 'tenant', 'subject', 'databaseTarget', 'resource'];
  if (allowWrite !== true || !code(runId) || typeof dir !== 'string' || !dir.trim() || role === 'none' ||
      !hasOnlyFields(write, fields) || !fields.every(field => code(write[field]))) {
    throw Error('API 寫入需具名角色、有效執行權、--dir 與 --allow-write');
  }
  const seen = new Set();
  const requests = spec.requests.map((item, index) => planWrite(spec, item, index, seen));
  const claim = bind(options, spec);
  return {
    summary: { target, role, method: 'POST', count: requests.length },
    execute: () => executeWrites({ target, role, write, runId, ip, requests, claim, evaluate }),
  };
}

/** 先確認規格後回傳去敏預覽，執行時僅使用這份已驗證的快照。 */
export function planApiBatch(spec, options = {}, bind = bindApiClaim) {
  if (!hasOnlyFields(spec, ['target', 'role', 'requests', 'write']) || !Array.isArray(spec.requests) || !spec.requests.length) {
    throw Error('API 批次須指定 target、role 及非空 requests 陣列');
  }
  const { target, role } = spec;
  const ip = targetIp(target);
  assertRoleName(role);
  if (Object.hasOwn(spec, 'write')) return planWrites(structuredClone(spec), options, ip, bind);
  if (options.allowWrite) throw Error('唯讀 API 批次不得指定 --allow-write');
  const requests = spec.requests.map((request, index) => planRequest(target, request, index));
  return {
    summary: { target, role, method: 'GET', count: requests.length },
    execute: () => executeBatch(ip, target, role, requests),
  };
}

/** 只沿 JSON 本身的鍵或陣列索引比對，缺值與明確的 null 分開判定。 */
function matches(value, { path, equals }) {
  for (const key of path) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key) ||
        (Array.isArray(value) && key === 'length')) return false;
    value = value[key];
  }
  return value === equals;
}

/** 不回傳原文、位置或欄位值，僅指出第一個失敗的斷言。 */
function evaluate(request, { status, body }) {
  if (status >= 300 && status < 400) return { status: 'blocked', reason: 'redirect' };
  if (status !== request.status) return { status: 'failed', reason: 'status-mismatch' };
  if (request.json) {
    const assertionIndex = request.json.findIndex(assertion => !matches(body, assertion));
    if (assertionIndex !== -1) return { status: 'failed', reason: 'json-mismatch', assertionIndex };
  }
  return { status: 'passed' };
}

/** 區分 API 用戶端保留的純文字與合法 JSON 字串，連線錯誤不洩漏底層訊息。 */
async function runRequest(api, role, headers, request) {
  let response;
  try {
    response = await api.call(role, 'GET', request.address, undefined, headers);
  } catch {
    return { status: 'blocked', reason: 'request-error' };
  }
  const httpStatus = response.status;
  if (request.json && httpStatus === request.status && typeof response.body === 'string' && response.body === response.raw) {
    return { httpStatus, status: 'failed', reason: 'invalid-json' };
  }
  return { httpStatus, ...evaluate(request, response) };
}

/** 同批重用連線，身分只取自綁定目標及角色的執行環境，不寫登入快取或回應檔。 */
async function executeBatch(ip, target, role, requests) {
  const results = requests.map((_, index) => ({ index, status: 'not-run' }));
  const headers = {};
  if (role !== 'none') {
    const { BDD_API_ORIGIN, BDD_API_ROLE, BDD_API_TOKEN } = process.env;
    if (BDD_API_ORIGIN !== target || BDD_API_ROLE !== role || !isValidToken(BDD_API_TOKEN)) {
      return { status: 'blocked', reason: 'auth-unavailable', results };
    }
    headers.Authorization = 'Bearer ' + BDD_API_TOKEN;
  }
  const api = createApi({ ip });
  try {
    for (const [index, request] of requests.entries()) {
      const start = performance.now();
      const result = await runRequest(api, role, headers, request);
      results[index] = { index, ...result, elapsedMs: performance.now() - start };
      if (result.status !== 'passed') return { status: result.status, reason: result.reason, results };
    }
    return { status: 'passed', results };
  } finally {
    api.closeConnections();
  }
}
