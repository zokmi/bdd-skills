import { createRequire } from 'node:module';
import { mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { compareDesign } from './lib/design-diff.mjs';
import { designUrls } from './lib/design-evidence.mjs';

let browser;
try {
  const [manifest, directory, cliPath] = process.argv.slice(2);
  const { specs } = JSON.parse(readFileSync(manifest, 'utf8'));
  if (!process.env.BDD_IMPLEMENTATION_VERSION?.trim()) throw Error();
  const urls = designUrls(specs);
  const { chromium } = createRequire(resolve(cliPath))('playwright');
  mkdirSync(directory);
  // 避免 iframe 與頂層頁面分別採用灰階及 LCD 子像素渲染。
  browser = await chromium.launch({ channel: 'chrome', chromiumSandbox: true, args: ['--disable-lcd-text'] });
  const report = await compareDesign(browser, specs, urls, resolve(directory), process.env.BDD_IMPLEMENTATION_VERSION);
  console.log(JSON.stringify(report, null, 2));
  if (report.status !== 'PASS') process.exitCode = 1;
} catch {
  console.log(JSON.stringify({ status: 'INCOMPLETE', error: '請檢查規格、版本、兩側相異入口、全新截圖目錄、Playwright CLI 路徑與 Chrome' }));
  process.exitCode = 1;
} finally {
  await browser?.close();
}
