import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { Script } from 'node:vm';

/** 僅從已審查片段的單一靜態 CSS 可見條件建立設定，不執行片段或擷取頁面內容。 */
function inferPage(path, source) {
  const matches = [...source.matchAll(/^[ \t]*await page\.waitForSelector\((['"])([a-zA-Z_.#-]+(?: [a-zA-Z_.#-]+)*)\1\);?[ \t]*$/gm)];
  if (matches.length !== 1 || source.split('page.waitForSelector(').length !== 2 ||
      !/^\/(?:[A-Za-z_-]+(?:\/[A-Za-z_-]+)*\/?)?$/.test(path) || path.includes('//')) throw Error('請明確設定靜態路徑與唯一就緒訊號');
  return { version: 1, page: { path, ready: matches[0][2] + ' >> nth=0' } };
}

/** 只在既有工作樹下建立一般目錄，不跟隨連結或覆寫使用者設定。 */
export function storePage(profile) {
  for (const dir of ['tests', 'tests/bdd-ui']) {
    if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir);
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('設定目錄無效');
  }
  const key = createHash('sha256').update(profile.page.path).digest('hex').slice(0, 16);
  const file = 'tests/bdd-ui/page-' + key + '.json';
  writeFileSync(file, JSON.stringify(profile, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  return file;
}

/** 在已核准的版面量測片段中，只替換緊接捲動的短暫等待。其他操作及時序取樣原樣執行。 */
export async function runLayout(page, scenario, ready, url) {
  let pending;
  /** 只核對已開啟的頁面，不替情境重新導覽。 */
  async function checkReady() {
    if (page.url() !== url) throw Error('版面量測頁面不符');
    await ready(page);
  }
  /** 僅辨識單一水平捲動賦值，拒絕附帶其他操作的函式。 */
  function scrollTarget(fn, value) {
    if (typeof fn !== 'function') return;
    const code = fn.toString();
    const move = /^(\w+|\(\))\s*=>\s*\{\s*document\.querySelector\((['"])([.#\w -]+)\2\)\.scrollLeft\s*=\s*(\w+);?\s*\}$/.exec(code);
    if (move && move[4] === '0') return { selector: move[3], x: 0 };
    if (move && move[1] === move[4] && Number.isFinite(value)) return { selector: move[3], x: value };
    const end = /^\(\)\s*=>\s*\{\s*const (\w+)\s*=\s*document\.querySelector\((['"])([.#\w -]+)\2\);\s*\1\.scrollLeft\s*=\s*\1\.scrollWidth;?\s*\}$/.exec(code);
    if (end) return { selector: end[3], x: null };
  }
  /** 有界等待字體和兩次繪製，或核對指定捲動位置，逾時不吞錯。 */
  async function settle(target) {
    if (page.url() !== url) throw Error('版面量測頁面不符');
    if (target.layout) {
      await page.waitForFunction(async () => {
        await document.fonts.ready;
        await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))));
        return document.fonts.status === 'loaded';
      }, null, { timeout: 5000 });
    } else {
      await page.waitForFunction(({ selector, x }) => {
        const el = document.querySelector(selector);
        return el && Math.abs(el.scrollLeft - (x ?? el.scrollWidth - el.clientWidth)) < 1;
      }, target, { timeout: 5000 });
    }
  }
  /** 代理保留 Playwright 原始接收者，每次呼叫消耗上一個等待條件。 */
  function wrap(object, isPage) {
    return new Proxy(object, { get(target, key) {
      const member = target[key];
      if (typeof member !== 'function') return member;
      return (...args) => {
        const previous = pending;
        pending = undefined;
        if (isPage && key === 'waitForTimeout' && previous && Number.isInteger(args[0]) && args[0] > 0 && args[0] < 1000) {
          return settle(previous);
        }
        const result = member.apply(target, args);
        if (isPage && key === 'waitForSelector' && args.length === 1) {
          return result.then(async handle => {
            await checkReady();
            return handle;
          });
        }
        if (isPage && key === 'locator') return wrap(result, false);
        if (isPage && key === 'evaluate') pending = scrollTarget(...args);
        if (!isPage && key === 'scrollIntoViewIfNeeded') pending = { layout: true };
        return result;
      };
    } });
  }
  return scenario(wrap(page, true));
}

/** 產生本輪獨立腳本。輸入僅做語法檢查，不載入受測專案的程式或相依套件。 */
export function prepareLayout(options, found, buildProjectUi) {
  if (!['matched', 'missing'].includes(found.status)) throw Error('無法自動選取專案設定：' + found.status);
  const source = readFileSync(options.input, 'utf8').trim().replace(/;$/, '');
  if (!/^async\s+(?:page|\(\s*page\s*\))\s*=>\s*\{/.test(source)) throw Error('需要已核准的單頁操作片段');
  const profile = found.profile ?? inferPage(options.page, source);
  const open = buildProjectUi(profile, 'open', options.origin);
  const url = new URL(profile.page.path, options.origin).href;
  const script = 'async page => (' + runLayout.toString() + ')(page, (' + source + '\n), (' + open + '), ' + JSON.stringify(url) + ')';
  try { new Script(script); } catch { throw Error('操作片段語法無效'); }
  if (lstatSync(options.output, { throwIfNoEntry: false })) throw Error('操作片段已存在');
  const file = found.file ?? storePage(profile);
  writeFileSync(options.output, script, { flag: 'wx', mode: 0o600 });
  return { status: found.file ? 'matched' : 'created', file };
}
