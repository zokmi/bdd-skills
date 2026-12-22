import { digest, maxAge, withProject } from './fixture-memory-store.mjs';

/** 限制可識別資料的型別，拒絕空白、控制字元及完整回應物件。 */
function label(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 &&
    value === value.trim() && !/[\x00-\x1f]/.test(value);
}

/** 網址只接受 HTTPS 或本機回圈 HTTP，不保存查詢參數或內嵌身分。 */
function endpoint(value) {
  const url = new URL(value);
  const local = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol === 'https:' || local && url.protocol === 'http:')) throw new Error();
  return url;
}

/** 以核准派工的完整資料範圍比對實際登入者，不容許部分相交。 */
function resources(values) {
  if (!Array.isArray(values) || !values.length || !values.every(label) ||
      new Set(values).size !== values.length) throw new Error();
  return [...values].sort();
}

/** 以專案、環境及實際使用者建立索引分區，別名不能代替登入主體。 */
export function scopeDigest(project, scope, session) {
  const { environment, databaseTarget, tenant, role, account } = scope;
  const dataScope = resources(scope.dataScope);
  if (![project, environment, databaseTarget, tenant, role, account, session?.subject].every(label) ||
      session.authorized !== true || session.account !== account || session.tenant !== tenant || session.role !== role ||
      JSON.stringify(resources(session.dataScope)) !== JSON.stringify(dataScope)) throw new Error();
  return digest(['bdd-fixture-v1', project, endpoint(scope.url).origin, endpoint(scope.api).href, environment,
    databaseTarget, tenant, role, account, session.subject, dataScope]);
}

/** 每個資源的測試別名只對應一個索引位置，另行核實歸屬與狀態。 */
function validQuery(query, options) {
  return [query?.resourceId, query?.alias, query?.type, query?.owner, query?.requiredState].every(label) &&
    options.dataScope.includes(query.resourceId);
}

/** 只接受最終盤點後，專案確認保留且能穩定跨輪共用的主檔。 */
export function eligibleFixture(item, options) {
  return validQuery(item, options) && label(item.id) && item.tenant === options.tenant &&
    item.target === options.databaseTarget && item.decision === 'keep' && item.reusable === true &&
    ['created', 'existing'].includes(item.origin) && item.state === 'ready';
}

/** 本輪唯讀查回必須完整，不能把未授權、漏回或舊狀態視為可用。 */
export function currentFixture(actual, item, session) {
  return actual?.visible === true && actual.authorized === true && actual.id === item.id &&
    label(item.resourceId) && actual.resourceId === item.resourceId && label(item.target) && actual.target === item.target &&
    actual.type === item.type && actual.tenant === session.tenant && actual.role === session.role &&
    actual.subject === session.subject && actual.owner === item.owner && actual.state === item.requiredState;
}

/** 即使專案回呼含敏感例外，也只回傳本機狀態與安全計數。 */
async function safe(operation) {
  let result;
  try { result = await operation(); }
  catch { result = { status: 'unavailable' }; }
  return { ...result, grantsProof: false, productApproved: false };
}

/** 專案可縮短期限，查回不會重設原始查證時間。 */
function fresh(entry, now, ttl = maxAge) {
  return entry.checked <= now && now < Math.min(entry.expires, entry.checked + ttl);
}

/** 確認查回期間身分沒有改變，拒絕或逾時一律停止重用。 */
async function verify(options, item, project, scope, session) {
  try {
    const actual = await options.read({ type: item.type, resourceId: item.resourceId, id: item.id });
    return currentFixture(actual, item, session) && scopeDigest(project, options, await options.session()) === scope;
  } catch { return false; }
}

/** 在同一把專案鎖內查回、淘汰及交付，避免清理與另一輪更新交錯。 */
async function transact(store, options, action, request, consume, preflight) {
  const session = await options.session();
  if (scopeDigest('preflight', options, session) !== preflight) return { status: 'unavailable' };
  const scope = scopeDigest(store.project, options, session);
  const index = store.index(scope);
  if (action === 'forget') {
    index.save([]);
    return { status: 'forgotten' };
  }
  const ttl = options.ttlMs ?? maxAge;
  if (!Number.isSafeInteger(ttl) || ttl <= 0 || ttl > maxAge || !validQuery(request, options)) throw new Error();
  const key = digest([request.resourceId, request.type, request.alias]);
  const owner = digest(request.owner);
  const state = digest(request.requiredState);
  const entries = index.read();
  const now = Date.now();
  if (action !== 'invalidate' && entries.some(entry => entry.checked > now)) return { status: 'unavailable' };
  const cached = entries.find(entry => entry.key === key && fresh(entry, now, ttl));
  const other = entries.filter(entry => entry.key !== key && entry.expires > now);
  /** 只淘汰指定別名或已失效資料，絕不操作產品。 */
  function discard(status) {
    if (other.length !== entries.length) index.save(other);
    return { status };
  }
  if (action === 'invalidate') return discard('invalidated');
  if (action === 'remember') {
    if (!eligibleFixture(request, options) || !await verify(options, request, store.project, scope, session)) {
      return discard('invalidated');
    }
    const checked = Date.now();
    index.save([...other, { key, owner, state, id: request.id, origin: request.origin, checked, expires: checked + ttl }]);
    return { status: 'saved' };
  }
  if (!cached) return discard('miss');
  if (cached.owner !== owner || cached.state !== state ||
      !await verify(options, { ...request, id: cached.id, target: options.databaseTarget }, store.project, scope, session) ||
      !fresh(cached, Date.now(), ttl)) return discard('invalidated');
  if (typeof consume !== 'function') throw new Error();
  try { await consume(cached.id); }
  catch { return { status: 'operation-failed' }; }
  return { status: 'reused' };
}

/**
 * 將授權的專案登入、唯讀查回與本機快取串接，預設停用。
 * @param {object} options 已核實的派工範圍、專案政策、session 與 read 介面。
 * @returns {object} 僅透過 reuse 的受控回呼交付查證後的實體 ID。
 */
export function fixtureMemory(options) {
  /** 不可用時由呼叫方回到原本的當輪查補流程，不產生任何明文替代品。 */
  function run(action, request, consume) {
    return safe(async () => {
      if (options?.enabled !== true) return { status: 'disabled' };
      const scope = { ...options, dataScope: resources(options.dataScope) };
      const item = { ...request };
      const preflight = scopeDigest('preflight', scope, await scope.session());
      return withProject(scope.repo, store => transact(store, scope, action, item, consume, preflight));
    });
  }
  return {
    /** 最終保留後查回並更新索引。 */
    remember: item => run('remember', item),
    /** 在本輪確認前置與權限後交付 ID。 */
    reuse: (query, consume) => run('reuse', query, consume),
    /** 資料清理、回滾或決策變更時移除單一別名。 */
    invalidate: query => run('invalidate', query),
    /** 忘記目前登入身分與環境的分區。 */
    forget: () => run('forget'),
  };
}

/** 只管理選定專案的本機索引，狀態查詢不解密或延長期限。 */
export function manageFixtureMemory(action, repo) {
  return safe(() => withProject(repo, ({ scopes, index }) => {
    const names = scopes();
    if (action === 'status') return { status: 'available', scopes: names.length };
    if (!['prune', 'forget-project'].includes(action)) throw new Error();
    let removed = 0, skipped = 0;
    for (const name of names) {
      try {
        const file = index(name);
        if (action === 'forget-project') {
          file.save([]);
          removed++;
        } else {
          const entries = file.read();
          const live = entries.filter(entry => entry.expires > Date.now());
          if (live.length !== entries.length) file.save(live);
          removed += entries.length - live.length;
        }
      } catch { skipped++; }
    }
    return { status: skipped ? 'partial' : 'ok', removed, skipped };
  }));
}

/** CLI 不接收也不輸出帳號、別名、測資值、檔案位置或解密材料。 */
export async function fixtureMemoryCommand(args) {
  if (args.length !== 1 || !['status', 'prune', 'forget-project'].includes(args[0])) {
    throw new Error('fixture-memory 僅支援 status、prune、forget-project');
  }
  const result = await manageFixtureMemory(args[0], process.cwd());
  console.log(JSON.stringify(result));
  return ['ok', 'available'].includes(result.status) ? 0 : 1;
}
