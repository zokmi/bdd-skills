import { compareHistory, reviewHints } from './scenario-review.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { findModule } from './module-query.mjs';
import { parseExamples } from './scenario-examples.mjs';
import { compareCoverage } from './scenario-gaps.mjs';

/** 在選定的目錄內只允許直接的普通檔案。 */
function inspectFile(file, limit) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > limit) throw new Error('拒絕連結、非檔案或過大輸入：' + file);
  return stat.size;
}

/** 讀取明列的規則或標準輸入，拒絕額外的執行或判定欄位。 */
async function readRules(file) {
  const limit = 512 * 1024;
  let bytes;
  if (file === '-') {
    const chunks = [];
    let length = 0;
    for await (const chunk of process.stdin) {
      length += chunk.length;
      if (length > limit) throw new Error('規則輸入過大');
      chunks.push(chunk);
    }
    bytes = Buffer.concat(chunks);
  } else {
    inspectFile(file, limit);
    bytes = fs.readFileSync(file);
  }
  let doc;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    let keys = 0;
    doc = JSON.parse(text, (_, value) => {
      if (value && typeof value === 'object' && !Array.isArray(value)) keys += Object.keys(value).length;
      return value;
    });
    // 合法 JSON 的字串外，每個冒號對應一個物件鍵。避免重複鍵被靜默覆寫。
    if (text.replace(/"(?:[^"\\]|\\.)*"/g, '').split(':').length !== keys + 1) throw new Error();
  } catch {
    throw new Error('規則檔須為無重複鍵的 UTF-8 JSON');
  }
  if (doc?.contractVersion !== 1 || !Array.isArray(doc.rules) || Object.keys(doc).length !== 2) {
    throw new Error('規則檔只接受 contractVersion 1 與 rules');
  }
  return doc.rules;
}

/** 逐層核對模組目錄，不能由規則檔引導讀取其他路徑。 */
function moduleFolder(root, name) {
  const parts = name === '.' ? [] : name.replaceAll('\\', '/').split('/');
  if (parts.some(p => !p || p === '.' || p === '..' || /[:\x00-\x1f]/.test(p))) {
    throw new Error('模組名稱無效');
  }
  let dir = root;
  for (const part of ['.bdd', 'modules', ...parts]) {
    const matches = fs.readdirSync(dir).filter(entry => entry.toLowerCase() === part.toLowerCase());
    if (matches.length !== 1) throw new Error('找不到模組或路徑大小寫不明確');
    dir = path.join(dir, matches[0]);
    if (!fs.lstatSync(dir).isDirectory()) throw new Error('模組路徑不可為連結');
  }
  for (const entry of fs.readdirSync(dir)) {
    if (/^module\.md$|\.feature$/i.test(entry)) inspectFile(path.join(dir, entry), 1024 * 1024);
  }
  const resolved = path.dirname(findModule(root, name).file);
  if (resolved !== dir) throw new Error('模組索引與已核對的目錄不一致');
  return dir;
}

/** 僅檢查同功能明列的資料夾，不自行推測子模組或執行原件內容。 */
export function readExamples(root, modules, directory) {
  const paths = modules ? modules.map(name => moduleFolder(root, name)) : [path.resolve(directory)];
  const files = new Map();
  let remaining = 4 * 1024 * 1024;
  for (const dir of new Set(paths)) {
    if (!fs.lstatSync(dir).isDirectory()) throw new Error('範圍必須是普通目錄');
    const names = fs.readdirSync(dir).filter(name => /\.feature$/i.test(name)).sort();
    if (!names.length) throw new Error('指定範圍找不到 Feature：' + dir);
    for (const name of names) {
      const file = path.join(dir, name);
      remaining -= inspectFile(file, 1024 * 1024);
      if (remaining < 0 || files.size >= 256) throw new Error('請縮小同功能查漏範圍');
      files.set(file, modules ? path.relative(root, file).split(path.sep).join('/') : name);
    }
  }
  const examples = [];
  for (const [file, name] of files) {
    const rows = parseExamples(fs.readFileSync(file), name);
    if (rows.length + examples.length > 4096) throw new Error('情境展開超過 4096 列');
    examples.push(...rows);
  }
  return { features: [...files.values()], examples };
}

/** 無外部規則只盤點可解析的情境與展開列，不推論需求覆蓋或實測結論。 */
function inventory(examples) {
  const rows = examples.filter(row => !row.reason);
  const scenarios = new Set(rows.map(row => JSON.stringify([row.feature, row.line])));
  return { contractVersion: 1, grantsProof: false, productApproved: false,
    inventory: { scenarios: scenarios.size, examples: rows.length, observations: rows.filter(row => !row.when.length).length },
    unchecked: examples.filter(row => row.reason) };
}

/** 執行唯讀查漏，退出碼僅表示能否完成分析。 */
export async function scenarioGaps(args) {
  const string = { type: 'string' };
  const { values, tokens } = parseArgs({ args, tokens: true, options: {
    inventory: { type: 'boolean' }, rules: string, 'baseline-dir': string, dir: string, repo: string, module: { ...string, multiple: true },
  } });
  const single = tokens.filter(t => t.kind === 'option' && t.name !== 'module').map(t => t.name);
  if (single.length !== new Set(single).size || !!values.inventory === (values.rules !== undefined) ||
      values.rules === '' || values.dir === '' || values.repo === '' ||
      !!values.module === !!values.dir || (values.dir && values.repo !== undefined)) {
    throw new Error('需要 --inventory 或 --rules <JSON 檔或 ->，並擇一使用 --dir 或 --module [--repo]');
  }
  const rules = values.inventory ? null : await readRules(values.rules);
  const { features, examples } = readExamples(path.resolve(values.repo ?? '.'), values.module, values.dir);
  const result = rules ? compareCoverage(rules, examples) : inventory(examples);
  const baseline = values['baseline-dir'];
  if (baseline === '') throw new Error('須指定歷史快照目錄');
  const history = baseline === undefined ? undefined :
    compareHistory(readExamples(null, null, baseline).examples, examples);
  console.log(JSON.stringify({ ...result, features, hints: reviewHints(examples), history }));
  return 0;
}
