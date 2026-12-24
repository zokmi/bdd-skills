import { lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createUiActions, validateUiLocators } from '../ui-actions.mjs';

const example = new URL('../../assets/examples/project-ui.json', import.meta.url);
const scope = ['environment', 'tenant', 'role', 'account', 'session'];
const name = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/** 僅接受宣告的欄位，不在錯誤訊息回顯原始設定。 */
function keys(value, required, optional = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      !required.every(k => Object.hasOwn(value, k)) ||
      Object.keys(value).some(k => !required.includes(k) && !optional.includes(k))) throw Error('專案操作欄位不符');
}

/** 限定設定中的定位器與路徑為簡短單行字串。 */
function strings(value, names) {
  for (const key of names) {
    const s = value[key];
    if (typeof s !== 'string' || !s.trim() || s.length > 512 || /[\x00-\x1f]/.test(s)) throw Error('專案操作參數無效');
  }
}

/** 設定不帶 origin、查詢值或跨站目的地。 */
function section(value, fields, optional = []) {
  keys(value, fields, optional);
  strings(value, Object.keys(value).filter(k => k !== 'fields'));
  if (fields.includes('path') && !/^\/(?!\/)[^\\?#\s]*$/.test(value.path)) throw Error('需要站內相對路徑');
}

/** 核對可版控的專案設定，不接受憑證、測資或可執行程式。 */
export function validateProfile(p) {
  keys(p, ['version', 'page'], ['login', 'search', 'form', 'locators']);
  if (p.version !== 1) throw Error('不支援的專案操作版本');
  section(p.page, ['path', 'ready'], ['required', 'busy']);
  if (Object.hasOwn(p, 'locators')) validateUiLocators(p.locators);
  if (Object.hasOwn(p, 'login')) section(p.login, ['path', 'usernameSelector', 'passwordSelector', 'submitSelector']);
  if (Object.hasOwn(p, 'search')) {
    section(p.search, ['input', 'submit', 'method', 'path', 'query', 'row', 'key', 'edit']);
    if (!['GET', 'POST'].includes(p.search.method) || !name.test(p.search.query)) throw Error('搜尋條件無效');
  }
  if (Object.hasOwn(p, 'form')) {
    section(p.form, ['loaded', 'save', 'saved', 'method', 'path', 'fields']);
    const f = p.form;
    if (!p.search || !['PUT', 'PATCH', 'POST'].includes(f.method) ||
        !f.path.includes('{id}') || !f.loaded.includes('{id}')) throw Error('表單需綁定資料 ID');
    const names = Object.keys(f.fields ?? {});
    if (!names.length || !names.every(k => name.test(k))) throw Error('表單欄位無效');
    for (const field of Object.values(f.fields)) {
      section(field, ['selector', 'type']);
      if (!['text', 'select'].includes(field.type)) throw Error('表單類型無效');
    }
  }
  return p;
}

/** 只接受本輪核實的 HTTPS 或本機 HTTP 來源。 */
function checkOrigin(origin) {
  const url = URL.canParse(origin) && new URL(origin);
  if (!url || url.origin !== origin || !(url.protocol === 'https:' ||
      (url.protocol === 'http:' && /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(url.hostname)))) throw Error('來源無效');
}

/** 交由既有 Windows 認證管理員登入流程處理，每輪重新指定範圍。 */
export function loginArgs(profile, origin, options) {
  const { login } = validateProfile(profile);
  if (!login) throw Error('未設定登入表單');
  checkOrigin(origin);
  strings(options, scope);
  return ['login', '--url', origin + login.path, ...scope.flatMap(k => ['--' + k, options[k]]),
    '--username-selector', login.usernameSelector, '--password-selector', login.passwordSelector,
    '--submit-selector', login.submitSelector];
}

/** 在具名 CLI 執行，只回傳步驟與計數，不回傳本輪欄位值。 */
async function projectFlow(page, ui, { action, origin, apiOrigin, view, search, form, input }) {
  const timeout = 8000;
  const url = new URL(view.path, origin).href;
  const ready = page.locator(view.ready);
  /** 導向登入頁或頁面已切換時停止。 */
  const guard = async () => {
    if (page.url() !== url || !await ready.isVisible()) throw Error('頁面或登入狀態不符');
  };
  if (new URL(page.url()).origin !== origin) throw Error('工作階段來源不符');
  if (page.url() !== url) await page.goto(url, { timeout });
  await ui.waitReady({ ready, required: view.required && page.locator(view.required),
    busy: view.busy && page.locator(view.busy), timeout });
  await guard();
  if (action === 'open') return { action };
  const { id, values } = input;
  /** 比對本輪核實的 API，排除其他來源與 HTTP 方法。 */
  const target = (r, method, path) => {
    const u = new URL(r.url());
    return r.method() === method && u.origin === apiOrigin && u.pathname === path;
  };
  const key = page.locator(search.key).and(page.getByText(id, { exact: true }));
  const row = page.locator(search.row).filter({ has: key });
  const edit = row.locator(search.edit);
  const field = page.locator(search.input);
  await field.waitFor({ state: 'visible', timeout });
  await guard();
  await ui.fill([{ locator: field, value: id }]);
  const reply = await ui.clickAndWait(page.locator(search.submit), r => {
    if (!target(r, search.method, search.path)) return false;
    if (search.method === 'GET') {
      const ids = new URL(r.url()).searchParams.getAll(search.query);
      return ids.length === 1 && ids[0] === id;
    }
    return String(r.postDataJSON()?.[search.query] ?? '') === id;
  }, { timeout });
  if (reply.status < 200 || reply.status >= 300) throw Error('搜尋請求失敗');
  await row.waitFor({ state: 'visible', timeout });
  await guard();
  if (await row.count() !== 1) throw Error('搜尋未唯一命中');
  if (action === 'search') return { action, ...reply };
  /** 將受限的識別碼帶入表單定位器與請求路徑。 */
  const bind = value => value.replaceAll('{id}', id);
  const loaded = page.locator(bind(form.loaded));
  if (await loaded.isVisible()) throw Error('表單已開啟');
  await edit.click({ timeout });
  await loaded.waitFor({ state: 'visible', timeout });
  await guard();
  const rows = Object.entries(values).map(([key, value]) => {
    const { selector, type } = form.fields[key];
    return { locator: loaded.locator(selector), type, value };
  });
  if (action === 'verify') return { action, verified: await ui.verify(rows) };
  const result = await ui.saveAndReopen({
    rows, save: loaded.locator(form.save), match: r => target(r, form.method, bind(form.path)),
    saved: page.locator(form.saved), reopen: edit, loaded, timeout,
  });
  await guard();
  return { action, ...result };
}

/** 由已核對的設定與本輪輸入建立獨立片段，定位器只作資料傳遞。 */
export function buildProjectUi(profile, action, origin, input, apiOrigin = origin) {
  const { page: view, search, form } = validateProfile(profile);
  checkOrigin(origin);
  checkOrigin(apiOrigin);
  const useForm = ['verify', 'save'].includes(action);
  if (!useForm && !['open', 'search'].includes(action)) throw Error('未知專案操作');
  if (action !== 'open') {
    keys(input, useForm ? ['id', 'values'] : ['id']);
    if (!search || typeof input.id !== 'string' || !/^[A-Za-z0-9_-]{1,96}$/.test(input.id)) throw Error('搜尋 ID 無效');
  } else if (input !== undefined) throw Error('開頁不需要測資');
  if (useForm) {
    if (!form) throw Error('未設定表單');
    keys(input.values, [], Object.keys(form.fields));
    if (!Object.keys(input.values).length || Object.values(input.values).some(v => typeof v !== 'string')) throw Error('表單輸入無效');
  }
  const data = JSON.stringify({ action, origin, apiOrigin, view, search: action === 'open' ? undefined : search,
    form: useForm ? form : undefined, input });
  return 'async page => (' + projectFlow.toString() + ')(page, (' + createUiActions.toString() +
    ')(page), JSON.parse(' + JSON.stringify(data) + '))';
}

/** 讀取本輪指定的 JSON，解析失敗不回顯檔案內容。 */
function read(file) {
  try { return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch { throw Error('無法讀取專案設定或本輪輸入'); }
}

/** 僅探索目前 checkout 內固定目錄的直接子檔，拒絕連結、無效設定與多重命中。 */
function discover(page) {
  const folder = 'tests/bdd-ui';
  const matches = [];
  try {
    for (const path of ['tests', folder]) {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat) return { status: 'missing' };
      if (!stat.isDirectory() || stat.isSymbolicLink()) return { status: 'invalid' };
    }
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (!entry.name.endsWith('.json')) continue;
      if (!entry.isFile() || entry.isSymbolicLink()) return { status: 'invalid' };
      const file = folder + '/' + entry.name;
      const profile = validateProfile(read(file));
      if (page === undefined || profile.page.path === page) matches.push({ file, profile });
    }
  } catch {
    return { status: 'invalid' };
  }
  if (matches.length !== 1) return { status: matches.length ? 'ambiguous' : 'missing' };
  return { status: 'matched', ...matches[0] };
}

/** 儲存已核對的代表列設定。已有設定時只回報命中，不合併或覆寫。 */
export async function publishUiProfile(profile) {
  const { page } = validateProfile(profile);
  const found = discover(page.path);
  if (found.status === 'matched') return { status: found.status, file: found.file };
  if (found.status !== 'missing') throw Error('設定不唯一或無效');
  const { storePage } = await import('./layout-waits.mjs');
  return { status: 'created', file: storePage(profile) };
}

/** 初始化、核對、登入、學習設定或產生本輪具名 Playwright CLI 操作片段。 */
export async function projectUiCommand([action, ...args]) {
  if (action === 'learn') {
    const { learnCommand } = await import('./learn-ui.mjs');
    console.log(JSON.stringify(learnCommand(args, discover, validateProfile)));
    return 0;
  }
  if (action === 'prepare') {
    const { values, tokens } = parseArgs({ args, tokens: true,
      options: Object.fromEntries(['page', 'origin', 'input', 'output'].map(k => [k, { type: 'string' }])) });
    strings(values, ['page', 'origin', 'input', 'output']);
    if (tokens.length !== 4) throw Error('請勿重複指定版面量測參數');
    const { prepareLayout } = await import('./layout-waits.mjs');
    console.log(JSON.stringify(prepareLayout(values, discover(values.page), buildProjectUi)));
    return 0;
  }
  const names = { init: [], check: [], discover: [], login: ['origin', ...scope], open: ['origin', 'output'],
    search: ['origin', 'api-origin', 'input', 'output'], verify: ['origin', 'api-origin', 'input', 'output'],
    save: ['origin', 'api-origin', 'input', 'output'] };
  let options, file;
  try {
    if (!Object.hasOwn(names, action)) throw Error();
    const auto = ['discover', 'open', 'search', 'verify', 'save'].includes(action);
    const flags = auto ? [...names[action], 'page'] : names[action];
    const parsed = parseArgs({ args, allowPositionals: true, tokens: true,
      options: Object.fromEntries(flags.map(k => [k, { type: 'string' }])) });
    if (parsed.tokens.filter(t => t.kind === 'option').length !== Object.keys(parsed.values).length ||
        parsed.positionals.length > 1 || (!auto && parsed.positionals.length !== 1) ||
        (parsed.positionals.length && (action === 'discover' || parsed.values.page !== undefined))) throw Error();
    file = parsed.positionals[0];
    options = parsed.values;
    strings(options, names[action].filter(k => k !== 'api-origin'));
  } catch { throw Error('請核對 project-ui 操作、設定檔與本輪參數'); }
  const found = file === undefined ? discover(options.page) : undefined;
  if (action === 'discover') {
    console.log(JSON.stringify({ status: found.status, file: found.file }));
    return 0;
  }
  if (found && found.status !== 'matched') throw Error('無法自動選取專案設定：' + found.status);
  if (action === 'init') {
    writeFileSync(file, readFileSync(example), { flag: 'wx' });
  } else {
    const profile = found?.profile ?? validateProfile(read(file));
    if (action === 'login') {
      const { testAccountCommand } = await import('./test-account.mjs');
      return testAccountCommand(loginArgs(profile, options.origin, options));
    }
    if (action !== 'check') {
      const input = options.input ? read(options.input) : undefined;
      const source = buildProjectUi(profile, action, options.origin, input, options['api-origin']);
      writeFileSync(options.output, source, { flag: 'wx', mode: 0o600 });
    }
  }
  console.log(JSON.stringify({ action, status: action === 'check' ? 'valid' : 'created' }));
  return 0;
}
