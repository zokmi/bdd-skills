import { expandSteps } from './scenario-examples.mjs';

const columns = ['given', 'when', 'then'];
const fields = ['source', 'fault', 'priorityReason', 'question', 'method', 'values', ...columns];

/** 限定有限長度的單行規格，未列的欄位不可悄悄改變比對方式。 */
function validText(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 2048 &&
    value.trim() === value && !/[\x00-\x1f]/.test(value);
}

/** 一列規則是一個具體反例或邊界候選，所有預期必須由規則提供。 */
function expectation(rule, index) {
  const values = rule?.values ?? {};
  if (!rule || !Object.keys(rule).every(key => fields.includes(key)) ||
      ![rule.source, rule.fault, rule.priorityReason].every(validText) ||
      (rule.question !== undefined && !validText(rule.question)) ||
      (rule.method !== undefined && !['UI', 'API', 'DB'].includes(rule.method)) ||
      !columns.every(key => Array.isArray(rule[key]) && rule[key].length <= 32 && rule[key].every(validText)) ||
      !rule.when.length || !rule.then.length || typeof values !== 'object' || Array.isArray(values) ||
      rule.values === null || !Object.keys(values).every(validText) ||
      !Object.values(values).every(v => v === '' || validText(v))) {
    throw new Error('第 ' + (index + 1) + ' 筆規則不完整或欄位無效');
  }
  const variables = new Set(columns.flatMap(key => rule[key].flatMap(s => [...s.matchAll(/<([^<>]+)>/g)].map(m => m[1]))));
  if (Object.keys(values).some(key => !variables.has(key))) throw new Error('規則含未使用的輸入欄位');
  return { ...rule, values, ...expandSteps(rule, values) };
}

/** 同一前置與觸發才可對照，步驟的順序有意義。 */
function flow(row) {
  return JSON.stringify([row.given, row.when]);
}

/** 保留標題、實際例表與斷言位置。補列目標只指向大綱，避免誤引其他輸入。 */
function target(row, outline = false) {
  const { feature, id, line, rowLine, assertionLines } = row;
  return { feature, id, line, rowLine: outline ? null : rowLine, assertionLines };
}

/** 比對同一輸入的全部結果，未能對應的額外斷言可能與需求相反。 */
function hasExtra(actual, expected) {
  return actual.some(text => !expected.includes(text));
}

/** 以新輸入各展開一次大綱。不同結果分支不混用，部分吻合的矛盾範本須人工核對。 */
function suggestOutline(rows, rule, key) {
  if (!Object.keys(rule.values).length) return null;
  const checked = new Set();
  const matches = [], ambiguous = [];
  for (const row of rows) {
    if (!row.template || checked.has(row.template) || (rule.method && !row.methods.includes(rule.method))) continue;
    checked.add(row.template);
    if (Object.keys(row.values).length !== Object.keys(rule.values).length ||
        !Object.keys(row.values).every(k => Object.hasOwn(rule.values, k))) continue;
    const filled = expandSteps(row.template, rule.values);
    if (flow(filled) !== key || !filled.then.some(text => rule.then.includes(text))) continue;
    if (hasExtra(filled.then, rule.then)) ambiguous.push(target(row, true));
    else if (!hasExtra(rule.then, filled.then)) matches.push(target(row, true));
  }
  if (ambiguous.length) return { status: 'pending', reason: '可用大綱含未對應的結果，請核對原文',
    targets: [...ambiguous, ...matches] };
  return matches.length ? { status: 'missingInput', targets: matches } : null;
}

/** 一個完整命中必須來自同一列，不能拼接跨情境的部分斷言。 */
function classify(rule, peers, rows, partial) {
  /** 尚未確認的規則或文件都不推算確定缺口。 */
  const pending = (reason, targets = []) => ({ status: 'pending', reason, targets });
  const key = flow(rule);
  /** 指定手段時只認同一情境的對應標籤。 */
  const sameMethod = row => !rule.method || row.methods.includes(rule.method);
  const candidates = rows.filter(row => sameMethod(row) && row.key === key);
  const related = peers.filter(p => (!p.method || !rule.method || p.method === rule.method) && p.key === key);
  const open = related.find(p => p.question);
  if (open) return pending(open.source + '：' + open.question);
  if (related.some(p => JSON.stringify(p.then) !== JSON.stringify(rule.then))) {
    return pending('相同前置與操作的需求不一致：' + related.map(p => p.source).join('、'));
  }
  const complete = candidates.filter(row => rule.then.every(text => row.then.includes(text)));
  const contrary = candidates.some(row => hasExtra(row.then, rule.then));
  if (contrary) return pending('同一輸入有不同結果，請核對原文', candidates.map(row => target(row)));
  if (complete.length) return { status: 'covered', targets: complete.map(row => target(row)) };
  if (partial) return pending('查閱範圍不完整，請先核對未解析的檔案');
  if (candidates.length) {
    const matches = candidates.map(row => ({ row, missing: rule.then.filter(text => !row.then.includes(text)) }));
    matches.sort((a, b) => a.missing.length - b.missing.length);
    const { row, missing } = matches[0];
    return { status: 'missingAssertion', missing, targets: [target(row)] };
  }
  return suggestOutline(rows, rule, key) ?? { status: 'missingFlow', targets: [] };
}

/**
 * 比對同功能的規則與跨檔例表。僅回傳文件覆蓋建議，不接觸實測結果。
 * @param {object[]} rules 已附來源、預期、錯誤假設與優先理由的具體規則。
 * @param {object[]} examples parseExamples 的所有列與未解析位置。
 * @returns {object} 五種建議的計數、逐筆定位與未比對範圍。
 */
export function compareCoverage(rules, examples) {
  if (!Array.isArray(rules) || !rules.length || rules.length > 256) throw new Error('須提供 1 至 256 筆規則');
  if (!Array.isArray(examples) || !examples.length || examples.length > 4096) throw new Error('情境範圍空白或超過 4096 列');
  const expected = rules.map(expectation);
  const peers = expected.map(rule => ({ ...rule, key: flow(rule) }));
  const unchecked = examples.filter(row => row.reason);
  const rows = examples.filter(row => !row.reason).map(row => ({ ...row, key: flow(row) }));
  const counts = { covered: 0, missingInput: 0, missingAssertion: 0, missingFlow: 0, pending: 0 };
  const findings = expected.map(rule => {
    const result = classify(rule, peers, rows, unchecked.length > 0);
    counts[result.status]++;
    return { ...rule, ...result };
  });
  return { contractVersion: 1, grantsProof: false, productApproved: false, counts, findings, unchecked };
}
