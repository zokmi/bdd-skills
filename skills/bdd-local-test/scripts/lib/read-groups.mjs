import { withBrowserContexts } from './browser-contexts.mjs';
import { claimUiSession, waitForUiPreparation } from './ui-preparation.mjs';

/** 限相同核准範圍的公開文字。先固定整份契約，避免等待期間改變後案。 */
function prepareGroups(groups, shared, runId, planReads) {
  if (!Array.isArray(groups) || !groups.length || groups.length > 128) throw Error('文字分組數量不符');
  const ids = new Set(), names = new Set();
  if (shared !== undefined) {
    if (typeof shared?.name !== 'string' || !/^[a-zA-Z0-9_-]{1,96}$/.test(shared.name)) throw Error('控制端名稱不符');
    names.add(shared.name.toLowerCase());
  }
  let scope;
  return structuredClone(groups).map(group => {
    const { preparation:ticket, url, role, tenant, isolationId, checks } = group;
    if (Object.keys(group).sort().join() !== 'checks,isolationId,preparation,role,tenant,url' ||
        role !== 'anonymous' || ticket?.runId !== runId ||
        ![tenant,isolationId,ticket.groupId,ticket.version,ticket.session].every(value =>
          typeof value === 'string' && /^[a-zA-Z0-9_.-]{1,128}$/.test(value))) throw Error('限本輪匿名文字組');
    const { groupId:id, version, session } = ticket;
    if (ids.has(id.toLowerCase()) || names.has(session.toLowerCase())) throw Error('組別或名稱重複');
    ids.add(id.toLowerCase());
    names.add(session.toLowerCase());
    const plan = planReads(url, checks, true);
    const key = JSON.stringify([new URL(url).origin,version,tenant,isolationId]);
    scope ??= key;
    if (scope !== key) throw Error('文字組隔離範圍不同');
    const target = { url, version, role, tenant, isolationId, session };
    return { id, ticket, target, plan, scenarios:[{ ...target, id, kind:'read' }] };
  });
}

/** 宿主須依實際服務與工作階段核對每組，不能用票據值替代。 */
async function checkHost(verify, group) {
  const actual = await verify(group.id);
  if (!Object.entries(group.target).every(([key,value]) => actual?.[key] === value)) throw Error('文字組目標漂移');
}

/** 依序執行已核准的匿名文字組。明確提供 shared 才可預熱同輪控制頁，各組一律獨立。 */
export async function runReadGroups({ groups, shared, openBlank, verify, timeoutMs, signal }, runtime) {
  if (typeof openBlank !== 'function' || typeof verify !== 'function') throw Error('文字組缺少宿主');
  const { runId, phase, call, planReads, executeReads } = runtime;
  if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 3600000)) {
    throw Error('UI 等待時間不符');
  }
  const plan = prepareGroups(groups, shared, runId, planReads);
  const control = plan.length > 1 ? shared?.name : undefined;
  const parallel = shared?.parallelFinalCheck === true;
  const completed = [];
  const abort = new AbortController();
  const stop = signal ? AbortSignal.any([signal,abort.signal]) : abort.signal;

  /** 只統計真正的瀏覽器命令。邏輯 Context 的釋放由最後的操作回執驗證。 */
  async function launch(name) {
    const session = await phase('browserStart', () => call(openBlank, name));
    const close = () => phase('browserClose', () => call(() => session.close()));
    if (session?.name !== name || typeof session.run !== 'function' || typeof session.close !== 'function') {
      if (typeof session?.close === 'function') await close();
      throw Error('具名瀏覽器不符');
    }
    return {
      name, close,
      get metrics() { return session.metrics; },
      run:(...args) => call(session.run.bind(session), ...args),
    };
  }

  /** 先核對兩份獨立回執，實際導覽前再查服務與權限。 */
  async function prepare(group) {
    await waitForUiPreparation(group.ticket, timeoutMs, stop, true);
    stop.throwIfAborted();
  }

  /** 目前組未確認結束前，不得認領或執行下一組。 */
  async function execute(pool) {
    for (const [index, group] of plan.entries()) {
      stop.throwIfAborted();
      if (!control || index > 0) {
        claimUiSession(group.ticket);
        await prepare(group);
      }
      const { session:name } = group.target;
      const session = pool ? await pool.open(group, group.ticket, launch, index < plan.length - 1) : await launch(name);
      const finishEarly = parallel && index === plan.length - 1 && session.mode === 'context' && !!pool;
      let problem, observed;
      try {
        stop.throwIfAborted();
        if (session.name !== name) throw Error('文字組名稱錯誤');
        await checkHost(verify, group);
        observed = await executeReads(group.plan, (source, last) => {
          stop.throwIfAborted();
          return last && session.finish ? session.finish('run-code', source) : session.run('run-code', source);
        });
        if (!finishEarly) await checkHost(verify, group);
        stop.throwIfAborted();
      } catch (error) { problem = error instanceof Error ? error : Error('文字組操作中止'); }
      try { await session.close(); }
      catch (error) {
        if (problem) throw new AggregateError([problem,error],'文字組操作與清理都失敗');
        throw error;
      }
      if (problem) throw problem;
      if (finishEarly) {
        const settled = await Promise.allSettled([checkHost(verify, group), pool.finishBrowser()]);
        const errors = settled.filter(row=>row.status==='rejected').map(row=>row.reason);
        if (errors.length) throw new AggregateError(errors,'末次核對或控制端清理失敗');
      }
      stop.throwIfAborted();
      completed.push({ groupId:group.id, session:name, mode:session.mode ?? 'standalone', observed });
    }
    return completed;
  }

  try {
    stop.throwIfAborted();
    if (!control) return await execute();
    claimUiSession(plan[0].ticket);
    const results = await withBrowserContexts({
      viewport:shared.viewport, combineClose:true,
      prepareFirst:() => prepare(plan[0]),
      openBrowser:() => launch(control).catch(error => { abort.abort(); throw error; }),
    }, execute);
    stop.throwIfAborted();
    return results;
  } catch (cause) {
    const error = new Error('文字分組中止', { cause });
    error.completed = completed;
    error.unconfirmed = plan.slice(completed.length).map(group => group.id);
    throw error;
  }
}
