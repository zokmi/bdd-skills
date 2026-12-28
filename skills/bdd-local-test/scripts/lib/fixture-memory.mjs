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
  if (session?.authorized !== true || session.revoked === true) throw new Error();
  return partition(project, scope, session);
}

/** 撤權時只核對分區身分，不以此授權讀取。 */
function partition(project, scope, session) {
  const { environment, databaseTarget, tenant, role, account } = scope;
  const dataScope = resources(scope.dataScope);
  if (![project, environment, databaseTarget, tenant, role, account, session?.subject].every(label) ||
      session.account !== account || session.tenant !== tenant || session.role !== role ||
      JSON.stringify(resources(session.dataScope)) !== JSON.stringify(dataScope)) throw new Error();
  return digest(['bdd-fixture-v1', project, endpoint(scope.url).origin, endpoint(scope.api).href, environment,
    databaseTarget, tenant, role, account, session.subject, dataScope]);
}

/** 每個資源的測試別名只對應一個索引位置，另行核實歸屬與狀態。 */
export function validQuery(query, options) {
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

/** 只認服務端已確認的撤權，登入失敗與無法判斷不構成刪除依據。 */
function revoked(session) {
  return session?.authorized === false && session.revoked === true;
}

/** 同一批次必須能從回應唯一對上每筆請求，不依賴資料庫排序。 */
function identity(row) {
  return digest([row.type, row.resourceId, row.id]);
}

/** 對整批主檔只查一次，單筆沿用原介面；查回例外或不完整皆不交付。 */
async function verify(options, items, session, batch) {
  try {
    const keys = items.map(({ type, resourceId, id }) => ({ type, resourceId, id }));
    const records = batch ? await options.readMany(keys) : [await options.read(keys[0])];
    if (!Array.isArray(records) || records.length !== items.length) return false;
    const byId = new Map(records.map(row => [identity(row), row]));
    return byId.size === items.length &&
      items.every(item => currentFixture(byId.get(identity(item)), item, session));
  } catch { return false; }
}

/** 僅在持鎖且已核實撤權分區後清除，不解密也不枚舉其他主體。 */
function clearRevoked(index) {
  index.save([]);
  return { status: 'revoked' };
}

/** 同一輪共用一次私有目錄檢查、鎖及索引，不跨輪保存已解密內容。 */
async function transact(store, options, action, requests, consume, preflight, batch) {
  const session = await options.session();
  if (partition('preflight', options, session) !== preflight.key) throw new Error();
  const scope = partition(store.project, options, session);
  const index = store.index(scope);
  if (revoked(session)) return clearRevoked(index);
  if (preflight.revoked || action === 'clearRevoked' || scopeDigest(store.project, options, session) !== scope) {
    throw new Error();
  }
  if (action === 'forget') {
    index.save([]);
    return { status: 'forgotten' };
  }
  const ttl = options.ttlMs ?? maxAge;
  if (!Number.isSafeInteger(ttl) || ttl <= 0 || ttl > maxAge) throw new Error();
  const keys = requests.map(item => digest([item.resourceId, item.type, item.alias]));
  const selected = new Set(keys);
  if (selected.size !== keys.length) throw new Error();
  const entries = index.read();
  const now = Date.now();
  if (action !== 'invalidate' && entries.some(entry => entry.checked > now)) return { status: 'unavailable' };
  const other = entries.filter(entry => !selected.has(entry.key) && entry.expires > now);
  /** 查回異常時只淘汰本批別名與過期項目，不交付部分結果。 */
  function discard(status) {
    if (other.length !== entries.length) index.save(other);
    return { status };
  }
  if (action === 'invalidate') return discard('invalidated');
  const saving = action === 'remember';
  const cached = new Map(entries.map(entry => [entry.key, entry]));
  const metadata = requests.map((item, i) => ({
    key: keys[i], owner: digest(item.owner), state: digest(item.requiredState),
  }));
  let items = requests;
  if (saving) {
    if (!items.every(item => eligibleFixture(item, options))) return discard('invalidated');
  } else {
    if (keys.some(key => !cached.has(key) || !fresh(cached.get(key), now, ttl))) {
      // 本輪縮短的期限只套用到指定別名，其他主檔沿用各自的到期時間。
      const live = entries.filter(entry => selected.has(entry.key) ? fresh(entry, now, ttl) : entry.expires > now);
      if (live.length !== entries.length) index.save(live);
      return { status: 'miss' };
    }
    if (metadata.some(({ key, owner, state }) => cached.get(key).owner !== owner ||
        cached.get(key).state !== state)) return discard('invalidated');
    items = requests.map((item, i) => ({ ...item, id: cached.get(keys[i]).id, target: options.databaseTarget }));
  }
  if (batch && typeof options.readMany !== 'function') throw new Error();
  if (new Set(items.map(identity)).size !== items.length) throw new Error();
  const verified = await verify(options, items, session, batch);
  const final = await options.session();
  if (partition(store.project, options, final) !== scope) throw new Error();
  if (revoked(final)) return clearRevoked(index);
  if (scopeDigest(store.project, options, final) !== scope) throw new Error();
  const checked = Date.now();
  if (!verified || checked < now) return discard('invalidated');
  if (saving) {
    index.save([...other, ...metadata.map((data, i) => ({ ...data, id: items[i].id,
      origin: items[i].origin, checked, expires: checked + ttl }))]);
    return { status: 'saved' };
  }
  if (!keys.every(key => fresh(cached.get(key), checked, ttl))) return discard('invalidated');
  if (typeof consume !== 'function') throw new Error();
  try { await consume(batch ? items.map(item => item.id) : items[0].id); }
  catch { return { status: 'operation-failed' }; }
  return { status: 'reused' };
}

/** 選用成本門檻以同一工作量的總耗時比較，沒有明確節省就走原查補。 */
function economical(cost) {
  if (cost === undefined) return true;
  return Number.isFinite(cost?.directMs) && Number.isFinite(cost.memoryMs) &&
    cost.memoryMs >= 0 && cost.directMs > cost.memoryMs;
}

/**
 * 將授權的專案登入、唯讀查回與本機快取串接，預設停用。
 * @param {object} options 已核實的派工範圍、專案政策、session、read、readMany 與選用的 cost。
 * @returns {object} 僅透過 reuse 或 reuseMany 的受控回呼交付查證後的實體 ID。
 */
export function fixtureMemory(options) {
  /** 不可用時由呼叫方回到原本的當輪查補流程，不產生任何明文替代品。 */
  function run(action, request, consume, batch = false) {
    return safe(async () => {
      if (options?.enabled !== true) return { status: 'disabled' };
      const active = action === 'remember' || action === 'reuse';
      if (active && !economical(options.cost)) return { status: 'disabled' };
      const scope = { ...options, dataScope: resources(options.dataScope) };
      const input = batch ? request : [request];
      if (!Array.isArray(input) || !input.length || input.length > 256) throw new Error();
      const items = Array.from(input, item => ({ ...item }));
      if ((active || action === 'invalidate') && !items.every(item => validQuery(item, scope))) throw new Error();
      const first = await scope.session();
      const key = revoked(first) ? partition('preflight', scope, first) : scopeDigest('preflight', scope, first);
      const preflight = { key, revoked: revoked(first) };
      return withProject(scope.repo, store => transact(store, scope, action, items, consume, preflight, batch));
    });
  }
  return {
    /** 最終保留後查回並更新索引。 */
    remember: item => run('remember', item),
    /** 在本輪確認前置與權限後交付 ID。 */
    reuse: (query, consume) => run('reuse', query, consume),
    /** 同一分區查回整批，全部符合才一次保存。 */
    rememberMany: items => run('remember', items, undefined, true),
    /** 依請求順序一次交付整批已驗證的 ID。 */
    reuseMany: (queries, consume) => run('reuse', queries, consume, true),
    /** 成本停用時亦可由已確認的撤權事件清除原分區。 */
    clearRevoked: () => run('clearRevoked'),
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
