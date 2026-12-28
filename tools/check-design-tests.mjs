import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { run } from 'node:test';
import { pathToFileURL } from 'node:url';

/** 從已安裝的 CLI 尋找同一套 Playwright，支援 npm 提升或巢狀安裝。 */
function playwrightEntry(cli) {
  if (!cli || !statSync(cli).isFile()) throw Error('需要 Playwright CLI 路徑');
  const manifest = createRequire(resolve(cli)).resolve('playwright/package.json');
  const entry = join(dirname(manifest), 'index.mjs');
  if (!statSync(entry).isFile()) throw Error('找不到 Playwright 模組');
  return pathToFileURL(entry).href;
}

/** 案例名稱中的檔案路徑可能使用作業系統的分隔符號。 */
function caseName(value) {
  return value.replaceAll('\\', '/');
}

/** 讀取獨立版控的必要案例。增刪或改名須連同清單審查，不能依當次結果自動更新。 */
function requiredCases(directory) {
  const manifest = JSON.parse(readFileSync(resolve('tools/design-test-manifest.json'), 'utf8'));
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) ||
      !Object.keys(manifest).length) throw Error('設計測試清單不完整');
  const pending = new Map();
  for (const [file, names] of Object.entries(manifest)) {
    if (!/^design-[a-z0-9-]+\.test\.mjs$/.test(file) || !Array.isArray(names) || !names.length ||
        names.some(name => typeof name !== 'string' || !name.trim())) throw Error('設計測試清單格式不符');
    const counts = new Map();
    for (const value of names) {
      const name = caseName(value);
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    pending.set(join(directory, file), counts);
  }
  return pending;
}

/** 發布一律跑完整設計套件，逐檔核對實際測試事件，拒絕略過、待辦及空檔。 */
async function verifyDesignTests(cli) {
  process.env.BDD_STYLE_PLAYWRIGHT = playwrightEntry(cli);
  const directory = resolve('skills/bdd-local-test/tests');
  const files = readdirSync(directory).filter(name => /^design-.*\.test\.mjs$/.test(name)).sort()
    .map(name => join(directory, name));
  const missing = new Set(files);
  const pending = requiredCases(directory);
  const required = new Map([
    [join(directory, 'design-diff.test.mjs'), '本機 HTML 區域驗收'],
    [join(directory, 'design-safety.test.mjs'), '比對狀態與證據保護'],
  ]);
  if (!files.length) throw Error('沒有設計測試');
  let failed = false;
  let passed = 0;
  for await (const { type, data } of run({ files, concurrency: 2 })) {
    if (type === 'test:fail' || (type === 'test:pass' &&
        [data.skip, data.todo].some(flag => flag !== undefined && flag !== false))) {
      console.error('未通過', data.name, data.details?.error?.message ?? '略過或待辦');
      failed = true;
    } else if (type === 'test:pass' && data.file) {
      const file = resolve(data.file);
      // Node 會為沒有註冊任何案例的檔案產生一筆檔名通過事件。
      if (data.name === relative('.', file) || data.name === file) continue;
      missing.delete(file);
      if (required.get(file) === data.name && data.nesting === 0) required.delete(file);
      const counts = pending.get(file);
      const name = caseName(data.name);
      if (counts?.has(name)) {
        const remaining = counts.get(name) - 1;
        if (remaining) counts.set(name, remaining);
        else counts.delete(name);
      }
      console.log('通過', data.name);
      passed++;
    }
  }
  for (const [file, counts] of pending) {
    for (const [name, count] of counts) missing.add(relative('.', file) + ' 缺少 ' + name + ' × ' + count);
  }
  if (failed || missing.size || required.size) {
    throw Error(['未全數通過', ...missing, ...required.values()].join(' '));
  }
  console.log('設計測試全部通過', passed);
}

try {
  await verifyDesignTests(process.argv[2]);
} catch (error) {
  console.error('設計測試失敗', error.message);
  process.exitCode = 1;
}
