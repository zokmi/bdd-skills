import { currentFixture, scopeDigest, validQuery } from './fixture-memory.mjs';

/** 只依同一可見範圍的穩定業務鍵去重。 */
const keyOf = item => JSON.stringify([item.type,item.resourceId,item.alias]);
/** 同一分區下，同類資源的實際 ID 只可認領一次，不依別名重複計入新增。 */
const resourceKey = (item,id) => JSON.stringify([item.type,item.resourceId,id]);
/** 僅向派工端交付短代碼，不轉交完整回應或敏感欄位。 */
const code = value => typeof value === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,95}$/.test(value);

/** 缺項、重複或查詢拒絕均中止。只有明示且有查證依據的 missing 可列缺口。 */
async function lookup(items, scope, session, readMany) {
  let rows;
  try { rows = await readMany(structuredClone(items)); }
  catch { throw Error('測資查詢失敗'); }
  if (!Array.isArray(rows) || rows.length !== items.length) throw Error('測資查回不完整');
  const byKey = new Map(rows.map(row => [keyOf(row),row]));
  if (byKey.size !== items.length) throw Error('測資查回重複');
  return items.map(item => {
    const row = byKey.get(keyOf(item));
    if (row?.authorized !== true || row.target !== scope.databaseTarget || row.tenant !== session.tenant ||
        row.subject !== session.subject || row.role !== session.role || row.owner !== item.owner ||
        !code(row.evidence)) throw Error('測資範圍或證據不符');
    if (row.status === 'missing' && row.id === undefined && row.visible === undefined && row.state === undefined) {
      return { item, missing:true, evidence:row.evidence };
    }
    if (row.status !== 'found' || !code(row.id) ||
        !currentFixture(row,{...item,id:row.id,target:scope.databaseTarget},session)) throw Error('測資狀態不符');
    return { item, id:row.id, evidence:row.evidence };
  });
}

/** 在預覽與實際執行共用相同的需求驗證及去重規則。 */
export function validateFixtureRequests(requests, scope) {
  if (!Array.isArray(requests) || !requests.length || requests.length > 128) throw Error('測資批次大小不符');
  const queries = new Map();
  const keys = Array.from(structuredClone(requests), item => {
    if (!validQuery(item,scope) || Object.keys(item).sort().join() !== 'alias,owner,requiredState,resourceId,type') {
      throw Error('測資需求欄位不符');
    }
    const key = keyOf(item);
    const previous = queries.get(key);
    if (previous && (previous.owner !== item.owner || previous.requiredState !== item.requiredState)) {
      throw Error('測資條件互斥');
    }
    queries.set(key,item);
    return key;
  });
  return { keys, queries };
}

/** 在本輪唯一測資 owner 內執行。禁止並行補建及同一鍵不明結果後重新送出。 */
export function fixtureBatch(phase, counts) {
  const attempted = new Set();
  let busy = false;
  /** 登入與查回交由專案 API，僅處理核准的穩定前置主檔。 */
  async function prepare({ project, scope:input, requests, authenticate, readMany, createOne }) {
    const scope = structuredClone(input);
    const { keys, queries } = validateFixtureRequests(requests, scope);
    // 已受理的有效需求即列入分母，失敗批次不增加已核實的重用數。
    counts.fixtureRequests = (counts.fixtureRequests ?? 0) + keys.length;
    counts.fixtureReused ??= 0;
    let partition;
    /** 各次寫入及最後交付前都重新核實相同身分與權限。 */
    async function identity() {
      let session;
      try { session = structuredClone(await authenticate()); }
      catch { throw Error('測資登入核對失敗'); }
      if (!['environment','databaseTarget','url','api'].every(field => session?.[field] === scope[field])) {
        throw Error('測資環境或資料庫不符');
      }
      const digest = scopeDigest(project,scope,session);
      partition ??= digest;
      if (partition !== digest) throw Error('測資身分漂移');
      return session;
    }
    const rows = await lookup([...queries.values()],scope,await identity(),readMany);
    const missing = rows.filter(row => row.missing);
    const confirmed = new Map(rows.filter(row => !row.missing).map(row => [keyOf(row.item),row]));
    const knownIds = new Set([...confirmed.values()].map(row=>resourceKey(row.item,row.id)));
    const writes = [];
    /** 同一資料庫與租戶下更換帳號不能解除本輪防重送。 */
    const attemptKey = item => JSON.stringify([scope.databaseTarget,scope.tenant,keyOf(item)]);
    if (missing.length && (scope.writeAuthorized !== true || typeof createOne !== 'function' ||
        missing.some(row=>attempted.has(attemptKey(row.item))))) {
      const error = Error('測資未授權或禁止重送');
      error.missing = missing;
      throw error;
    }
    let uncertain = false;
    for (const {item,evidence} of missing) {
      let session;
      try { session = await identity(); }
      catch { uncertain = true; break; }
      if (session.fixtureOwner !== true || session.writeAuthorized !== true) { uncertain = true; break; }
      attempted.add(attemptKey(item));
      const write = { item, missingEvidence:evidence };
      writes.push(write);
      try {
        const created = await createOne(structuredClone(item),evidence);
        if (!code(created?.id) || !code(created.evidence)) throw Error();
        const key = resourceKey(item,created.id);
        if (knownIds.has(key)) { uncertain = true; break; }
        knownIds.add(key);
        write.id = created.id;
        write.creationEvidence = created.evidence;
      } catch { uncertain = true; break; }
    }
    const checked = [];
    try {
      if (writes.length) {
        // 正常補建後重驗整批，避免原本存在的資料已被變更。提交不明時只追查送出過的鍵。
        const sent = new Map(writes.map(write=>[keyOf(write.item),write]));
        const actual = await lookup(uncertain ? writes.map(w=>w.item) : [...queries.values()],scope,await identity(),readMany);
        for (const row of actual) {
          const key = keyOf(row.item);
          const write = sent.get(key);
          if (row.missing) { uncertain = true; continue; }
          if (!write) {
            if (confirmed.get(key)?.id !== row.id) uncertain = true;
            confirmed.set(key,row);
            continue;
          }
          const created = row.id === write.id;
          if (!created) uncertain = true;
          const record = {...row,created,missingEvidence:write.missingEvidence,
            ...(created ? {creationEvidence:write.creationEvidence} : {})};
          checked.push(record);
          confirmed.set(key,record);
        }
      }
      await identity();
    } catch { uncertain = true; }
    if (uncertain) {
      const error = Error('測資補建或查回未確認，停止後續操作');
      error.checked = checked;
      error.attempted = writes;
      throw error;
    }
    counts.fixtureReused += keys.length - writes.length;
    return keys.map(key => structuredClone(confirmed.get(key)));
  }
  return async options => {
    if (busy) throw Error('測資 owner 使用中');
    busy = true;
    try { return await phase('fixture',()=>prepare(options)); }
    finally { busy = false; }
  };
}
