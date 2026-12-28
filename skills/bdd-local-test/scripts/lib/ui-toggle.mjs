import { assertUiPage, captureEvidence } from './evidence-screenshot.mjs';

/** 限定固定頁面上的單次可逆按鈕，每個情境各一段。 */
export function togglePlan(localToggle, evidence, scenarios) {
  const { scope, initialAbsent } = localToggle ?? {};
  if (!evidence || ![scope, initialAbsent, evidence.visible, evidence.absent].every(
    v => typeof v === 'string' && v.trim() && v.length <= 256)) throw Error('局部重設條件不完整');
  for (const { batches } of scenarios) {
    const steps = batches[0].steps;
    if (batches.length !== 1 || steps.filter(step => step.action === 'click').length !== 1 ||
        steps[0].action === 'click') throw Error('局部重設限單段、先斷言再切換一次');
  }
  const { visible, absent, root, options, verifyHost } = evidence;
  return { scope, initialAbsent, visible, absent, root, options, verifyHost, timed:evidence.combine===true };
}

/** 在同一個 run-code 內確認初始狀態、執行斷言、遮罩取證並使用同一按鈕還原。 */
async function togglePage(page, config, check, act, capture) {
  const { scope, initialAbsent, selector, baseline, guard } = config;
  const area = page.locator('css=' + scope);
  const button = page.locator('css=' + selector);
  const answer = page.locator('css=' + initialAbsent);
  const clean = async () => {
    await check(page, guard);
    const [cookies, storage] = await Promise.all([page.context().cookies(), page.evaluate(async () => {
      const [db, keys] = await Promise.all([indexedDB.databases(), caches.keys()]);
      return localStorage.length + sessionStorage.length + db.length + keys.length;
    })]);
    if (cookies.length || storage) {
      throw Error('局部重設偵測到儲存狀態');
    }
  };
  const snapshot = async () => {
    await clean();
    if (await answer.count() !== 0) throw Error('局部重設未回到初始畫面');
    return area.evaluate(async (node, css) => {
      const matches = document.querySelectorAll(css);
      if (document.activeElement !== document.body || matches.length !== 1 || !node.contains(matches[0]) || matches[0].tagName !== 'BUTTON' ||
          matches[0].form || node.querySelector('form,input,textarea,select,iframe,[contenteditable]')) {
        throw Error('局部重設限無表單的單一按鈕');
      }
      const data = new TextEncoder().encode(node.outerHTML);
      const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
      return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    }, selector);
  };
  const before = await snapshot();
  if (baseline && baseline !== before) throw Error('前案狀態已改變');
  const position = await page.evaluate(() => [window.scrollX, window.scrollY]);
  const original = await button.elementHandle({ timeout: 3000 });
  try {
    const steps = await act(page);
    if (steps.some(step => !step.passed)) return { steps };
    await clean();
    if (await answer.count() !== 1 || !await answer.isVisible()) throw Error('展開狀態不符');
    const receipt=await capture(page);
    await clean();
    if (await answer.count() !== 1 || !await answer.isVisible()) throw Error('取證期間展開狀態改變');
    const same = await original.evaluate((node, css) => {
      const matches = document.querySelectorAll(css);
      return matches.length === 1 && matches[0] === node && !node.form;
    }, selector);
    if (!same) throw Error('切換按鈕已改變');
    await original.click({ timeout: 3000 });
    // 由同一個按鈕控制代碼依序失焦與還原捲動位置，避免額外往返。
    await original.evaluate((node, [left, top]) => {
      node.blur();
      window.scrollTo({ left, top, behavior: 'instant' });
      if (window.scrollX !== left || window.scrollY !== top) throw Error('捲動位置未還原');
    }, position);
    if (await snapshot() !== before) throw Error('局部重設指紋不符');
    return { steps, baseline: before, restored: true, receipt };
  } finally { await original.dispose(); }
}

/** 純設定回呼可與前案檔案驗證重疊，失敗留到下一案回報。 */
function prepare(settings, id) {
  return Promise.resolve().then(() => settings(id)).then(value => ({ value }), error => ({ error, failed: true }));
}

/** 逐案重用原取證的暫存、驗檔及發布機制，未完成還原不得發布或接續。 */
export function createToggleRunner(plan, session, target, verifyHost, checkReceipt) {
  const { scope, initialAbsent, visible, absent, root, options } = plan;
  const guard = { url: target.url, visible, absent };
  let baseline, prepared;
  return async (batch, action, next) => {
    const settings = await (prepared ?? prepare(options, batch.id));
    if (settings.failed) throw settings.error;
    const selector = batch.steps.find(step => step.action === 'click').selector;
    const config = { scope, initialAbsent, selector, baseline, guard };
    let steps;
    const combined = {
      async run(command, capture) {
        const source = 'async page => (' + togglePage.toString() + ')(page,' + JSON.stringify(config) +
          ',' + assertUiPage.toString() + ',' + action + ',' + capture + ')';
        if (source.length > 14000) throw Error('合併操作命令過長');
        const reply = !next && typeof session.finish==='function'
          ? await session.finish(command,source) : await session.run(command,source);
        let row;
        try { row = JSON.parse(reply.result); } catch { throw Error('局部重設回執無效'); }
        steps = checkReceipt(JSON.stringify(row?.steps), batch);
        if (row.restored !== true || typeof row.baseline !== 'string' || !/^[0-9a-f]{64}$/.test(row.baseline) ||
            (baseline && row.baseline !== baseline)) throw Error('局部重設回執不符');
        baseline = row.baseline;
        if (next) prepared = prepare(options, next.id);
        return {result:JSON.stringify(row.receipt)};
      },
    };
    const evidence = await captureEvidence(combined, root, settings.value, { ...guard, verifyHost, timed:plan.timed });
    return { steps, evidence, restored: true, baseline };
  };
}
