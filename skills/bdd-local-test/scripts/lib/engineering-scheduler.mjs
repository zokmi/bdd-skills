import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { checkPlanFile, inspectBrief } from './handoff-batch.mjs';
import { checkUnsent, receiveHandoff, runEngineeringBatch, sendHandoff } from './run-handoff.mjs';

/** 每次送出前重新核對原件。相同代理、目標、身分與環境引用才可共用執行端。 */
function inspect(job, initial = false) {
  const { ticket, assignmentFile } = job;
  // 送出時由 sendHandoff 在寫入前執行同一檢查，不在同一同步區段重讀。
  if (initial) checkUnsent(ticket);
  const { group, assignment: a } = inspectBrief(ticket, assignmentFile);
  if (!group.engineeringChecks.length || !a.target.head?.trim() || !a.target.serviceVersion?.trim() ||
      a.target.dirtyPaths.length || !a.agent.trim() || a.account.credentialRef !== null) {
    throw Error('只排程版本明確、乾淨且無憑證的純工程工作');
  }
  if (!initial) checkPlanFile(a.approvedPlan);
  return {
    agent: a.agent, plan: a.approvedPlan,
    key: JSON.stringify([a.runId, a.approvedPlan, a.agent, a.target, a.account, a.environment, group.environmentRefs]),
  };
}

/** 先驗整批並固定順序，避免排隊期間呼叫端修改票據或混入其他輪次。 */
function queues(jobs) {
  if (!Array.isArray(jobs) || !jobs.length || jobs.length > 128) throw Error('排程須有 1 至 128 組');
  const agents = new Map();
  const groups = new Set();
  let batch;
  for (const [index, item] of jobs.entries()) {
    const ticket = Object.freeze({ ...item.ticket });
    const job = { ticket, assignmentFile: path.resolve(item.assignmentFile), index };
    const { agent, plan, key } = inspect(job, true);
    const scope = JSON.stringify([path.dirname(ticket.workerDir), ticket.runId, plan.path, plan.sha256]);
    if (batch === undefined) {
      checkPlanFile(plan);
      batch = scope;
    }
    const id = ticket.groupId.toLowerCase();
    if (scope !== batch || groups.has(id)) throw Error('不同批次或重複組別');
    groups.add(id);
    const owner = agent.toLowerCase();
    if (!agents.has(owner)) agents.set(owner, []);
    agents.get(owner).push({ ...job, key, agent });
  }
  return [...agents.values()];
}

/** 以單調時鐘計算本次排程耗時，不跨程序相減。 */
const elapsed = start => Math.round(performance.now() - start);

/** 一個名額一次只交給一位代理。出錯即隔離該代理，其他代理仍可接續。 */
async function runAgent(queue, open, started, results) {
  let executor;
  let currentKey;
  let stopped = false;
  /** 清除引用後才關閉，關閉失敗也不可重複呼叫。 */
  async function release() {
    const previous = executor;
    executor = undefined;
    await previous?.close();
  }
  for (const job of queue) {
    const { ticket, assignmentFile, index, key, agent } = job;
    const row = results[index];
    if (stopped) continue;
    let stage = 'verify';
    try {
      if (executor && key !== currentKey) {
        stage = 'close';
        await release();
        stage = 'verify';
      }
      const { plan, key: actual } = inspect(job);
      if (actual !== key) throw Error('排程身分已改變');
      row.queueMs = elapsed(started);
      stage = 'send';
      sendHandoff(ticket);
      row.reused = Boolean(executor);
      const startup = performance.now();
      if (!executor) {
        stage = 'open';
        executor = await open(agent);
        if (!executor || !['prepare', 'execute', 'close'].every(k => typeof executor[k] === 'function')) {
          throw Error('執行端介面不完整');
        }
        currentKey = key;
      }
      row.openMs = elapsed(startup);
      stage = 'receive';
      const summary = receiveHandoff(ticket, assignmentFile);
      stage = 'prepare';
      row.rows = await runEngineeringBatch(summary, () => executor.prepare(summary), ids => {
        stage = 'verify';
        checkPlanFile(plan);
        inspectBrief(ticket, assignmentFile);
        stage = 'execute';
        return executor.execute(ids, summary);
      });
      row.status = row.rows.every(r => r.passed) ? 'passed' : 'failed';
    } catch {
      row.status = 'blocked';
      row.stage = stage;
      if (stage === 'close') row.cleanupFailed = true;
      stopped = true;
    }
    if (row.status !== 'passed' || job === queue.at(-1)) {
      try { await release(); }
      catch {
        row.cleanupFailed = true;
        row.status = 'blocked';
        stopped = true;
      }
    }
    row.finishedMs = elapsed(started);
    if (row.cleanupFailed) return false;
  }
  return true;
}

/** 限同輪已就緒的純工程票據。open(agent) 由可信宿主提供，回傳 prepare、execute、close。
 * 依輸入順序回傳各組結果，所有執行端只在這次排程內存活。
 */
export async function scheduleEngineering(jobs, { open, limit = 1 }) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 128 || typeof open !== 'function') {
    throw Error('需要執行端工廠與 1 至 128 個名額');
  }
  const started = performance.now();
  const pending = queues(jobs);
  const results = jobs.map(({ ticket }) => ({
    groupId: ticket.groupId, attempt: ticket.attempt, status: 'not-started',
  }));
  /** 空位立即補派下一位代理，無須等待其他名額完成。 */
  async function fill() {
    while (pending.length) {
      const released = await runAgent(pending.shift(), open, started, results);
      if (!released) return;
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, pending.length) }, fill));
  return results;
}
