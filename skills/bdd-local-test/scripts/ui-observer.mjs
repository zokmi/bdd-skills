/** 在已核准的 Playwright 流程中辨識原生欄位。只讀結構，不回傳欄位內容。 */
function inspectControls({ stage, id }) {
  /** 只接受一個符合條件的元素。 */
  function one(elements) {
    if (elements.length !== 1) throw Error('控制項缺少或不唯一');
    return elements[0];
  }
  /** 保留靜態識別名稱，不保留資料值、索引或自動生成的序號。 */
  function key(value) {
    if (!/^[A-Za-z][A-Za-z_-]{0,63}$/.test(value) || Object.hasOwn(Object.prototype, value)) throw Error('控制項缺少穩定名稱');
    return value;
  }
  /** 在操作所屬的容器內確認選擇器只命中原元素。 */
  function locator(el, root = document) {
    const css = !el.id && !el.name && el.getAttribute('type') === 'submit' ? el.localName + '[type=submit]'
      : el.id ? '#' + key(el.id) : el.name ? el.localName + '[name="' + key(el.name) + '"]'
      : el.localName + '.' + key(one([...el.classList]));
    if (one(root.querySelectorAll(css)) !== el) throw Error('控制項不符');
    return css;
  }
  if (stage === 'login') {
    const password = one(document.querySelectorAll('input[type=password]'));
    const form = password.form;
    if (!form) throw Error('找不到登入表單');
    return {
      passwordSelector: locator(password),
      usernameSelector: locator(one(form.querySelectorAll('input:not([type]),input[type=text],input[type=email]'))),
      submitSelector: locator(one(form.querySelectorAll('button[type=submit],input[type=submit]'))),
    };
  }
  if (stage === 'search') {
    const input = one([...document.querySelectorAll('input:not([type]),input[type=text],input[type=search]')]
      .filter(e => e.getClientRects().length && e.value === id));
    const row = one([...document.querySelectorAll('tbody tr')].filter(r =>
      [...r.cells].some(c => c.textContent.trim() === id && c.matches('th,[class*=id],[data-key]'))));
    const cell = one([...row.cells].filter(c => c.textContent.trim() === id && c.matches('th,[class*=id],[data-key]')));
    return { input: locator(input), submit: locator(one(document.querySelectorAll('button#search,button[name=search],form[role=search] button[type=submit]'))),
      row: locator(row.closest('table')) + ' tbody tr', key: locator(cell, row),
      edit: locator(one(row.querySelectorAll('button.edit,button[name=edit]')), row) };
  }
  if (stage === 'editor') {
    const editor = one([...document.querySelectorAll('[data-id]')].filter(e => e.dataset.id === id && e.getClientRects().length));
    const fields = {};
    for (const el of editor.querySelectorAll('input:not([type]),input[type=text],textarea,select')) {
      if (!el.getClientRects().length || el.disabled || el.readOnly || el.multiple) continue;
      const name = key(el.name || el.id);
      if (Object.hasOwn(fields, name)) throw Error('表單欄位重複');
      fields[name] = { selector: locator(el, editor), type: el.localName === 'select' ? 'select' : 'text' };
    }
    if (!Object.keys(fields).length) throw Error('缺少表單欄位');
    const signal = one(document.querySelectorAll('output#saved,[role=status][data-saved]'));
    if (signal.getClientRects().length) throw Error('已有成功訊號');
    return { loaded: locator(editor) + '[data-id="{id}"]', fields,
      save: locator(one(editor.querySelectorAll('button#save,button[name=save],button[type=submit]')), editor),
      saved: locator(signal) };
  }
  throw Error('未知操作');
}

/** 每個代表列各建立一次，只使用同一頁面完成的回應，不自行點擊、登入或重送。 */
export function createUiObserver(page, { origin, apiOrigin = origin, id }) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,96}$/.test(id)) throw Error('識別碼無效');
  for (const value of [origin, apiOrigin]) {
    const url = new URL(value);
    if (url.origin !== value || !(url.protocol === 'https:' ||
        (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) throw Error('來源無效');
  }
  const profile = { version: 1 };
  const observed = new WeakSet();
  const changes = new WeakSet();
  let editor;
  /** 只記錄請求物件身分，不留 URL 或內容。 */
  function track(req) {
    observed.add(req);
    if (editor) changes.add(req);
  }
  page.on('request', track);
  /** 只接受核對過的來源和不帶查詢值的穩定頁面。 */
  function path() {
    const url = new URL(page.url());
    if (url.origin !== origin || url.href !== origin + url.pathname ||
        !/^\/[a-zA-Z_/-]*$/.test(url.pathname) || url.pathname.includes('//')) throw Error('頁面來源或路徑不符');
    return url.pathname;
  }
  /** 驗證同頁、同一 API 與成功回應，不保存本文或查詢值。 */
  function request(response) {
    const req = response.request();
    const url = new URL(response.url());
    if (!observed.has(req) || !response.ok() || req.frame() !== page.mainFrame() || url.origin !== apiOrigin ||
        !['xhr', 'fetch'].includes(req.resourceType())) throw Error('操作回應不符');
    return { req, url, method: req.method() };
  }
  return {
    /** 代表列結束或失敗時移除監聽。 */
    dispose() { page.off('request', track); },
    /** 在已確認的登入頁擷取原生表單結構。 */
    async login() {
      const route = path();
      if (profile.login || profile.page) throw Error('非首次登入');
      const controls = await page.evaluate(inspectControls, { stage: 'login' });
      if (route !== path()) throw Error('登入頁已切換');
      profile.login = { path: route, ...controls };
    },
    /** 查詢成功且唯一清單列已顯示後，核實請求欄位與主鍵。 */
    async search(response) {
      const route = path();
      const { req, url, method } = request(response);
      if (profile.search || !['GET','POST'].includes(method) || !/^\/[A-Za-z_/-]+$/.test(url.pathname) ||
          url.pathname.includes('//') || (method === 'POST' && url.search)) throw Error('搜尋路徑不符');
      const fields = method === 'GET' ? [...url.searchParams] : Object.entries(req.postDataJSON());
      const matches = fields.filter(([, value]) => String(value) === id);
      const query = matches[0]?.[0];
      if (matches.length !== 1 || !/^[A-Za-z][A-Za-z_-]{0,63}$/.test(query) ||
          fields.filter(([k]) => k === query).length !== 1) throw Error('搜尋條件不唯一');
      const controls = await page.evaluate(inspectControls, { stage: 'search', id });
      if (route !== path()) throw Error('清單頁已切換');
      profile.page = { path: route, ready: controls.input };
      profile.search = { ...controls, method, path: url.pathname, query };
    },
    /** 編輯視窗載入同一筆資料後辨識可操作控制項。 */
    async editor() {
      if (!profile.page || profile.page.path !== path() || editor) throw Error('編輯狀態不符');
      editor = await page.evaluate(inspectControls, { stage: 'editor', id });
    },
    /** 只接受本次成功訊號和綁定該筆 ID 的寫入路徑。 */
    async saved(response) {
      const { req, url, method } = request(response);
      const parts = url.pathname.split('/');
      if (!editor || !changes.has(req) || profile.form || profile.page.path !== path() || !['PUT','PATCH','POST'].includes(method) ||
          url.search || parts.filter(v => v === id).length !== 1 ||
          parts.slice(1).some(v => v !== id && !/^[A-Za-z_-]+$/.test(v)) ||
          !await page.locator(editor.saved).isVisible()) throw Error('儲存結果未確認');
      profile.form = { ...editor, method, path: parts.map(v => v === id ? '{id}' : v).join('/') };
    },
    /** 輸出完成核對的操作設定，進入編輯而未核對成功時拒絕發布。 */
    profile() {
      if (!profile.search || (editor && !profile.form)) throw Error('操作尚未完成');
      return structuredClone(profile);
    },
  };
}
