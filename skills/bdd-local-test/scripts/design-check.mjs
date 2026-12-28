import fs from 'node:fs';
import { checkDesign } from './lib/design-coverage.mjs';
import { designUrls, verifyCapture } from './lib/design-evidence.mjs';
import { assertSafeFields } from './lib/design-protection.mjs';

/** 僅讀取本機 JSON，拒絕誤傳其他報告格式。 */
function input(file, key) {
  if (!file) return undefined;
  const data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  if (!Array.isArray(data[key])) throw new Error();
  return data;
}

try {
  const [root, config, evidence, folder, ...extra] = process.argv.slice(2);
  if (!root || extra.length || !fs.statSync(root).isDirectory()) throw new Error();
  const manifest = input(config, 'specs');
  const measurements = input(evidence, 'results');
  const report = checkDesign(root, manifest, measurements);
  if (measurements && manifest?.specs.length && measurements.results.some(row => row.status === 'PASS')) {
    const urls = designUrls(manifest.specs);
    // 檔案編號綁定原始規格順序，重新排列量測不得更換 ID 對應的截圖。
    const indices = new Map(manifest.specs.map(({ id }, index) => [id, index]));
    for (const row of measurements.results) {
      if (row.status !== 'PASS' || !indices.has(row.id)) continue;
      let rule;
      try { rule = verifyCapture(row, indices.get(row.id), urls, folder ?? evidence.replace(/\.json$/i, '')); }
      catch { rule = 'missing-evidence'; }
      if (rule) {
        report.issues.push({ rule, id: row.id });
        if (report.status === 'PASS') report.status = 'INCOMPLETE';
      }
    }
  }
  assertSafeFields(report);
  console.log(JSON.stringify(report, null, 2));
  if (report.status !== 'PASS') process.exitCode = 1;
} catch (error) {
  // 不回顯原始錯誤，避免把絕對路徑或未解碼的內容寫入報告。
  const message = error.code === 'ERR_BDD_DOCUMENT_ENCODING'
    ? '情境或模組文件不是有效的 UTF-8，請確認原始編碼，轉為 UTF-8 後重跑。'
    : '請核對受測根目錄、情境、規格及量測 JSON。';
  console.log(JSON.stringify({ status: 'INCOMPLETE', issues: [{ rule: 'invalid-input', message }] }));
  process.exitCode = 2;
}
