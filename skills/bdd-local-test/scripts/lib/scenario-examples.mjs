import { featureText, parseFeature } from './module-index.mjs';

const keys = ['given', 'when', 'then'];
const outline = /^(?:場景大綱|劇本大綱|Scenario Outline|Scenario Template)\s*[:：]/i;
const step = /^(假設|假如|假定|Given|當|When|那麼|那麼就|Then|而且|並且|同時|但是|但|And|But)\s+(.+)$/i;

/** 將綱要欄位替換為原始值。不執行運算式，也不遞迴展開欄位內容。 */
export function expandSteps(steps, values) {
  return Object.fromEntries(keys.map(key => [key, steps[key].map(text => {
    let size = text.length;
    return text.replace(/<([^<>]+)>/g, (_, name) => {
      if (!Object.hasOwn(values, name)) throw new Error('缺少例表欄位');
      size += values[name].length;
      if (size > 16384) throw new Error('步驟展開過長');
      return values[name];
    });
  })]));
}

/** 讀取 Gherkin 表格，保留空值及跳脫的直線、換行與反斜線。 */
function cells(line) {
  const fields = [];
  let field = '';
  for (let i = 1; i < line.length; i++) {
    const char = line[i];
    if (char === '\\' && /[n|\\]/.test(line[i + 1] ?? '')) {
      field += line[++i] === 'n' ? '\n' : line[i];
    } else if (char === '|') {
      fields.push(field.trim());
      field = '';
      if (i === line.length - 1) return fields;
    } else field += char;
  }
  throw new Error('例表缺少結尾分隔符號');
}

/** 將步驟依出現順序分組，連接詞只延續當前階段。 */
function addStep(block, match, line) {
  const keyword = match[1].toLowerCase();
  const phase = ['假設', '假如', '假定', 'given'].includes(keyword) ? 0 :
    ['當', 'when'].includes(keyword) ? 1 : ['那麼', '那麼就', 'then'].includes(keyword) ? 2 : block.phase;
  if (phase < 0 || (phase < block.phase && !(phase === 1 && block.phase === 2)) || (block.background && phase !== 0) || block.table) {
    throw new Error('步驟順序或所屬區段不明');
  }

  if (phase === 1 && block.phase !== 1) block.rounds.push({ whenLines: [], assertionLines: [] });
  if (phase === 1) block.rounds.at(-1).whenLines.push(line);
  if (phase === 2) {
    if (!block.rounds.length) {
      if (!block.steps.given.length) throw new Error('斷言前缺少操作或觀察前提');
      block.rounds.push({ whenLines: [], assertionLines: [] });
    }
    block.rounds.at(-1).assertionLines.push(line);
  }
  block.phase = phase;
  block.steps[keys[phase]].push(match[2]);
  if (phase === 2) block.assertionLines.push(line);
}

/** 解析單一背景或情境。無法安全還原的語法交由人工審閱原檔。 */
function readBlock(lines, start, end, background, given) {
  const block = { background, steps: { given: [...given], when: [], then: [] }, phase: -1,
    rounds: [], assertionLines: [], table: null, rows: [] };
  const isOutline = outline.test(lines[start - 1]);
  for (let i = start; i < end; i++) {
    const line = lines[i];
    if (!line || line.startsWith('#') || line.startsWith('@')) continue;
    if (/^(?:例子|範例|Examples|Scenarios)\s*[:：]/i.test(line)) {
      if (!isOutline || block.table?.empty) throw new Error('例表無資料或位置不符');
      block.table = { empty: true };
    } else if (line.startsWith('|') && block.table) {
      const row = cells(line);
      const { header } = block.table;
      if (!header) {
        if (row.includes('') || new Set(row).size !== row.length) throw new Error('例表欄名空白或重複');
        block.table.header = row;
      } else {
        if (row.length !== header.length) throw new Error('例表欄數不符');
        block.table.empty = false;
        if (block.rows.length >= 4096) throw new Error('例表超過 4096 列');
        block.rows.push({ rowLine: i + 1, values: Object.fromEntries(header.map((k, j) => [k, row[j]])) });
      }
    } else {
      const match = line.match(step);
      if (!match) throw new Error('含未支援的步驟、資料表或多行內容');
      addStep(block, match, i + 1);
    }
  }
  if (background) return block;
  if (!block.rounds.length) throw new Error('沒有可定位的操作或觀察');
  if (isOutline && (!block.rows.length || block.table.empty)) throw new Error('場景大綱缺少例表資料');
  if (!isOutline) block.rows.push({ rowLine: null, values: {} });
  return block;
}

/** 沿用模組索引的情境標籤、ID 與行號，逐列展開同一份原始檔。 */
export function parseExamples(bytes, feature) {
  const issue = (line, reason) => ({ feature, line, reason });
  const index = parseFeature(bytes, feature);
  if (index.requiresFullFeature) return [issue(1, '索引不完整，須查閱完整 Feature')];
  const lines = featureText(bytes, feature).split(/\r\n?|\n/).map(s => s.trim());
  const first = index.scenarios[0].line;
  const definitions = lines.flatMap((line, i) => /^(?:功能|Feature)\s*[:：]/i.test(line) ? [i + 1] : []);
  const backgrounds = lines.flatMap((line, i) => /^(?:背景|Background)\s*[:：]/i.test(line) ? [i + 1] : []);
  if (definitions.length !== 1 || definitions[0] >= first || backgrounds.length > 1 ||
    backgrounds[0] <= definitions[0] || backgrounds[0] >= first ||
    lines.some(line => /^(?:規則|Rule)\s*[:：]/i.test(line))) return [issue(1, '功能或背景範圍不明')];
  let given = [];
  if (backgrounds.length) {
    try {
      given = readBlock(lines, backgrounds[0], first - 1, true, []).steps.given;
    } catch (error) {
      return [issue(backgrounds[0], error.message)];
    }
  }
  let remaining = 4 * 1024 * 1024;
  return index.scenarios.flatMap(({ line, ids, methods }, n) => {
    if (ids.length !== 1) return [issue(line, '缺少唯一情境編號')];
    try {
      const end = (index.scenarios[n + 1]?.line ?? lines.length + 1) - 1;
      const { steps, rows, assertionLines, rounds } = readBlock(lines, line, end, false, given);
      const fields = new Set(keys.flatMap(key => steps[key].flatMap(s => [...s.matchAll(/<([^<>]+)>/g)].map(m => m[1]))));
      return rows.map(({ rowLine, values }) => {
        if (rowLine && Object.keys(values).some(k => !fields.has(k))) throw new Error('例表有未用於步驟的欄位');
        const concrete = rowLine ? expandSteps(steps, values) : steps;
        for (const key of keys) for (const text of concrete[key]) remaining -= text.length + 1;
        if (remaining < 0) throw new Error('例表展開過大');
        return { feature, id: ids[0], line, methods, rowLine, values, ...concrete, assertionLines, roundLines: rounds,
          template: rowLine ? steps : null };
      });
    } catch (error) {
      return [issue(line, error.message)];
    }
  });
}
