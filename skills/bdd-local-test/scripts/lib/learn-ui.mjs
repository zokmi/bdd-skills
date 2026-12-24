import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { storePage } from './layout-waits.mjs';

const route = /^\/(?:[a-zA-Z_-]+(?:\/[a-zA-Z_-]+)*\/?)?$/;
const css = /^(?:[a-zA-Z_.#-]+(?:\[(?:name|type|placeholder|inputmode|autocomplete)=(?:"[\p{L}_ -]+"|'[\p{L}_ -]+'|[\p{L}_-]+)\])*(?::visible)?)(?: [a-zA-Z_.#-]+(?:\[(?:name|type|placeholder|inputmode|autocomplete)=(?:"[\p{L}_ -]+"|'[\p{L}_ -]+'|[\p{L}_-]+)\])*(?::visible)?)*$/u;
const buttons = new Map([
  ['loginButton', /^(?:登入|登錄|登录|log in|login|sign in)$/i],
  ['searchButton', /^(?:查詢|搜尋|搜索|search|find|filter)$/i],
  ['edit', /^(?:編輯|修改|edit)$/i],
  ['cancel', /^(?:取消|cancel)$/i],
  ['submit', /^(?:確定|儲存|保存|送出|save|submit|confirm)$/i],
]);

/** 單一用途只能有一個候選，不以第一筆代替判定。 */
function unique(items) {
  const values = [...new Set(items)];
  if (values.length > 1) throw Error('操作定位不唯一，請按頁面拆分或明確設定');
  return values[0];
}

/** 從受信的靜態呼叫收集定位器，不擷取 fill、selectOption、請求或回應的參數值。 */
function collect(source) {
  const selectors = [];
  const actions = [];
  for (const m of source.matchAll(/\.(locator|getByPlaceholder)\(\s*(['"])([^\r\n\\]{1,180}?)\2\s*\)(?:\.first\(\))?(\.fill\(|\.selectOption\()?/g)) {
    const [, kind, , value, op] = m;
    if (kind === 'getByPlaceholder' && !/^(?:帳號|帳戶|密碼|使用者名稱|username|account|email|password)$/i.test(value)) continue;
    const selector = kind === 'locator' ? value : 'input[placeholder="' + value + '"]';
    if (css.test(selector)) selectors.push({ selector, fill: op === '.fill(', index: m.index });
  }
  for (const m of source.matchAll(/\.getByRole\(\s*['"]button['"]\s*,\s*\{\s*name\s*:\s*(['"])([\p{L} ]{1,32})\1\s*\}\s*\)/gu)) {
    for (const [key, known] of buttons) if (known.test(m[2])) actions.push({ key, text: m[2], index: m.index });
  }
  return { selectors, actions };
}

/** 登入必須同時有明確站內路徑、依序填入的帳密和登入按鈕。 */
function loginFrom(source, selectors, actions) {
  const submit = actions.filter(a => a.key === 'loginButton');
  const fields = selectors.filter(s => s.fill && s.index < submit[0]?.index);
  const account = fields.filter(s => /(?:帳號|帳戶|使用者名稱|username|account|email|user-name)/i.test(s.selector));
  const password = fields.filter(s => /(?:密碼|password|passwd)/i.test(s.selector));
  if (!submit.length && !selectors.some(s => /密碼|password|passwd/i.test(s.selector))) return;
  const paths = [...source.matchAll(/\.goto\(\s*(?:[A-Za-z_$][\w$]*\s*\+\s*)?(['"])(\/[a-zA-Z_/-]+)\1\s*\)/g)]
    .filter(m => m.index < account[0]?.index && route.test(m[2]) && /\/(?:login|sign-in|signin)\/?$/i.test(m[2]));
  const path = unique(paths.map(m => m[2]));
  if (!path || submit.length !== 1 || account.length !== 1 || password.length !== 1 ||
      account[0].index >= password[0].index || account[0].index < paths.at(-1).index) {
    throw Error('無法確認單一登入流程，請核對來源');
  }
  return { path, usernameSelector: account[0].selector, passwordSelector: password[0].selector,
    submitSelector: 'button:has-text("' + submit[0].text + '")' };
}

/** 將搜尋、按鈕和表單控制項交給共用操作或專案轉接程式，不推測後端寫入契約。 */
export function learnProfile(source, path, ready) {
  if (!route.test(path) || (ready !== undefined && !css.test(ready))) throw Error('需要靜態站內路徑與就緒訊號');
  const { selectors, actions } = collect(source);
  const login = loginFrom(source, selectors, actions);
  const locators = {};
  for (const [key] of buttons) {
    const text = unique(actions.filter(a => a.key === key).map(a => a.text));
    if (text) locators[key] = text;
  }
  const controls = [...new Set(selectors.map(s => s.selector))].filter(s =>
    s !== login?.usernameSelector && s !== login?.passwordSelector);
  if (locators.searchButton) {
    const fields = actions.filter(a => a.key === 'searchButton').map(a => {
      const field = selectors.filter(s => s.fill && s.index < a.index).at(-1);
      if (!field || !controls.includes(field.selector) || source.slice(field.index, a.index).length > 400) {
        throw Error('搜尋前缺少可確認的輸入欄');
      }
      return field.selector;
    });
    locators.search = unique(fields);
  }
  const row = unique(controls.filter(s => /(?:^| )tbody tr$/.test(s)));
  if (row) locators.row = row;
  for (const [index, selector] of controls.entries()) {
    const name = selector.match(/\[name=["']?([A-Za-z][a-zA-Z_-]{0,48})["']?\]$/)?.[1];
    const key = name ? 'field_' + name : 'control_' + (index + 1);
    if (Object.hasOwn(locators, key)) locators['control_' + (index + 1)] = selector;
    else locators[key] = selector;
  }
  const menu = unique([...source.matchAll(/\bawait nav\((['"])([\p{L} ]{1,48})\1\)/gu)].map(m => m[2]));
  if (menu && controls.includes('a') && /\.locator\(['"]a['"]\)\.filter\(\{hasText:\s*\w+\}\)/.test(source)) {
    locators.menu = menu;
  }
  const page = { path, ready: ready ?? locators.search ?? (locators.menu && 'a:has-text("' + menu + '")') };
  if (!page.ready || (!login && !controls.length)) throw Error('缺少確定的頁面就緒訊號或控制項');
  return { version: 1, page, ...(login && { login }), locators };
}

/** 在專案固定目錄首次產生最小操作設定，已有唯一命中時不再讀取輸入。 */
export function learnCommand(args, discover, validateProfile) {
  const { values, tokens } = parseArgs({ args, tokens: true, options: {
    input: { type: 'string', multiple: true }, page: { type: 'string' }, ready: { type: 'string' },
  } });
  if (!route.test(values.page) || !values.input?.length ||
      tokens.length !== values.input.length + 1 + Number(values.ready !== undefined)) throw Error('需要頁面與核准腳本');
  const found = discover(values.page);
  if (found.status === 'matched') return { status: found.status, file: found.file };
  if (found.status !== 'missing') throw Error('設定不唯一或無效');
  const source = values.input.map(file => readFileSync(file, 'utf8')).join('\n');
  const profile = validateProfile(learnProfile(source, values.page, values.ready));
  return { status: 'created', file: storePage(profile) };
}
