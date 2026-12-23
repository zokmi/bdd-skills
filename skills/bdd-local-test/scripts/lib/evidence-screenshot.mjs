import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { isSafePathComponent } from './archive-limits.mjs';
import { readJson } from './kit-config.mjs';
import { runPlaywrightCli } from './worktree-cli.mjs';

function validateOptions({ filename, target, fullPage = false, scale = 'css' } = {}) {
  const parts = typeof filename === 'string' ? filename.split('/') : [];
  const type = parts.at(-1)?.match(/\.(png|webp)$/i)?.[1].toLowerCase();
  if (!type || parts.length < 4 || parts[0] !== '.bdd' || parts[1].toLowerCase() === 'modules' ||
      !parts.slice(2, -1).includes('evidence') ||
      !parts.every(isSafePathComponent)) {
    throw new Error('Expected an evidence path under .bdd/<run>/evidence with a .png or .webp extension');
  }
  if (typeof fullPage !== 'boolean' || !['css', 'device'].includes(scale) ||
      (target !== undefined && (typeof target !== 'string' || !target.trim() || fullPage))) {
    throw new Error('Use an optional CSS target or fullPage, and a css or device scale');
  }
  return { filename, type, target, fullPage, scale };
}

/** 注入可信 CLI 命令內共用的匿名頁面檢查，不讀取頁面文字。 */
export async function assertUiPage(page, guard) {
  if (guard && (page.url() !== guard.url || page.context().pages().length !== 1 ||
      !await page.locator('css=' + guard.visible).isVisible() || await page.locator('css=' + guard.absent).count() !== 0)) {
    throw Error('UI 取證目標已改變');
  }
  if (guard?.initialAbsent && await page.locator('css=' + guard.initialAbsent).count() !== 0) throw Error('UI 初始狀態不符');
}

/** 在同一命令內核對頁面、套用遮罩並取證，頁面漂移時不發布。 */
function screenshotCode(settings, token) {
  return `async page => {
    ${token ? 'const started=Date.now();' : ''}
    const { selectors, target, fullPage, guard, ...options } = ${JSON.stringify(settings)};
    const css = selector => 'css=' + selector;
    const check = () => (${assertUiPage.toString()})(page, guard);
    await check();
    options.mask = selectors.map(selector => page.locator(css(selector)));
    const visible = options.mask.reduce((previous, locator) => previous.or(locator)).filter({ visible: true });
    if (!await visible.first().isVisible()) throw new Error('No configured screenshot mask is visible');
    options.maskColor = '#000000';
    ${token ? 'const before=Date.now();' : ''}
    if (target) await page.locator(css(target)).screenshot(options);
    else await page.screenshot({ ...options, fullPage });
    ${token ? 'const after=Date.now();' : ''}
    await check();
    ${token ? 'return {token:'+JSON.stringify(token)+',shotMs:after-before,checkMs:before-started+Date.now()-after};' : ''}
  }`;
}

/** 取得遮罩截圖。選用合併核對時，宿主須在取證前及發布前核實實際服務。 */
async function captureEvidence(session, root, args, guard) {
  const start=performance.now();
  const token=guard?.timed===true ? randomUUID() : undefined;
  const { filename, type, target, fullPage, scale } = validateOptions(args);
  if (guard !== undefined && (!guard || typeof guard.verifyHost !== 'function' ||
      ![guard.url, guard.visible, guard.absent].every(v => typeof v === 'string' && v.trim()))) throw Error('取證核對條件不完整');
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
    const settings = { selectors: [...new Set(selectors.map(selector => selector.trim()))],
      target, fullPage, path: image, type, scale, timeout: 15000 };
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
      if (row?.token!==token || ![row.shotMs,row.checkMs].every(n=>Number.isSafeInteger(n) && n>=0)) {
        throw Error('取證回執不符');
      }
      timing={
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
