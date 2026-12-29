import fs from 'node:fs';
import path from 'node:path';
import { createApi } from '../api.mjs';
import { assertNoCredentials, isValidToken } from './api-helpers.mjs';
import { parseEvidence } from './assessment-input.mjs';
import { fixtureBatch, validateFixtureRequests } from './fixture-batch.mjs';
import { assertSlotIp } from './routing.mjs';
import { hash } from './run-registry.mjs';
import { checkKeys } from './run-profile.mjs';

/** 專案、角色、業務鍵與回執限用測試代碼，禁止加入自由文字。 */
const code = value => typeof value === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,95}$/.test(value);

/** 只允許同一工作樹隔離槽，並將憑證固定在專用的測資 API。 */
function validateScope({ project, scope, requests }) {
  checkKeys(scope, ['environment', 'databaseTarget', 'url', 'api', 'tenant', 'role', 'account', 'dataScope', 'writeAuthorized']);
  const { environment, databaseTarget, tenant, role, account, dataScope, writeAuthorized } = scope;
  if (![project, environment, databaseTarget, tenant, role, account].every(code) ||
      !Array.isArray(dataScope) || !dataScope.length || !dataScope.every(code) || new Set(dataScope).size !== dataScope.length ||
      (writeAuthorized !== undefined && typeof writeAuthorized !== 'boolean')) throw Error('測資範圍不符');
  const base = new URL(scope.api);
  const ui = new URL(scope.url);
  assertSlotIp(base.hostname);
  if (base.protocol !== 'http:' || !base.port || scope.api !== base.origin + '/fixtures/' ||
      ui.hostname !== base.hostname || !['http:', 'https:'].includes(ui.protocol) || ui.origin + '/' !== scope.url) {
    throw Error('測資服務限同一隔離槽');
  }
  const { queries } = validateFixtureRequests(requests, scope);
  for (const item of queries.values()) {
    if (!Object.values(item).every(code)) throw Error('測資需求須為短代碼');
  }
  return { base, count: queries.size };
}

/** 有登記的寫入必須交由既有 claim、begin-write 和 resolve-write 流程處理。 */
function checkPreparationOwner(dir) {
  if (!dir || process.env.BDD_HANDOFF_DIR || fs.lstatSync(path.join(dir, 'run-state.json'), { throwIfNoEntry: false })) {
    throw Error('僅限尚未交接的前置測資 owner 補建，已派工寫入須走 begin-write');
  }
}

/** 先排他建立本輪寫入意圖，遇到失聯或重新執行都不能再次送出同一鍵。 */
function reserve(dir, scope, item) {
  checkPreparationOwner(dir);
  const key = hash(JSON.stringify([scope.databaseTarget, scope.tenant, item.type, item.resourceId, item.alias]));
  const file = path.join(dir, 'fixture-attempt-' + key + '.json');
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify({ version: 1, key, at: new Date().toISOString() }));
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  return key;
}

/** 僅在核對獨立指定的服務來源後使用記憶體中的憑證，回應不寫檔。 */
async function execute(spec, base, dir, allowCreate) {
  const { scope } = spec;
  const token = process.env.BDD_FIXTURE_TOKEN;
  if (!isValidToken(token) || process.env.BDD_FIXTURE_ORIGIN !== base.origin) {
    return { status: 'blocked', reason: 'fixture-identity' };
  }
  const api = createApi({ ip: base.hostname });
  const counts = {};
  /** 限定固定端點及成功碼，重導、權限錯誤與不明回應均不得視為缺資料。 */
  async function request(endpoint, payload, key) {
    const headers = { Authorization: 'Bearer ' + token };
    if (key) headers['Idempotency-Key'] = key;
    const reply = await api.call('none', payload ? 'POST' : 'GET', base.href + endpoint, payload, headers);
    if (reply.status !== (key ? 201 : 200)) throw Error('測資服務回應不符');
    const data = parseEvidence(Buffer.from(reply.raw));
    assertNoCredentials(data);
    return data;
  }
  const prepare = fixtureBatch((_phase, task) => task(), counts);
  try {
    const rows = await prepare({
      ...spec,
      authenticate: () => request('session'),
      readMany: items => request('lookup', { items }),
      createOne: allowCreate ? (item, missingEvidence) =>
        request('create', { item, missingEvidence }, reserve(dir, scope, item)) : undefined,
    });
    return { status: 'passed', rows, counts };
  } catch (error) {
    if (error.missing) return { status: 'blocked', reason: 'missing', missing: error.missing, counts };
    if (error.attempted?.length) return { status: 'blocked', reason: 'verify-write',
      attempted: error.attempted, checked: error.checked, counts };
    return { status: 'blocked', reason: 'fixture-verification', counts };
  } finally { api.closeConnections(); }
}

/** 建立可預覽的測資工作，補建須同時取得清單、命令列與實際登入者的授權。 */
export function planFixtureBatch(spec, { dir, allowCreate }) {
  checkKeys(spec, ['project', 'scope', 'requests']);
  const { base, count } = validateScope(spec);
  if (allowCreate && spec.scope.writeAuthorized !== true) throw Error('清單未授權補建');
  if (allowCreate) checkPreparationOwner(dir);
  return {
    summary: { target: base.origin, role: spec.scope.role, requests: spec.requests.length, unique: count, allowCreate },
    execute: () => execute(spec, base, dir, allowCreate),
  };
}
