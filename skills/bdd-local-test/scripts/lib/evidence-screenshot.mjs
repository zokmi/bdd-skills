import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { isSafePathComponent } from './archive-limits.mjs';
import { readJson } from './kit-config.mjs';
import { runPlaywrightCli } from './worktree-cli.mjs';

function validateOptions({ filename, target, staticClip = false, fullPage = false, scale = 'css' } = {}) {
  const parts = typeof filename === 'string' ? filename.split('/') : [];
  const type = parts.at(-1)?.match(/\.(png|webp)$/i)?.[1].toLowerCase();
  if (!type || parts.length < 4 || parts[0] !== '.bdd' || parts[1].toLowerCase() === 'modules' ||
      !parts.slice(2, -1).includes('evidence') ||
      !parts.every(isSafePathComponent)) {
    throw new Error('Expected an evidence path under .bdd/<run>/evidence with a .png or .webp extension');
  }
  if (typeof staticClip !== 'boolean' || (staticClip && (!target || scale !== 'css' || type !== 'png'))) throw Error('靜態裁切設定不符');
  if (typeof fullPage !== 'boolean' || !['css', 'device'].includes(scale) ||
      (target !== undefined && (typeof target !== 'string' || !target.trim() || fullPage))) {
    throw new Error('Use an optional CSS target or fullPage, and a css or device scale');
  }
  return { filename, type, target, fullPage, scale, staticClip };
}

/** 注入可信 CLI 命令內共用的匿名頁面檢查，不讀取頁面文字。 */
export async function assertUiPage(page, guard) {
  if (!guard) return;
  if (page.url() !== guard.url || page.context().pages().length !== 1) throw Error('UI 取證目標已改變');
  // 只並行同一核對點的唯讀定位，兩次核對之間的操作與截圖仍循序執行。
  const [visible, member, dirty] = await Promise.all([
    page.locator('css=' + guard.visible).isVisible(),
    page.locator('css=' + guard.absent).count(),
    guard.initialAbsent ? page.locator('css=' + guard.initialAbsent).count() : 0,
  ]);
  if (!visible || member !== 0 || page.url() !== guard.url || page.context().pages().length !== 1) {
    throw Error('UI 取證目標已改變');
  }
  if (dirty !== 0) throw Error('UI 初始狀態不符');
}

/**
 * 僅在同一頁、同一元素且可見邊界穩定時裁切。截圖後發生漂移必須中止，不能重拍。
 * 由可信命令注入執行，不從頁面取回文字或圖像內容。
 */
async function captureStatic(page, target, selector, options) {
  const viewport = page.viewportSize();
  if (!viewport) return false;
  const handle = await target.elementHandle({timeout:options.timeout});
  try {
    // 只在本機靜態頁面合併 DOM 讀取，同一次取樣同時核實唯一性、身分與幾何。
    const bounds = () => handle.evaluate((node, selector) => {
      if (!node.isConnected || window !== window.top || window.scrollX || window.scrollY ||
          document.fonts.status !== 'loaded' || getComputedStyle(node).visibility !== 'visible' ||
          node.getAnimations({subtree:true}).some(a => a.playState === 'running')) return null;
      let matches;
      try { matches = document.querySelectorAll(selector); } catch { return null; }
      if (matches.length !== 1 || matches[0] !== node) return null;
      const {x,y,width,height} = node.getBoundingClientRect();
      return {x,y,width,height};
    }, selector);
    const box = await bounds();
    if (!box || ![box.x,box.y,box.width,box.height].every(Number.isFinite) ||
        box.width <= 0 || box.height <= 0 || box.x < 0 || box.y < 0 ||
        box.x + box.width > viewport.width || box.y + box.height > viewport.height) return false;
    const stable = async () => JSON.stringify(await bounds()) === JSON.stringify(box);
    if (!await stable()) return false;
    // CSS 邊界向外取整，與受測 Playwright 的元素截圖一致。
    const x = Math.floor(box.x + 0.001), y = Math.floor(box.y + 0.001);
    const width = Math.ceil(box.x + box.width - 0.001) - x;
    const height = Math.ceil(box.y + box.height - 0.001) - y;
    if (!width || !height) return false;
    await page.screenshot({...options, clip:{x,y,width,height}});
    if (!await stable()) throw Error('靜態取證目標已改變');
    return true;
  } finally { await handle.dispose(); }
}

/** 只拆 CSS 頂層群組，保留偽類、屬性、註解與跳脫字元中的逗號。 */
function maskGroups(selector) {
  const groups = [];
  let start = 0, quote = '';
  const stack = [];
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i];
    if (ch === '\\') { i++; continue; }
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (selector.startsWith('/*', i)) {
      const end = selector.indexOf('*/', i + 2);
      if (end < 0) throw Error('遮罩選擇器註解未結束');
      i = end + 1;
    } else if (ch === '(' || ch === '[') {
      stack.push(ch === '(' ? ')' : ']');
    } else if (ch === ')' || ch === ']') {
      if (stack.pop() !== ch) throw Error('遮罩選擇器括號不符');
    } else if (ch === ',' && !stack.length) {
      groups.push(selector.slice(start, i).trim());
      start = i + 1;
    }
  }
  groups.push(selector.slice(start).trim());
  if (quote || stack.length || groups.some(s => !s)) throw Error('遮罩選擇器不完整');
  return groups;
}

/** 在同一命令內核對頁面、套用遮罩並取證，頁面漂移時不發布。 */
function screenshotCode(settings, token) {
  return `async page => {
    ${token ? 'const started=Date.now();' : ''}
    const { selectors, group, target, fullPage, guard, staticClip, ...options } = ${JSON.stringify(settings)};
    const css = selector => 'css=' + selector;
    const check = () => (${assertUiPage.toString()})(page, guard);
    const masks = selectors.map(selector => page.locator(css(selector)));
    options.mask = group ? [page.locator(css(selectors.join(', ')))] : masks;
    // 先固定遮罩身分，將目標捲入畫面後才建立幾何基準。截圖期間不再允許捲動。
    const area = target && page.locator(css(target));
    const visible = masks.map(locator => locator.filter({ visible: true }));
    const refs = [];
    const verify = async (recheck = true) => {
      if (recheck) await check();
      let boxes;
      try {
        boxes = await Promise.all(visible.map((loc,i) => loc.evaluateAll((nodes,originals) =>
          nodes.map((node,j) => {
            if (node !== originals[j] || !node.isConnected) throw Error();
            const {x,y,width,height} = node.getBoundingClientRect();
            const box = [x,y,width,height,window.scrollX,window.scrollY];
            if (!box.every(Number.isFinite) || width<=0 || height<=0) throw Error();
            return box;
          }), refs[i])));
      } catch { throw Error('無法核對遮罩節點'); }
      if (!boxes.some(b => b.length)) throw Error('No configured screenshot mask is visible');
      if (boxes.some((b,i) => b.length !== refs[i].length)) throw Error('遮罩數量改變');
      return JSON.stringify(boxes);
    };
    try {
      await check();
      try {
        for (const loc of visible) refs.push(await loc.elementHandles());
      } catch { throw Error('無法定位遮罩節點'); }
      if (area) {
        try { await area.scrollIntoViewIfNeeded({timeout:options.timeout}); }
        catch (error) { throw Error(error.name === 'TimeoutError' ? '遮罩取證目標定位逾時' : '遮罩取證目標定位失敗'); }
      }
      const initial = await verify(!!area);
      options.maskColor = '#000000';
      ${token ? 'const before=Date.now();' : ''}
      let clipped=false;
      ${settings.staticClip ? 'clipped=await ('+captureStatic.toString()+')(page,area,target,options);' : ''}
      if (!clipped) {
        if (area) await area.screenshot(options);
        else await page.screenshot({ ...options, fullPage });
      }
      ${token ? 'const after=Date.now();' : ''}
      const final = await verify();
      if (initial !== final) throw Error('截圖前後的遮罩範圍改變');
      ${token ? 'return {token:'+JSON.stringify(token)+',clipped,shotMs:after-before,checkMs:before-started+Date.now()-after};' : ''}
    } finally { await Promise.all(refs.flat().map(h => h.dispose())); }
  }`;
}

/** 取得遮罩截圖。選用合併核對時，宿主須在取證前及發布前核實實際服務。 */
async function captureEvidence(session, root, args, guard) {
  const start=performance.now();
  const token=guard?.timed===true ? randomUUID() : undefined;
  const { filename, type, target, fullPage, scale, staticClip } = validateOptions(args);
  // 名單只用來排除不適用目標，不能免除動態裁切前後的身分及幾何核對。
  const targets=args.staticClipTargets;
  if (targets!==undefined && (!staticClip || !Array.isArray(targets) || targets.length>128 ||
      !Array.from(targets).every(s=>typeof s==='string' && s.trim() && s.length<=256))) {
    throw Error('靜態裁切目標名單不符');
  }
  const eligible=staticClip && (targets===undefined || targets.includes(target));
  if (staticClip && !guard) throw Error('靜態裁切需要頁面核對');
  if (guard !== undefined && (!guard || typeof guard.verifyHost !== 'function' ||
      ![guard.url, guard.visible, guard.absent].every(v => typeof v === 'string' && v.trim()))) throw Error('取證核對條件不完整');
  if (staticClip) {
    const url = new URL(guard.url);
    if (!['127.0.0.1','localhost','[::1]'].includes(url.hostname) ||
        !['http:','https:'].includes(url.protocol) || url.username || url.password) throw Error('靜態裁切限本機頁面');
  }
  const worktree = await fs.realpath(root);
  const destination = path.join(worktree, filename);
  const parent = path.dirname(destination);
  if (path.relative(parent, await fs.realpath(parent))) {
    throw new Error('Screenshot evidence directory must not traverse a link or junction');
  }
  try {
    await fs.lstat(destination);
    throw new Error('Screenshot evidence already exists');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const selectors = readJson(path.join(worktree, '.bdd', 'config.json'))?.mask?.selectors;
  if (!Array.isArray(selectors) || !selectors.length ||
      selectors.some(selector => typeof selector !== 'string' || !selector.trim())) {
    throw new Error('Configure a nonempty mask.selectors array of CSS selectors before taking evidence');
  }

  // Mask and archive scans must only see the finished evidence.
  const staging = await fs.mkdtemp(path.join(worktree, '.bdd', '.screenshot-'));
  const image = path.join(staging, 'capture.' + type);
  try {
    // 只在繪製遮罩時合併簡單 CSS。核對時逐項驗證每個群組成員。
    const unique=[...new Set(selectors.flatMap(maskGroups))];
    const simple=/^[.#]?[a-zA-Z_][\w-]*(?::first-child|:nth-child\([1-9]\d*\))?$/;
    const group=unique.length>1 && unique.every(s=>s.split(' ').every(part=>simple.test(part)));
    const settings = { selectors:unique, group,
      target, staticClip:eligible, fullPage, path: image, type, scale, timeout: 15000 };
    if (type === 'webp') settings.quality = 100;
    if (guard) {
      settings.guard = { url: guard.url, visible: guard.visible, absent: guard.absent };
      await guard.verifyHost();
    }
    const source=screenshotCode(settings,token);
    const sent=performance.now();
    const reply=await session.run('run-code', source);
    const received=performance.now();
    let timing;
    if (token) {
      let row;
      try { row=JSON.parse(reply.result); } catch { throw Error('取證回執無效'); }
      if (row?.token!==token || (staticClip && (typeof row.clipped!=='boolean' || (!eligible && row.clipped))) || ![row.shotMs,row.checkMs].every(n=>Number.isSafeInteger(n) && n>=0)) {
        throw Error('取證回執不符');
      }
      timing={
        /** 已要求靜態裁切時才回報是否實際採用。 */
        /** clip 為實際裁切，element 為動態回退，skipped 為名單排除。 */
        ...(staticClip ? {clipped:row.clipped,clipPath:eligible ? (row.clipped?'clip':'element') : 'skipped'} : {}),
        /** 遮罩設定、暫存與宿主前置核對。 */
        prepareMs:sent-start,
        /** 含本段操作、截圖與可選關閉的命令往返。 */
        commandMs:received-sent,
        /** 瀏覽器端遮罩截圖呼叫。 */
        shotMs:row.shotMs,
        /** 取證前後頁面核對與遮罩組裝。 */
        checkMs:row.checkMs,
      };
    }
    if (guard) await guard.verifyHost();
    try {
      const handle = await fs.open(image, 'r');
      try {
        const header = Buffer.alloc(12);
        const { bytesRead } = await handle.read(header);
        const valid = type === 'png' ? header.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
          : header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP';
        if (bytesRead < 12 || !valid) throw new Error('Unexpected screenshot format: expected ' + type);
      } finally { await handle.close(); }
      // A hard link publishes the completed bytes atomically on supporting volumes.
      try { await fs.link(image, destination); }
      catch (error) {
        if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV'].includes(error.code)) throw error;
        await fs.copyFile(image, destination, constants.COPYFILE_EXCL);
      }
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error('Playwright CLI did not save the screenshot to the worktree');
      if (error.code === 'EEXIST') throw new Error('Screenshot evidence already exists');
      throw error;
    }
    if (timing) {
      /** 宿主回執核對、驗檔與發布，不含暫存清理。 */
      timing.publishMs=performance.now()-received;
      return {filename,type,timing};
    }
    return { filename, type };
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

async function runScreenshotCli(args) {
  const { values } = parseArgs({ args, options: {
    session: { type: 'string' }, filename: { type: 'string' }, target: { type: 'string' },
    'full-page': { type: 'boolean' }, scale: { type: 'string' }, 'cli-path': { type: 'string' },
  } });
  if (!values.session?.trim()) throw new Error('Expected --session with the name of the active browser session');
  const cwd = process.cwd();
  const session = { run: (...argv) => runPlaywrightCli(values.session, argv, { cwd, cliPath: values['cli-path'] }) };
  const result = await captureEvidence(session, cwd, {
    filename: values.filename, target: values.target, fullPage: values['full-page'], scale: values.scale,
  });
  console.log(JSON.stringify(result));
  return 0;
}

export { captureEvidence, runScreenshotCli };
