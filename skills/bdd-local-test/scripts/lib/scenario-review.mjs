import { roundsOf } from './scenario-gaps.mjs';

/** 提示只帶定位，不回顯來源步驟或歷史測資。 */
function position({ feature, id, line, rowLine }) {
  return { feature, id, line, rowLine };
}

/** 比對實際內容和手段，允許改名及搬檔，保留舊版未解析範圍。 */
export function compareHistory(previous, current) {
  /** 例表改順序不影響定位，操作、結果與輪次仍須相同。 */
  const signature = row => JSON.stringify([[...row.methods].sort(), row.given, roundsOf(row)]);
  const signatures = new Set();
  const locations = new Map();
  for (const row of current) {
    if (row.reason) continue;
    signatures.add(signature(row));
    if (!locations.has(row.id)) locations.set(row.id, position(row));
  }
  const unchecked = previous.filter(row => row.reason);
  const changes = [];
  for (const row of previous) {
    if (row.reason || signatures.has(signature(row))) continue;
    changes.push({ previous: position(row), sameId: locations.get(row.id) ?? null, status: 'pending' });
  }
  return { unchecked, changes, incomplete: !!unchecked.length || current.some(row => row.reason) };
}

/** 只辨識兩個引號條件的查詢及明示筆數，用不同單一條件的零筆對照檢查交集。 */
function collectPair(groups, row, round, i, context) {
  if (round.when.length !== 1) return;
  const [operation] = round.when;
  const parts = operation.match(/^([^「」]+)「([^「」]*)」(且[^「」]+)「([^「」]*)」([^「」]*)$/u);
  if (!parts || (!parts[5].includes('查詢') && !parts[5].includes('搜尋'))) return;
  const counts = round.then.flatMap(text => [...text.matchAll(/\btotalCount\s*(?:為|等於|=)\s*(\d+)(?=$|[，。、\s])/gu)]);
  if (counts.length !== 1) return;
  const [, first, a, second, b, tail] = parts;
  const key = JSON.stringify([first, second, tail, context]);
  if (!groups.has(key)) groups.set(key, { positive: [], zero: [new Map(), new Map()] });
  const group = groups.get(key);
  if (Number(counts[0][1]) > 0) group.positive.push({ row, i, values: [a, b] });
  else {
    for (const [map, fixed, changed] of [[group.zero[0], b, a], [group.zero[1], a, b]]) {
      if (!map.has(fixed)) map.set(fixed, new Set());
      map.get(fixed).add(changed);
    }
  }
}

/** 分頁與搜尋僅列人工複核提示，不改變任何規則計數。 */
export function reviewHints(examples) {
  const hints = [], groups = new Map(), contexts = new Map();
  /** 以操作行定位候選，條件從 1 起算。 */
  function hint(kind, row, i, condition) {
    hints.push({ kind, status: 'pending', target: position(row), round: i + 1,
      whenLines: row.roundLines[i].whenLines, condition });
  }
  for (const row of examples) {
    if (row.reason) continue;
    const rounds = roundsOf(row);
    const context = JSON.stringify([row.methods, row.given]);
    if (!contexts.has(context)) contexts.set(context, contexts.size);
    rounds.forEach((round, i) => collectPair(groups, row, round, i, contexts.get(context)));
    const next = rounds.findIndex(r => r.when.some(text => text.includes('下一頁')));
    if (next < 0) continue;
    if (!rounds.slice(next + 1).some(r => r.when.some(text => text.includes('上一頁')) && r.then.length)) {
      hint('previousPage', row, next);
    }
    if (row.given.some(text => /\bN\s*(?:大於|>)\s*\d+/.test(text)) &&
        row.then.some(text => /第\s*\d+\s*\/\s*\d+\s*頁/.test(text))) hint('pageBound', row, next);
  }
  for (const { positive, zero } of groups.values()) {
    // 同一輸入若同時有正筆數與零筆，不能作為任何組合的反向對照。
    for (const { values: [a, b] } of positive) {
      zero[0].get(b)?.delete(a);
      zero[1].get(a)?.delete(b);
    }
    for (const { row, i, values } of positive) {
      for (const index of [0, 1]) {
        const changes = zero[index].get(values[1 - index]);
        if (!changes?.size) hint('combination', row, i, index + 1);
      }
    }
  }
  return hints;
}
