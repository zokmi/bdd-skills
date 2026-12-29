import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as modules from 'node:module';
import { isDeepStrictEqual } from 'node:util';

/** 只調整既知的拋棄式本機測試設定，沿用 SCRAM、地區、編碼與原本的同步策略。 */
export function pilotOptions(options) {
  if (options?.authMethod !== 'scram-sha-256' || options.persistent !== true ||
      !isDeepStrictEqual(options.initdbFlags, ['--locale=C', '--encoding=UTF8', '--no-sync']) ||
      !isDeepStrictEqual(options.postgresFlags, ['-h', '127.0.0.1', '-c', 'shared_buffers=16MB'])) {
    return options;
  }
  // DailyTask 只用控制及業務連線。初始化的探測程序也使用正式啟動時的緩衝大小。
  return { ...options, initdbFlags: [...options.initdbFlags,
    '--set=max_connections=16', '--set=shared_buffers=16MB'] };
}

/** 只在獨立的 Windows 試驗站載入框架時解析它的直接相依，舊版 Node 沿用原框架。 */
export async function loadPilotHarness(platform = process.platform, loader = modules, load = url => import(url)) {
  const entry = pathToFileURL(resolve('tests/db/harness.ts')).href;
  if (platform !== 'win32' || !loader?.registerHooks) return load(entry);
  const adapter = new URL('./pilot-postgres.mjs', import.meta.url).href;
  // 驅動含非同步匯入。先讓它與本機二進位套件載入，避免在同步解析期間互相等待。
  await load(adapter);
  const hook = loader.registerHooks({
    /** 不變更其他來源、套件或框架的相依解析。 */
    resolve(specifier, context, next) {
      if (specifier === 'embedded-postgres' && context.parentURL === entry) return { url:adapter, shortCircuit:true };
      return next(specifier, context);
    },
  });
  try { return await load(entry); }
  finally { hook.deregister(); }
}

/** 用分開的命名空間產生固定 UUID，區分資源鍵與請求收據。 */
function stableId(namespace, key) {
  const bytes = createHash('sha256').update(namespace + ':' + key).digest();
  bytes[6] = 0x80 | (bytes[6] & 15);
  bytes[8] = 0x80 | (bytes[8] & 63);
  const id = bytes.toString('hex', 0, 16);
  return [id.slice(0, 8), id.slice(8, 12), id.slice(12, 16), id.slice(16, 20), id.slice(20)].join('-');
}

/** 僅從 DailyTask 測試副本建立暫時本機叢集，不接受外部連線參數。 */
export async function openPilotCluster(harness, prewarmed = false) {
  harness ??= await loadPilotHarness();
  const clusterStartedAt = new Date().toISOString();
  const start = performance.now();
  const cluster = await harness.startCluster();
  const clusterMs = Math.round(performance.now() - start);
  const clusterEndedAt = new Date().toISOString();
  let installed = false;
  return {
    /** DailyTask 安裝會建立叢集角色，同一叢集不得安裝第二次。 */
    database() {
      if (installed) throw Error('本輪叢集已使用');
      installed = true;
      return openDailyTask(cluster, harness, { clusterMs, prewarmed, clusterStartedAt, clusterEndedAt });
    },
    /** 擁有者在該輪結束、出錯或取消時釋放暫時叢集。 */
    close: () => cluster.stop(),
  };
}

/** 使用全新的管理員與連線安裝及查驗本輪資料庫。 */
async function openDailyTask(cluster, { authUser, install, asUser }, databaseTimings) {
  const actorId = randomUUID();
  let db;
  let closed = false;
  let pending = Promise.resolve();

  /** 同一條連線的 asUser 交易不能交錯執行。 */
  function rpc(sql, request) {
    if (closed) return Promise.reject(Error('本輪資料庫已關閉'));
    const result = pending.then(() => asUser(db, actorId, sql, [request]));
    pending = result.then(() => {}, () => {});
    return result.then(reply => reply.rows[0].result);
  }

  /** 排空交易及關閉連線共用兩秒期限，逾時仍要求斷線並由上層停止兩個叢集。 */
  async function close() {
    closed = true;
    let timer;
    let timedOut = false;
    const deadline = new Promise(resolve => {
      timer = setTimeout(() => { timedOut = true; resolve(); }, 2000);
    });
    try {
      await Promise.race([pending, deadline]);
      await Promise.race([db?.end(), deadline]);
      if (timedOut) throw Error('本輪資料庫關閉逾時');
    } finally {
      clearTimeout(timer);
    }
  }

  /** 查詢服務端辨識的當前身分。 */
  const status = () => rpc('select public.dt_status($1::jsonb) result', {});
  /** 以登入者的角色和權限讀取資料。 */
  const read = request => rpc('select public.dt_read($1::jsonb) result', request);
  try {
    const start = performance.now();
    db = await cluster.database();
    const created = performance.now();
    databaseTimings.databaseMs = Math.round(created - start);
    if (typeof db.query === 'function') {
      const { rows } = await db.query("select current_setting('max_connections')::int as connections, " +
        "pg_size_bytes(current_setting('shared_buffers'))::int as buffers");
      databaseTimings.maxConnections = rows[0].connections;
      databaseTimings.sharedBufferBytes = rows[0].buffers;
    }
    await authUser(db, actorId, '1', 'pilot');
    await install(db, { actorId });
    const installed = performance.now();
    databaseTimings.installMs = Math.round(installed - created);
    const active = await status();
    if (active.userId !== actorId || active.role !== 'admin' || active.status !== 'active' || active.version !== 3) {
      throw Error('DailyTask 測試管理員或資料庫版本不符');
    }
    databaseTimings.verifyMs = Math.round(performance.now() - installed);
    return {
      actorId, status, read, close, databaseTimings,
      /** 以資料庫的台北日期建立單次任務，由 dt_write 處理重試。 */
      async createTask(key, title, idempotencyKey) {
        const { today } = await read({ action: 'agenda' });
        return rpc('select public.dt_write($1::jsonb) result', {
          action: 'saveTask', id: stableId('task', key), revision: 0,
          requestId: stableId('request', idempotencyKey.toLowerCase()),
          fields: { title, scheduled_on: today },
        });
      },
      /** 用資源鍵重新查詢目前使用者可讀取的任務，不回傳其他明細。 */
      async getTask(key) {
        const id = stableId('task', key);
        const { task } = await read({ action: 'detail', kind: 'task', id });
        if (task.id !== id || task.owner_id !== actorId) throw Error('驗證任務的識別或擁有者不符');
        return { key, title: task.title };
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
