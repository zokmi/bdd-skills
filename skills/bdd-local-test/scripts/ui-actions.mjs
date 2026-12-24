/** 建立單頁操作工具。函式可直接嵌入具名 CLI，不依賴外部變數。 */
export function createUiActions(page) {
  /** 只在一般操作前等待頁面、必要欄位與全部可見遮罩，使用同一逾時上限。 */
  async function waitReady({ ready, required, busy, timeout = 10000 }) {
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 120000) throw Error('等待上限無效');
    const end = Date.now() + timeout;
    /** 後續條件共用剩餘毫秒，避免傳入零而關閉逾時。 */
    const remaining = () => Math.max(1, end - Date.now());
    await ready.waitFor({ state: 'visible', timeout: remaining() });
    if (required) await required.waitFor({ state: 'visible', timeout: remaining() });
    const visible = busy?.filter({ visible: true });
    if (visible) await visible.first().waitFor({ state: 'hidden', timeout: remaining() });
    if (!await ready.isVisible() || (required && !await required.isVisible()) ||
        (visible && await visible.count())) throw Error('頁面尚未就緒');
  }

  /** 先檢查整份欄位描述及原生選項，避免部分輸入後才發現代碼無效。 */
  async function preflight(rows, write) {
    if (!Array.isArray(rows) || !rows.length) throw Error('缺少欄位');
    for (const [i, row] of rows.entries()) {
      const { locator, type = 'text', value } = row ?? {};
      try {
        if (typeof locator?.inputValue !== 'function' || !['text', 'select'].includes(type) ||
            typeof value !== 'string' || (write && typeof locator[type === 'select' ? 'selectOption' : 'fill'] !== 'function')) throw Error();
        if (write && type === 'select' && !await locator.evaluate((el, code) => {
          const matches = Array.from(el.options).filter(o => o.value === code);
          return el.tagName === 'SELECT' && !el.multiple && !el.matches(':disabled') &&
            matches.length === 1 && !matches[0].matches(':disabled');
        }, value, { timeout: 5000 })) throw Error();
      } catch {
        throw Error('欄位 ' + (i + 1) + ' 預檢失敗');
      }
    }
  }

  /** 填寫後核對原值，或只核對重開後的預期值。 */
  async function fields(rows, write) {
    await preflight(rows, write);
    for (const [i, { locator, type, value }] of rows.entries()) {
      try {
        if (write) {
          if (type === 'select') await locator.selectOption({ value }, { timeout: 5000 });
          else await locator.fill(value, { timeout: 5000 });
        }
        if (await locator.inputValue({ timeout: 5000 }) !== value) throw Error();
      } catch {
        throw Error('欄位 ' + (i + 1) + ' 核對失敗');
      }
    }
    return rows.length;
  }

  /** 在填表或點擊前拒絕無效的操作設定。 */
  function validateClick(button, match, beforeRelease, timeout) {
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 120000 ||
        typeof match !== 'function' || typeof button?.click !== 'function' ||
        (beforeRelease !== undefined && typeof beforeRelease?.click !== 'function')) throw Error('操作參數錯誤');
  }

  /** 點一次並追蹤同一請求的回應。指定第二個按鈕時，暫留 slot 真實回應直到點擊完成。 */
  async function clickAndWait(button, match, { beforeRelease, timeout = 10000 } = {}) {
    validateClick(button, match, beforeRelease, timeout);
    const slot = page.context()[Symbol.for('bdd-local-test.slot-routes')]?.current;
    if (beforeRelease && !slot?.holds) throw Error('需要支援暫留的 slot 轉送');
    const start = Date.now();
    let target, timer, resolve, reject, stopped = false;
    const events = [];
    const result = new Promise((ok, fail) => { resolve = ok; reject = fail; });
    const mark = step => events.push({ step, ms: Date.now() - start });
    let released = false;
    /** 不讓點擊錯誤中斷轉送，並讓本列明確失敗。 */
    async function hold() {
      if (stopped) return;
      mark('held');
      try {
        await beforeRelease.click({ timeout: Math.max(1, timeout - (Date.now() - start)) });
        released = true;
        mark('clicked');
      } catch {
        reject(Error('第二次操作失敗'));
      }
    }
    /** 以本頁新送出的請求物件配對，避免誤收前一列的回應。 */
    function onRequest(request) {
      try {
        const hit = match(request);
        if (typeof hit !== 'boolean') {
          Promise.resolve(hit).catch(() => {});
          throw Error();
        }
        if (!hit) return;
        if (target) return reject(Error('請求重複命中'));
        target = request;
        mark('request');
        if (beforeRelease) slot.holds.set(request, hold);
      } catch {
        reject(Error('請求比對失敗'));
      }
    }
    /** 僅回傳狀態與時序，業務成功須由呼叫端另判。 */
    function onResponse(response) {
      if (!target || response.request() !== target) return;
      if (beforeRelease && !released) return reject(Error('回應未經暫留'));
      mark('response');
      resolve({ status: response.status(), events });
    }
    /** 僅處理本列已命中的失敗請求。 */
    const failed = request => {
      if (request === target) reject(Error('請求失敗，先查回寫入結果'));
    };
    page.on('request', onRequest);
    page.on('response', onResponse);
    page.on('requestfailed', failed);
    try {
      timer = setTimeout(() => reject(Error('操作逾時，先查回寫入結果')), timeout);
      const first = Promise.resolve().then(() => button.click({ timeout }))
        .catch(() => { throw Error('首次操作失敗，先查回寫入結果'); });
      const [reply] = await Promise.all([result, first]);
      return reply;
    } finally {
      stopped = true;
      clearTimeout(timer);
      page.off('request', onRequest);
      page.off('response', onResponse);
      page.off('requestfailed', failed);
      if (target && beforeRelease) slot.holds.delete(target);
    }
  }

  /** 成功路徑只儲存一次，等待獨立成功訊號與重開完成後再核對。 */
  async function saveAndReopen({ rows, save, match, saved, reopen, loaded, expected = rows, timeout = 10000 }) {
    if (![saved, loaded].every(l => typeof l?.waitFor === 'function' && typeof l?.isVisible === 'function') ||
        typeof reopen?.click !== 'function' || !Array.isArray(expected) || !expected.length) throw Error('缺少重開條件');
    validateClick(save, match, undefined, timeout);
    if (expected !== rows) await preflight(expected, false);
    if (await saved.isVisible()) throw Error('儲存成功訊號已存在');
    await fields(rows, true);
    const reply = await clickAndWait(save, match, { timeout });
    if (reply.status < 200 || reply.status >= 300) throw Error('儲存回應異常 HTTP ' + reply.status);
    try {
      await saved.waitFor({ state: 'visible', timeout });
      if (await loaded.isVisible()) throw Error();
      await reopen.click({ timeout });
      await loaded.waitFor({ state: 'visible', timeout });
    } catch {
      throw Error('儲存或重開狀態未確認，先查回寫入結果');
    }
    return { ...reply, verified: await fields(expected, false) };
  }
  return { waitReady, fill: rows => fields(rows, true), verify: rows => fields(rows, false), clickAndWait, saveAndReopen };
}

/** 將可信、無外部閉包的情境函式包成 playwright-cli run-code 片段。 */
export function buildUiSnippet(scenario, locators) {
  if (typeof scenario !== 'function') throw Error('缺少情境函式');
  if (locators !== undefined) validateUiLocators(locators);
  const extra = locators === undefined ? '' : ', ' + JSON.stringify(locators);
  return 'async (page) => (' + scenario.toString() + ')(page, (' + createUiActions.toString() + ')(page)' + extra + ')';
}

/** 同一核准範圍內依原順序執行。呼叫端負責身分、業務斷言、截圖與證據落盤。 */
export function createRowRunner(plan, execute) {
  if (!Array.isArray(plan) || !plan.length || typeof execute !== 'function') throw Error('缺少實測列');
  const ids = new Set();
  /** 限定非空的列與前置代號。 */
  const valid = key => typeof key === 'string' && key.trim() && key.length <= 128;
  const rows = plan.map(({ id, requires = [] }) => {
    if (!valid(id) || ids.has(id) || !Array.isArray(requires) || !requires.every(valid)) throw Error('列或相依條件無效');
    ids.add(id);
    return { id, requires: [...requires], status: 'not-run', attempt: 0 };
  });
  const attempts = [];
  let start, running = false;

  /** 只接受明確解除的阻塞列。先前失敗、通過或寫入不明的列一律不自動重送。 */
  async function run(retry = []) {
    const blocked = rows.filter(row => row.status === 'blocked');
    if (running || rows.some(row => row.status === 'unknown') ||
        !Array.isArray(retry) || (start !== undefined && !retry.length) ||
        retry.some(id => !blocked.some(row => row.id === id))) throw Error('不可重送或重複啟動');
    running = true;
    start ??= performance.now();
    try {
      const paused = new Set(blocked.filter(row => !retry.includes(row.id)).map(row => row.blockedBy).filter(Boolean));
      for (const row of rows) {
        if (row.status !== 'not-run' && !retry?.includes(row.id)) continue;
        const dependency = row.requires.find(key => paused.has(key));
        if (dependency) {
          if (row.status === 'not-run') row.blockedBy = dependency;
          continue;
        }
        const began = performance.now();
        row.attempt++;
        delete row.blockedBy;
        row.status = 'unknown';
        try {
          const { status, blockedBy } = await execute(row.id, row.attempt);
          if (status === 'blocked' && row.requires.includes(blockedBy)) {
            row.blockedBy = blockedBy;
            paused.add(blockedBy);
            row.status = status;
          } else if (blockedBy === undefined && ['passed', 'failed', 'blocked'].includes(status)) {
            row.status = status;
          }
        } catch {
          // 例外可能發生在寫入之後，保留不明狀態。原始錯誤由實測組去敏留證。
        }
        attempts.push({ id: row.id, attempt: row.attempt, status: row.status,
          blockedBy: row.blockedBy, elapsedMs: Math.round(performance.now() - began) });
        if (row.status === 'unknown') break;
      }
      return structuredClone({ rows, attempts, elapsedMs: Math.round(performance.now() - start) });
    } finally {
      running = false;
    }
  }
  return { run: () => run(), resume: async ids => {
    if (start === undefined) throw Error('尚未開始');
    return run(ids);
  } };
}

/** 專案擴充只帶入定位名稱與文字，拒絕函式、巢狀設定及特殊屬性。 */
export function validateUiLocators(locators) {
  if (!locators || typeof locators !== 'object' || Array.isArray(locators) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(locators))) throw Error('定位設定無效');
  for (const [key, value] of Object.entries(locators)) {
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(key) || Object.hasOwn(Object.prototype, key) ||
        typeof value !== 'string' || !value.trim() || value.length > 512 || /[\x00-\x1f]/.test(value)) {
      throw Error('定位設定無效');
    }
  }
}
