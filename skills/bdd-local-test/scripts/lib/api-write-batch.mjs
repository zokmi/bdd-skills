import { createApi } from '../api.mjs';
import { isValidToken } from './api-helpers.mjs';
import { parseEvidence } from './assessment-input.mjs';
import { hash } from './run-registry.mjs';

const scopeFields = ['databaseTarget', 'tenant', 'subject', 'resource'];

/** 拒絕回應或授權中重複的欄名，避免同份資料被不同元件解讀成不同身分。 */
function parseObject(raw) {
  const data = parseEvidence(Buffer.from(raw));
  if (data === null || typeof data !== 'object' || Array.isArray(data)) throw Error('回應格式不符');
  return data;
}

/** 實際連線前核對整批允許的來源、角色、範圍與精確端點。 */
function authorizedHeaders({ target, role, write, requests }) {
  const { BDD_API_ORIGIN, BDD_API_ROLE, BDD_API_TOKEN, BDD_API_WRITE_SCOPE } = process.env;
  if (target !== BDD_API_ORIGIN || role !== BDD_API_ROLE || !isValidToken(BDD_API_TOKEN)) return;
  const scope = parseObject(BDD_API_WRITE_SCOPE);
  if (Object.keys(scope).length !== scopeFields.length + 1 ||
      !scopeFields.every(field => scope[field] === write[field]) ||
      !Array.isArray(scope.paths) || !scope.paths.every(validWritePath) ||
      !requests.every(request => scope.paths.includes(request.path))) return;
  return { Authorization: 'Bearer ' + BDD_API_TOKEN };
}

/** 新增端點只接受固定路徑，各段都不能是相對路徑或查詢字串。 */
export function validWritePath(path) {
  return typeof path === 'string' && /^\/[\w~-][\w.~-]*(?:\/[\w~-][\w.~-]*)*$/.test(path) &&
    !/^\/_bdd(?:\/|$)/i.test(path);
}

/** 每次送出前從同一來源重新確認這個權杖的本輪寫入權。 */
async function confirmSession(api, headers, { role, target, runId, write }) {
  const response = await api.call(role, 'GET', target + '/_bdd/session', undefined, headers);
  if (response.status !== 200) return false;
  const session = parseObject(response.raw);
  return session.writeAuthorized === true && session.runId === runId && session.role === role &&
    scopeFields.every(field => session[field] === write[field]);
}

/** 取得本次登記後最多送一次。任何不確定的結果都交由既有待查流程處理。 */
async function writeOne(api, headers, batch, request) {
  const { role, target, claim } = batch;
  const { key, path, body, verify, operation } = request;
  const result = { status: 'blocked', reason: 'session-mismatch' };
  try {
    if (!await confirmSession(api, headers, batch)) return result;
    result.reason = 'begin-write';
    claim.begin(operation);
    result.pending = true;
    result.reason = 'write-receipt';
    const receipt = await api.call(role, 'POST', target + path, body, { ...headers, 'Idempotency-Key': operation });
    result.httpStatus = receipt.status;
    if (receipt.status !== 201 || parseObject(receipt.raw).key !== key) return result;

    result.reason = 'verify-write';
    const lookup = await api.call(role, 'GET', verify.address, undefined, headers);
    result.verifyStatus = lookup.status;
    if (lookup.status !== 200) return result;
    const data = parseObject(lookup.raw);
    const failure = batch.evaluate(verify, { status: lookup.status, body: data });
    if (failure.status !== 'passed') return { ...result, assertionIndex: failure.assertionIndex };

    result.reason = 'resolve-write';
    claim.commit(operation, { requestHash: hash(JSON.stringify(body)), verificationHash: hash(lookup.raw) });
    return { status: 'passed', httpStatus: receipt.status, verifyStatus: lookup.status };
  } catch {
    return result;
  }
}

/** 依序執行同一角色的寫入，遇到首項異常即停，日誌不包含原始回應或業務鍵。 */
export async function executeWrites(batch) {
  const results = batch.requests.map((_, index) => ({ index, status: 'not-run' }));
  let headers;
  try {
    headers = authorizedHeaders(batch);
  } catch { /* 缺少或無法判讀可信設定視為未授權。 */ }
  if (!headers) return { status: 'blocked', reason: 'auth-unavailable', results };
  const api = createApi({ ip: batch.ip });
  try {
    for (const [index, request] of batch.requests.entries()) {
      const start = performance.now();
      const result = await writeOne(api, headers, batch, request);
      results[index] = { index, ...result, elapsedMs: performance.now() - start };
      if (result.status !== 'passed') return { status: result.status, reason: result.reason, results };
    }
    return { status: 'passed', results };
  } finally {
    api.closeConnections();
  }
}
