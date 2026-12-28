import { measureWorker } from './run-handoff.mjs';
import { assertUiPage, captureEvidence } from './evidence-screenshot.mjs';
import { createToggleRunner, togglePlan } from './ui-toggle.mjs';
import { claimUiSession, waitForUiPreparation } from './ui-preparation.mjs';

const code = /^[A-Za-z0-9_.-]{1,96}$/;
const binding = ['url', 'session', 'version', 'role', 'tenant'];

/** 限定可序列化的 UI 操作，不允許清單帶入腳本或額外參數。 */
export function validateUiBatches(batches) {
  if (!Array.isArray(batches) || !batches.length || batches.length > 32) throw Error('需要 1 至 32 段 UI 操作');
  const seen = new Set();
  for (const batch of batches) {
    if (typeof batch.id !== 'string' || !code.test(batch.id) || seen.has(batch.id) ||
        Object.keys(batch).length !== 2 || !Array.isArray(batch.steps) || !batch.steps.length || batch.steps.length > 12) {
      throw Error('無效或重複的 UI 區段');
    }
    seen.add(batch.id);
    const ids = new Set();
    for (const step of batch.steps) {
      const { id, action, selector, expected } = step;
      if (typeof id !== 'string' || !code.test(id) || ids.has(id) ||
          !['click', 'visible', 'hidden', 'text'].includes(action) ||
          typeof selector !== 'string' || !selector.trim() || selector.length > 256 ||
          Object.keys(step).some(key => !['id', 'action', 'selector', 'expected'].includes(key)) ||
          (action === 'text' ? typeof expected !== 'string' || expected.length > 512 : 'expected' in step)) {
        throw Error('無效的 UI 步驟');
      }
      ids.add(id);
    }
    if (batch.steps.at(-1).action === 'click') throw Error('UI 區段必須以斷言結束');
  }
}

/** 只在具名 Playwright CLI 執行。步驟回傳代碼及結果，不回傳頁面或錯誤文字。 */
async function play(page, url, steps) {
  const rows = [];
  for (const { id, action, selector, expected } of steps) {
    try {
      if (page.url() !== url) throw Error();
      const locator = page.locator('css=' + selector);
      const timeout = 3000;
      if (action === 'click') {
        await locator.click({ timeout });
      } else {
        await locator.waitFor({ state: action === 'hidden' ? 'hidden' : 'visible', timeout });
        if (action === 'text' && (await locator.innerText({ timeout })).trim() !== expected) throw Error();
      }
      if (page.url() !== url) throw Error();
      rows.push({ id, passed: true });
    } catch {
      rows.push({ id, passed: false });
      break;
    }
  }
  return rows;
}

/** 以固定程式和 JSON 字面值組裝一段操作，保留 Windows 命令列餘量。 */
function script(url, steps, guard) {
  const action = '(' + play.toString() + ')(page,' + JSON.stringify(url) + ',' + JSON.stringify(steps) + ')';
  const source = guard
    ? 'async page => {await (' + assertUiPage.toString() + ')(page,' + JSON.stringify(guard) + ');return ' + action + '}'
    : 'async page => ' + action;
  if (source.length > 14000) throw Error('請將 UI 操作拆為較短區段');
  return source;
}

/** 只在匿名靜態頁重載，前後均核對身分、儲存與分頁，僅回傳公開的本機服務識別。 */
async function reloadPage(page, { initialAbsent, ...guard }, check) {
  const context = page.context();
  const clean = async () => {
    await check(page, guard);
    // 單次重設的儲存檢查互不相依，全部成功後才可繼續。
    const [cookies, storage] = await Promise.all([context.cookies(), page.evaluate(async () => {
      const [databases, cachesFound] = await Promise.all([indexedDB.databases(), caches.keys()]);
      return localStorage.length + sessionStorage.length + databases.length + cachesFound.length;
    })]);
    if (cookies.length || storage) {
      throw Error('UI 工作階段有殘留狀態');
    }
  };
  await clean();
  const response = await page.reload({ waitUntil: 'domcontentloaded', timeout: 15000 });
  if (!response?.ok() || response.url() !== guard.url || response.request().redirectedFrom()) throw Error('UI 重載目標不符');
  await page.locator('css=' + guard.visible).waitFor({ state: 'visible', timeout: 15000 });
  // 等待服務與儲存核對完成後才檢查初始畫面，避免漏掉延遲恢復的狀態。
  const [address] = await Promise.all([response.serverAddr(), clean()]);
  if (await page.locator('css=' + initialAbsent).count() !== 0) throw Error('UI 初始狀態不符');
  const headers = response.headers();
  return { run: headers['x-run'], build: headers['x-build'], ip: address?.ipAddress };
}

/** 在下一案操作前由宿主獨立核實本次回應。無法驗證時不得回退重送。 */
function inlineReset(verifyReload, guard) {
  const source = 'async page => (' + reloadPage.toString() + ')(page,' + JSON.stringify(guard) + ',' + assertUiPage.toString() + ')';
  return async (session, target, scenarioId) => {
    const reply = await session.run('run-code', source);
    let receipt;
    try { receipt = JSON.parse(reply.result); } catch { throw Error('UI 重載回執不符'); }
    if (receipt?.ip !== '127.0.0.1' || ![receipt.run, receipt.build].every(v => typeof v === 'string' && code.test(v))) {
      throw Error('UI 重載服務不符');
    }
    return verifyReload(session, { run: receipt.run, build: receipt.build, ip: receipt.ip }, scenarioId);
  };
}

/** 逐條比對回執順序與完整性，只保留已核准的代碼。 */
function checkReceipt(raw, batch) {
  let rows;
  try { rows = JSON.parse(raw); } catch { throw Error('無效的 UI 回執'); }
  if (!Array.isArray(rows) || rows.length > batch.steps.length) throw Error('無效的 UI 回執');
  const steps = [];
  for (const [index, row] of rows.entries()) {
    if (row?.id !== batch.steps[index].id || typeof row.passed !== 'boolean') throw Error('UI 回執順序或結論錯誤');
    steps.push({ id: row.id, passed: row.passed });
    if (!row.passed) {
      throw Object.assign(Error('UI 步驟失敗：' + batch.id + '/' + row.id), { batchId: batch.id, stepId: row.id, steps });
    }
  }
  if (steps.length !== batch.steps.length) throw Error('缺少 UI 步驟回執');
  return steps;
}

/** 比對即時路由、版本、具名工作階段及身分。 */
async function checkTarget(verify, session, target) {
  const actual = await verify(session);
  if (session.name !== target.session || binding.some(key => actual?.[key] !== target[key])) {
    throw Error('UI 目標或身分已改變');
  }
}

/** 並行準備空白瀏覽器與本組前置。只有雙方就緒才能進入目標頁，同組依序執行及留證。 */
export async function runUiBatches(options) {
  return execute(options);
}

/** 同組匿名唯讀情境預開一次瀏覽器，逐案重設、核對並分開留證。 */
export async function runUiScenarios({ scenarios, reset, evidence, inlineChecks, localToggle, ...options }) {
  const local = localToggle !== undefined;
  if (local && (inlineChecks !== undefined || reset !== undefined || options.verify !== undefined)) {
    throw Error('局部重設不得混用其他重設或核對模式');
  }
  let inline;
  if (inlineChecks !== undefined) {
    if (!evidence || reset !== undefined || options.verify !== undefined || typeof inlineChecks?.verifyReload !== 'function' ||
        ![evidence.visible, evidence.absent, inlineChecks.initialAbsent].every(v => typeof v === 'string' && v.trim() && v.length <= 256)) {
      throw Error('合併操作核對設定不符');
    }
    const { visible, absent } = evidence;
    inline = { visible, absent, initialAbsent: inlineChecks.initialAbsent, verifyReload: inlineChecks.verifyReload };
    options.verify = evidence.verifyHost;
  }
  if (!options.preparation || (!local && !inline && typeof reset !== 'function') || !Array.isArray(scenarios) ||
      !scenarios.length || scenarios.length > 32) throw Error('需要票據、重設回呼及 1 至 32 個情境');
  const ids = new Set();
  const owners = new Map();
  const batches = scenarios.flatMap(({ id, batches }) => {
    if (typeof id !== 'string' || !code.test(id) || ids.has(id)) throw Error('情境識別碼無效或重複');
    ids.add(id);
    validateUiBatches(batches);
    for (const batch of batches) owners.set(batch.id, id);
    return batches;
  });
  if (evidence !== undefined) {
    if (!evidence || (evidence.combine!==undefined && typeof evidence.combine!=='boolean') ||
        options.capture !== undefined || typeof evidence.verifyHost !== 'function' ||
        typeof evidence.options !== 'function' || ![evidence.root, evidence.visible, evidence.absent]
          .every(v => typeof v === 'string' && v.trim())) throw Error('合併取證設定不符');
    const { root, visible, absent, verifyHost, options: settings, combine } = evidence;
    if (inline) inline.combine=combine;
    options.capture = (session, id, target) => {
      const final = inline && id===batches.at(-1).id && typeof session.finish==='function';
      const runner = final ? {run:session.finish.bind(session)} : session;
      return captureEvidence(runner, root, settings(id), {
        url: target.url, visible, absent, timed:combine, verifyHost: () => checkTarget(verifyHost, session, target),
      });
    };
  }
  const toggle = local ? togglePlan(localToggle, evidence, scenarios) : undefined;
  if (inline?.combine) {
    /** 宿主保留原工作階段身分，只合併同一段唯讀斷言與取證。 */
    inline.capture=async (session,batch,target,action,last)=>{
      let steps;
      const runner={
        async run(command,shot) {
          const source='async page=>{const steps=await ('+action+')(page);'+
            'if(steps.some(s=>!s.passed))return {steps};return {steps,receipt:await ('+shot+')(page)}}';
          if (source.length>14000) throw Error('合併操作命令過長');
          const reply=last && typeof session.finish==='function'
            ? await session.finish(command,source) : await session.run(command,source);
          let row;
          try { row=JSON.parse(reply.result); } catch { throw Error('唯讀取證回執無效'); }
          steps=checkReceipt(JSON.stringify(row?.steps),batch);
          return {result:JSON.stringify(row.receipt)};
        },
      };
      const image=await captureEvidence(runner,evidence.root,evidence.options(batch.id),{
        url:target.url,visible:evidence.visible,absent:evidence.absent,timed:true,
        verifyHost:()=>checkTarget(evidence.verifyHost,session,target),
      });
      return {steps,evidence:image};
    };
  }
  if (toggle) options.verify = toggle.verifyHost;
  return execute({ ...options, batches }, { owners, reset, inline, toggle, combined: Boolean(evidence) });
}

/** 共用單案與多案的導覽、執行及清理，只有多案模式需要代理接手訊號。 */
async function execute({ sessionName, preparation, preparationSignal, timeoutMs, openBlank, ready, connect, verify, capture, batches }, group) {
  const plan = structuredClone(batches);
  const ticket = preparation === undefined ? undefined : Object.freeze({ ...preparation });
  validateUiBatches(plan);
  if (ticket && ticket.session !== sessionName) throw Error('準備票據與工作階段不符');
  if (typeof sessionName !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(sessionName) ||
      ![openBlank, ready, connect, verify, capture].every(fn => typeof fn === 'function')) {
    throw Error('需要具名工作階段與完整 UI 執行端');
  }
  if (group) claimUiSession(ticket);
  const results = [];
  const controller = new AbortController();
  const signal = preparationSignal ? AbortSignal.any([controller.signal, preparationSignal]) : controller.signal;
  signal.throwIfAborted();
  const [opened, prepared] = await Promise.allSettled([
    measureWorker('browserStart', () => openBlank(sessionName)).catch(error => {
      controller.abort();
      throw error;
    }),
    measureWorker('planning', async () => {
      if (ticket) await waitForUiPreparation(ticket, timeoutMs, signal, Boolean(group));
      signal.throwIfAborted();
      return ready();
    }),
  ]);
  if (opened.status === 'rejected') throw opened.reason;
  const session = opened.value;
  let failure;
  try {
    if (prepared.status === 'rejected') throw prepared.reason;
    const target = Object.freeze({ ...prepared.value });
    if (group && target.role !== 'anonymous') throw Error('跨情境重用限匿名操作');
    if (binding.some(key => typeof target[key] !== 'string' || !target[key].trim()) ||
        target.session !== sessionName || session.name !== sessionName ||
        (ticket && ticket.version !== target.version)) throw Error('UI 前置核對不完整');
    const url = new URL(target.url);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        url.search || url.hash || url.href !== target.url) throw Error('需要不含憑證、查詢及片段的固定頁面');
    let guard;
    if (group?.toggle && url.hostname !== '127.0.0.1') throw Error('局部重設限本機隔離前台');
    if (group?.inline) {
      if (url.hostname !== '127.0.0.1') throw Error('合併操作限本機隔離前台');
      const { visible, absent, initialAbsent, verifyReload } = group.inline;
      guard = { url: target.url, visible, absent };
      group.reset = inlineReset(verifyReload, { ...guard, initialAbsent });
    }
    const scripts = plan.map((batch, i) => script(target.url, batch.steps,
      guard && i === 0 ? { ...guard, initialAbsent: group.inline.initialAbsent } : guard));
    await measureWorker('route', () => connect(session, target));
    const runToggle = group?.toggle && createToggleRunner(group.toggle, session, target,
      () => checkTarget(verify, session, target), checkReceipt);
    for (const [i, batch] of plan.entries()) {
      const scenarioId = group?.owners.get(batch.id);
      if (runToggle) {
        const result = await measureWorker('uiAction', () => runToggle(batch, scripts[i], plan[i + 1]));
        results.push({ id: batch.id, scenarioId, ...result });
        continue;
      }
      if (group && i && scenarioId !== results.at(-1).scenarioId) {
        await checkTarget(verify, session, target);
        const clean = await measureWorker('route', () => group.reset(session, target, scenarioId));
        if (clean !== true) throw Error('未確認情境初始狀態');
      }
      await checkTarget(verify, session, target);
      if (group?.inline?.capture && batch.steps.every(step=>step.action!=='click')) {
        const row=await measureWorker('uiAction',()=>group.inline.capture(session,batch,target,scripts[i],i===plan.length-1));
        results.push({id:batch.id,scenarioId,...row});
        continue;
      }
      const steps = await measureWorker('uiAction', async () => {
        const reply = await session.run('run-code', scripts[i]);
        return checkReceipt(reply.result, batch);
      });
      if (!group?.combined) await checkTarget(verify, session, target);
      const evidence = await measureWorker('evidence', () => group?.combined
        ? capture(session, batch.id, target) : capture(session, batch.id));
      if (!evidence) throw Error('缺少 UI 留證');
      results.push({ id: batch.id, steps, evidence, ...(group ? { scenarioId } : {}) });
    }
  } catch (error) {
    failure = error instanceof Error ? error : Error('UI 執行中斷');
  }
  let problem = failure;
  try { await session.close(); }
  catch (error) {
    problem = failure
      ? new AggregateError([failure, error], 'UI 操作與清理均失敗')
      : new Error(error instanceof Error ? error.message : 'UI 清理失敗', { cause: error });
  }
  if (problem) {
    if (!Object.isExtensible(problem)) problem = new Error(problem.message, { cause: problem });
    if (failure?.stepId) {
      const { batchId, stepId, steps } = failure;
      Object.assign(problem, { batchId, stepId, steps });
    }
    throw Object.assign(problem, { completed: results });
  }
  return results;
}
