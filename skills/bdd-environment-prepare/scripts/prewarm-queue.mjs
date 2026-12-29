import { parseEvidence } from '../../bdd-local-test/scripts/lib/assessment-input.mjs';
import { assertSlotIp } from '../../bdd-local-test/scripts/lib/routing.mjs';
import { validCode } from '../../bdd-local-test/scripts/lib/run-handoff.mjs';

/** 解析公開清單或直接調度時都先核對每輪的唯一代碼。 */
function checkRunIds(rounds) {
  const ids = rounds.map(round => round?.runId);
  if (!ids.every(validCode) || new Set(ids).size !== ids.length) throw Error('輪次代碼無效或重複');
}

/** 公開清單與直接調度共用的預熱輪數限制。 */
function validQueueSize(rounds) {
  return Array.isArray(rounds) && rounds.length >= 2 && rounds.length <= 8;
}

/** CLI 與服務端都只接受有佇列的預熱策略；未指定時沿用原本的就緒預熱。 */
export function checkPrewarmPolicy(policy, hasQueue) {
  if (policy !== undefined && (!hasQueue || !['ready', 'handoff', 'staged'].includes(policy))) {
    throw Error('預熱策略須搭配 --prewarm，--prewarm-policy 僅接受 ready、handoff 或 staged');
  }
}

/** 驗證同一工作樹的公開預熱清單，錯誤時不回顯輸入或網址。 */
export function parsePrewarmQueue(raw) {
  try {
    if (typeof raw !== 'string') throw Error();
    const rounds = parseEvidence(Buffer.from(raw));
    if (!validQueueSize(rounds)) throw Error();
    checkRunIds(rounds);
    const instances = new Set(), ports = new Set();
    let slot;
    for (const round of rounds) {
      const { version, databaseTarget, origin, instance } = round;
      if (Object.keys(round).length !== 5 || ![version, databaseTarget].every(validCode) ||
          typeof instance !== 'string' ||
          !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(instance)) throw Error();
      const url = new URL(origin);
      slot ??= assertSlotIp(url.hostname);
      if (url.origin !== origin || url.protocol !== 'http:' || url.hostname !== slot || Number(url.port) < 1024 ||
          ports.has(url.port) || instances.has(instance.toLowerCase())) throw Error();
      ports.add(url.port);
      instances.add(instance.toLowerCase());
    }
    return rounds;
  } catch {
    throw Error('預熱清單無效，請核對輪次、工作樹與實例身分');
  }
}

/**
 * 依序執行已核實的輪次。prepare(round, prewarmed, signal) 建立隔離資源，
 * activate(resource, round, signal) 啟用本輪，兩者的回傳值均須提供 close()。
 * serve(round, active, onReady, signal) 就緒後通知一次，結束時回傳希望接續的 runId。
 * adapter.policy 預設 ready，handoff 等確認接續，staged 在本輪空資源建好後、啟用前預熱。
 */
export async function runEnvironmentQueue(rounds, adapter) {
  checkRunIds(rounds);
  const { signal, policy } = adapter;
  checkPrewarmPolicy(policy, validQueueSize(rounds));
  const prewarmAt = policy ?? 'ready';
  const errors = [];

  /** 同步接住預熱的失敗，等待服務結束後一併回報。 */
  async function reserve(next) {
    try {
      return await adapter.prepare(next, true, signal);
    } catch (error) {
      errors.push(error);
    }
  }

  /** 個別清理失敗時仍需繼續釋放其餘資源。 */
  async function release(resource) {
    try {
      await resource?.close();
    } catch (error) {
      errors.push(error);
    }
  }

  if (signal?.aborted || !rounds.length) return;
  let resource = await adapter.prepare(rounds[0], false, signal);
  for (const [index, round] of rounds.entries()) {
    const next = rounds[index + 1];
    let active, pending, requested;
    let accepting = true, ready = false;
    /** 只接受服務進行中的第一次就緒通知，避免過期通知重新預熱。 */
    function onReady() {
      if (!accepting || ready || signal?.aborted) return;
      ready = true;
      if (prewarmAt === 'ready') pending = reserve(next);
    }
    try {
      // 本輪空資源已建立完畢，讓次輪初始化與本輪安裝及校驗重疊。
      if (prewarmAt === 'staged' && next && !signal?.aborted) pending = reserve(next);
      if (!signal?.aborted) active = await adapter.activate(resource, round, signal);
      if (!signal?.aborted) requested = await adapter.serve(round, active, next ? onReady : undefined, signal);
      // 確認接續後先啟動準備，等前輪兩層資源釋放完畢才取用。
      if (prewarmAt === 'handoff' && ready && next && requested === next.runId && !signal?.aborted) {
        pending = reserve(next);
      }
    } catch (error) {
      errors.push(error);
    } finally {
      accepting = false;
      await release(active);
      await release(resource);
    }
    resource = await pending;
    if (!resource || !ready || errors.length || signal?.aborted || requested !== next.runId) {
      await release(resource);
      break;
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, '環境執行或清理失敗');
}
