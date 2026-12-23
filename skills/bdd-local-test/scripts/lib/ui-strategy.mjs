import { runUiScenarios, validateUiBatches } from './ui-batch.mjs';
import { claimUiSession, waitForUiPreparation } from './ui-preparation.mjs';
import { measureSession } from './ui-lifecycle.mjs';
import { captureEvidence } from './evidence-screenshot.mjs';

const binding = ['url', 'version', 'tenant', 'isolationId'];
const idPattern = /^[a-zA-Z0-9_.-]{1,96}$/;
/** 頁面選擇器沿用批次長度限制。 */
const selector = value => typeof value === 'string' && value.trim() && value.length <= 256;
/** 判斷是否為可記錄的短代碼。 */
const identity = value => typeof value === 'string' && idPattern.test(value);

/** 未知欄位不允許靜默忽略，避免漏掉寫入或登入條件。 */
function exact(value, allowed) {
  if (!value || typeof value !== 'object' || Object.keys(value).some(k => !allowed.includes(k))) {
    throw Error('UI 策略欄位不符');
  }
}

/** 路由必須明確對應受測的本機前台，不接受敏感網址參數。 */
function origin(text) {
  const url = new URL(text);
  if (url.href !== text || url.hostname !== '127.0.0.1' || !['http:', 'https:'].includes(url.protocol) ||
      url.username || url.password || url.search || url.hash) throw Error('UI 策略限本機固定頁面');
  return url.origin;
}

/** 不同頁面、版本、租戶及隔離槽各自核准。 */
function key(scope) {
  origin(scope.url);
  if (!identity(scope.version) || !identity(scope.tenant) || !identity(scope.isolationId)) throw Error('UI 執行範圍不完整');
  return JSON.stringify(binding.map(k => scope[k]));
}

/** 只用可信宿主提供的正面清單判斷哪些按鈕可以點擊及局部還原。 */
function catalog(profiles) {
  const pages = new Map();
  for (const p of profiles) {
    exact(p, [...binding,'initialAbsent','buttons','toggle']);
    const page = key(p);
    if (pages.has(page) || !selector(p.initialAbsent) || !Array.isArray(p.buttons) || !p.buttons.every(selector)) {
      throw Error('唯讀頁面重複或核准設定不符');
    }
    if (p.toggle !== undefined) {
      exact(p.toggle, ['scope','controls']);
      const { scope, controls } = p.toggle;
      if (!selector(scope) || !Array.isArray(controls) || !controls.length) throw Error('局部還原設定不完整');
      const seen = new Set();
      for (const c of controls) {
        exact(c,['button','answer','content']);
        if (seen.has(c.button) || !p.buttons.includes(c.button) || !selector(c.answer) ||
            (c.content !== undefined && !selector(c.content))) throw Error('未核准的還原控制項');
        seen.add(c.button);
      }
    }
    pages.set(page,p);
  }
  return pages;
}

/** 只將單段、先隱藏、再切換一次且最後核對相同答案的情境交給局部還原。 */
function readStrategy(s, page, batches) {
  if (!page || s.role !== 'anonymous') throw Error('缺少相符的匿名唯讀設定');
  validateUiBatches(s.batches);
  const steps = s.batches.flatMap(batch => {
    if (batches.has(batch.id)) throw Error('跨情境取證識別重複');
    batches.add(batch.id);
    return batch.steps;
  });
  const clicks = steps.filter(step => step.action === 'click');
  if (clicks.some(step => !page.buttons.includes(step.selector))) throw Error('未核准的 UI 點擊');
  if (!page.toggle || s.batches.length !== 1 || clicks.length !== 1) return 'reload';
  const control = page.toggle.controls.find(c => c.button === clicks[0].selector);
  const last = steps.at(-1);
  const hidden = control && steps.slice(0, steps.indexOf(clicks[0])).some(step =>
    step.action === 'hidden' && step.selector === control.answer);
  return hidden && ((last.action === 'visible' && last.selector === control.answer) ||
    (last.action === 'text' && last.selector === (control.content ?? control.answer))) ? 'local' : 'reload';
}

/** 依既有核准順序固定策略，僅將相鄰、同頁面且可共用的唯讀案合併。 */
export function planUiStrategies({ scenarios, profiles = [] }) {
  if (!Array.isArray(scenarios) || !scenarios.length || !Array.isArray(profiles)) throw Error('需要 UI 情境與頁面設定');
  const pages = catalog(structuredClone(profiles));
  const ids = new Set(), batches = new Set(), groups = [];
  for (const s of structuredClone(scenarios)) {
    const read = s.kind === 'read';
    const navigate = s.kind === 'navigate';
    const transition = ['login','role'].includes(s.kind);
    exact(s,[...binding,'id','role','kind',...(read ? ['batches'] : navigate ? ['endUrl'] :
      transition ? ['endUrl','endRole','endTenant'] : [])]);
    const scope = key(s);
    if (!identity(s.id) || !identity(s.role) || ids.has(s.id)) throw Error('UI 情境身分重複或不完整');
    ids.add(s.id);
    if ((navigate || s.endUrl !== undefined) && origin(s.url) !== origin(s.endUrl)) throw Error('禁止跨服務導覽');
    if ([s.endRole,s.endTenant].some(v => v !== undefined && !identity(v))) throw Error('身分切換目標不符');
    const page = pages.get(scope);
    let strategy;
    if (read) strategy = readStrategy(s,page,batches);
    else if (navigate || s.kind === 'complex') strategy = s.role === 'anonymous' ? 'resident' : 'isolated';
    else if (['login','role','form','write','draft','loginView'].includes(s.kind)) strategy = 'isolated';
    else throw Error('未知 UI 操作類型');
    if (!read) {
      if (batches.has(s.id)) throw Error('跨情境取證識別重複');
      batches.add(s.id);
    }
    const previous = groups.at(-1);
    if (read && previous?.strategy === strategy && previous.page === page &&
        previous.scenarios.reduce((n, item) => n + item.batches.length, 0) + s.batches.length <= 32) {
      previous.scenarios.push(s);
    } else groups.push({ strategy, scenarios:[s], ...(read ? { page } : {}) });
  }
  return groups;
}

/** 對照宿主實測值與核准範圍，包含開啟的 session 及工作區隔離設定。 */
function verifyTarget(actual, s, name, url = s.url) {
  if (!actual || actual.session !== name || actual.url !== url || actual.role !== s.role ||
      actual.tenant !== s.tenant || actual.version !== s.version || actual.isolationId !== s.isolationId) {
    throw Error('UI 策略目標已改變');
  }
  return actual;
}

/** 跨頁或高隔離案各自取得工作階段，執行端由宿主按策略提供，不移交給下一案。 */
async function dedicated(host, strategy, s, signal) {
  const { preparation, sessionName, ready, openBlank, connect, verify, finalEvidence } = host;
  const perform = host[strategy];
  const combined=finalEvidence!==undefined;
  if (combined && (s.role!=='anonymous' || !['draft','loginView','navigate'].includes(s.kind) ||
      !selector(finalEvidence?.visible) || !selector(finalEvidence.absent) ||
      typeof finalEvidence.root!=='string' || !finalEvidence.root.trim() ||
      typeof finalEvidence.options!=='function' || typeof finalEvidence.verifyHost!=='function')) {
    throw Error('專屬取證設定不符');
  }
  if (![ready,openBlank,connect,verify,perform].every(fn => typeof fn === 'function')) throw Error('缺少專屬 UI 執行端');
  claimUiSession(preparation);
  await waitForUiPreparation(preparation, host.timeoutMs, signal, true);
  signal?.throwIfAborted();
  let target = signal ? undefined : verifyTarget(await ready(), s, sessionName);
  const session = await openBlank(sessionName);
  let failure, result;
  try {
    if (session.name !== sessionName) throw Error('專屬 UI 工作階段不符');
    target ??= verifyTarget(await ready(), s, sessionName);
    await connect(session, target);
    verifyTarget(await verify(session), s, sessionName);
    result = await perform(session, structuredClone(s));
    const end = { ...s, role:s.endRole ?? s.role, tenant:s.endTenant ?? s.tenant };
    if (combined) {
      if (result?.passed!==true || result.evidence!==undefined) throw Error('專屬操作未通過或重複取證');
      const url=s.endUrl ?? s.url;
      const runner=typeof session.finish==='function' ? {run:session.finish.bind(session)} : session;
      const evidence=await captureEvidence(runner,finalEvidence.root,finalEvidence.options(s.id),{
        url,visible:finalEvidence.visible,absent:finalEvidence.absent,timed:true,
        async verifyHost(){
          verifyTarget(await finalEvidence.verifyHost(session),end,sessionName,url);
          if (session.name!==sessionName) throw Error('專屬 UI 工作階段不符');
        },
      });
      result={passed:true,evidence};
    } else verifyTarget(await verify(session,{final:true}), end, sessionName, s.endUrl ?? s.url);
    if (session.name !== sessionName || result?.passed !== true || !result.evidence) throw Error('專屬 UI 案未通過或缺證據');
  } catch (error) { failure = error instanceof Error ? error : Error('專屬 UI 案中斷'); }
  try { await session.close(); }
  catch (error) {
    if (failure) throw new AggregateError([failure,error], '專屬 UI 操作與清理均失敗');
    throw error;
  }
  if (failure) throw failure;
  return [{ scenarioId:s.id, id:s.id, evidence:result.evidence }];
}

/** 只將已核准的唯讀欄位傳入既有執行器，不允許宿主額外指定重設模式。 */
async function shared(host, group, preparationSignal) {
  const { sessionName, preparation, timeoutMs, ready, openBlank, connect, evidence, verifyReload } = host;
  const { page, scenarios, strategy } = group;
  const s = scenarios[0];
  const { initialAbsent } = page;
  if (typeof ready !== 'function' || typeof evidence?.verifyHost !== 'function') throw Error('缺少唯讀目標核對');
  const mode = strategy === 'local' ? { localToggle:{ scope:page.toggle.scope, initialAbsent } }
    : { inlineChecks:{ initialAbsent, verifyReload } };
  return runUiScenarios({
    sessionName, preparation, preparationSignal, timeoutMs, openBlank, connect, ...mode,
    scenarios:scenarios.map(({ id,batches }) => ({ id,batches })),
    ready:async () => verifyTarget(await ready(),s,sessionName),
    evidence:{ ...evidence, verifyHost:async session => verifyTarget(await evidence.verifyHost(session),s,sessionName) },
  });
}

/** 自動派送已核准的 UI 清單，分組建立票據，錯誤時保留已發布的前案且不重試。 */
export async function runUiStrategies({ scenarios, profiles, prepare, preopen = false, lifecycle }) {
  if (typeof preopen !== 'boolean' || (lifecycle !== undefined && !Array.isArray(lifecycle))) throw Error('UI 預開或量測設定不符');
  const groups = planUiStrategies({ scenarios, profiles });
  const completed = [], names = new Set();
  let runId;
  /** 只讓相同隔離範圍的匿名案預開。前組成功與否由外層依序放行。 */
  async function execute(index, previous, signal) {
    const group = groups[index];
    const { strategy, scenarios:[s] } = group;
    let activeName;
    try {
      let host = await prepare(structuredClone(group));
      signal?.throwIfAborted();
      const { sessionName, preparation } = host;
      runId ??= preparation?.runId;
      if (!preparation || preparation.runId !== runId || preparation.groupId !== s.id ||
          preparation.session !== sessionName || preparation.version !== s.version ||
          typeof sessionName !== 'string' || names.has(sessionName.toLowerCase())) throw Error('UI 票據不符或工作階段重複');
      names.add(sessionName.toLowerCase());
      activeName = sessionName;
      if (preopen || lifecycle) {
        host = measureSession(host,group,lifecycle ?? [],() => {
          const next = groups[index+1]?.scenarios[0];
          if (preopen && next && s.role === 'anonymous' && next.role === 'anonymous' &&
              origin(s.url) === origin(next.url) && ['version','tenant','isolationId'].every(k=>s[k]===next[k])) {
            let release;
            const gate = new Promise(resolve => { release = resolve; });
            const controller = new AbortController();
            queued = { release, controller, result:execute(index+1,gate,controller.signal) };
          }
        },previous);
      }
      const rows = group.page ? await shared(host,group,signal) : await dedicated(host,strategy,s,signal);
      for (const row of rows) completed.push({ ...row, strategy, sessionName });
    } catch (cause) {
      const expected = group.scenarios.flatMap(item => item.batches?.map(batch => [item.id,batch.id]) ?? []);
      let index = 0;
      if (group.page && activeName && Array.isArray(cause?.completed)) {
        for (const row of cause.completed) {
          if (!row?.evidence || row.scenarioId !== expected[index]?.[0] || row.id !== expected[index]?.[1]) break;
          completed.push({ ...row, strategy, sessionName:activeName });
          index++;
        }
      }
      const error = new Error('UI 策略執行中斷：' + strategy + '/' + (expected[index]?.[0] ?? s.id), { cause });
      error.completed = completed;
      error.strategy = strategy;
      return error;
    }
  }
  let queued;
  for (let i=0; i<groups.length; i++) {
    const current = queued;
    queued = undefined;
    current?.release(true);
    const failure = await (current?.result ?? execute(i));
    if (failure) {
      if (queued) {
        queued.controller.abort();
        queued.release(false);
        failure.preopenError = await queued.result;
      }
      throw failure;
    }
  }
  return completed;
}
