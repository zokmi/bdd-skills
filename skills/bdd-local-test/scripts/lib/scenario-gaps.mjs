import { expandSteps } from './scenario-examples.mjs';

const columns = ['given', 'when', 'then'];
const fields = ['source', 'fault', 'priorityReason', 'question', 'method', 'values', 'rounds', ...columns];

/** 限定有限長度的單行規格，未列的欄位不可悄悄改變比對方式。 */
function validText(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 2048 &&
    value.trim() === value && !/[\x00-\x1f]/.test(value);
}

/** 一列規則是一個具體反例或邊界候選，所有預期必須由規則提供。 */
function expectation(input, index) {
  let rule = input;
  if (input?.rounds !== undefined) {
    if ('when' in input || 'then' in input || !Array.isArray(input.rounds) ||
        !input.rounds.length || input.rounds.length > 32 || !input.rounds.every((r, i) =>
          r && Object.keys(r).every(k => k === 'when' || k === 'then') &&
          Array.isArray(r.when) && (r.when.length || (i === 0 && input.given?.length)) &&
          Array.isArray(r.then) && r.then.length)) {
      throw new Error('第 ' + (index + 1) + ' 筆規則輪次無效');
    }
    rule = { ...input, when: input.rounds.flatMap(r => r.when), then: input.rounds.flatMap(r => r.then) };
  }
  const values = rule?.values ?? {};
  if (!rule || !Object.keys(rule).every(key => fields.includes(key)) ||
      ![rule.source, rule.fault, rule.priorityReason].every(validText) ||
      (rule.question !== undefined && !validText(rule.question)) ||
      (rule.method !== undefined && !['UI', 'API', 'DB'].includes(rule.method)) ||
      !columns.every(key => Array.isArray(rule[key]) && rule[key].length <= 32 && rule[key].every(validText)) ||
      (!rule.when.length && !rule.given.length) || !rule.then.length || typeof values !== 'object' || Array.isArray(values) ||
      rule.values === null || !Object.keys(values).every(validText) ||
      !Object.values(values).every(v => v === '' || validText(v))) {
    throw new Error('第 ' + (index + 1) + ' 筆規則不完整或欄位無效');
  }
  const variables = new Set(columns.flatMap(key => rule[key].flatMap(s => [...s.matchAll(/<([^<>]+)>/g)].map(m => m[1]))));
  if (Object.keys(values).some(key => !variables.has(key))) throw new Error('規則含未使用的輸入欄位');
  const expanded = expandSteps(rule, values);
  if (!input.rounds) return { ...input, values, ...expanded };
  return { ...input, values, given: expanded.given, rounds: input.rounds.map(r => ({
    when: expanded.when.splice(0, r.when.length), then: expanded.then.splice(0, r.then.length),
  })) };
}

/** 依來源行分輪，例表只切割同一列展開後的文字。 */
export function roundsOf(row) {
  if (row.rounds) return row.rounds;
  if (!row.roundLines) return [{ when: row.when, then: row.then }];
  let w = 0, t = 0;
  return row.roundLines.map(({ whenLines, assertionLines }) => ({
    when: row.when.slice(w, w += whenLines.length),
    then: row.then.slice(t, t += assertionLines.length),
  }));
}

/** 只把引號外的查詢動詞視為可能同義，絕不用於認定覆蓋。 */
function similar(text) {
  const quotes = new Map([['「', '」'], ['『', '』'], ['"', '"'], ["'", "'"]]);
  let end = null;
  return text.replace(/搜尋|[「」『』"']/g, word => {
    if (end) {
      if (word === end) end = null;
    } else if (word === '搜尋') return '查詢';
    else end = quotes.get(word);
    return word;
  });
}

/** 操作按輪保留順序，斷言附輪次防止跨輪借用。 */
function indexed(row) {
  const rounds = roundsOf(row);
  const operations = rounds.map(r => r.when);
  const key = JSON.stringify([row.given, operations]);
  const near = JSON.stringify([row.given, operations.map(list => list.map(similar))]);
  const results = rounds.flatMap((r, i) => r.then.map(text => JSON.stringify([i + 1, text])));
  return { ...row, key, near, results };
}

/** 保留標題、實際例表與斷言位置。補列目標只指向大綱，避免誤引其他輸入。 */
function target(row, outline = false) {
  const { feature, id, line, rowLine, assertionLines } = row;
  return { feature, id, line, rowLine: outline ? null : rowLine, assertionLines, rounds: row.roundLines };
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
    const filled = indexed({ ...expandSteps(row.template, rule.values), roundLines: row.roundLines });
    if (filled.key !== key || !filled.results.some(text => rule.results.includes(text))) continue;
    if (hasExtra(filled.results, rule.results)) ambiguous.push(target(row, true));
    else if (!hasExtra(rule.results, filled.results)) matches.push(target(row, true));
  }
  if (ambiguous.length) return { status: 'pending', reason: '可用大綱含未對應的結果，請核對原文',
    targets: [...ambiguous, ...matches] };
  return matches.length ? { status: 'missingInput', targets: matches } : null;
}

/** 一個完整命中必須來自同一列，不能拼接跨情境的部分斷言。 */
function classify(rule, peers, rows, partial) {
  /** 尚未確認的規則或文件都不推算確定缺口。 */
  const pending = (reason, targets = []) => ({ status: 'pending', reason, targets });
  const key = rule.key;
  /** 指定手段時只認同一情境的對應標籤。 */
  const sameMethod = row => !rule.method || row.methods.includes(rule.method);
  const candidates = rows.filter(row => sameMethod(row) && row.key === key);
  const related = peers.filter(p => (!p.method || !rule.method || p.method === rule.method) && p.key === key);
  const open = related.find(p => p.question);
  if (open) return pending(open.source + '：' + open.question);
  if (related.some(p => JSON.stringify(p.results) !== JSON.stringify(rule.results))) {
    return pending('相同前置與操作的需求不一致：' + related.map(p => p.source).join('、'));
  }
  const synonyms = rows.filter(row => sameMethod(row) && row.key !== key && row.near === rule.near);
  if (synonyms.length) return pending('操作可能同義，請核對用詞與結果', [...candidates, ...synonyms].map(row => target(row)));
  const complete = candidates.filter(row => rule.results.every(text => row.results.includes(text)));
  const contrary = candidates.some(row => hasExtra(row.results, rule.results));
  if (contrary) return pending('同一輸入有不同結果，請核對原文', candidates.map(row => target(row)));
  if (complete.length) return { status: 'covered', targets: complete.map(row => target(row)) };
  if (partial) return pending('查閱範圍不完整，請先核對未解析的檔案');
  if (candidates.length) {
    const matches = candidates.map(row => ({ row, missing: rule.results.filter(text => !row.results.includes(text)) }));
    matches.sort((a, b) => a.missing.length - b.missing.length);
    const { row, missing } = matches[0];
    const tied = matches.filter(item => item.missing.length === missing.length);
    if (tied.length > 1) return pending('補斷言位置不唯一，請核對情境與例表', tied.map(item => target(item.row)));
    const byRound = new Map();
    for (const item of missing) {
      const [round, text] = JSON.parse(item);
      if (!byRound.has(round)) byRound.set(round, []);
      byRound.get(round).push(text);
    }
    const missingRounds = Array.from(byRound, ([round, missing]) => ({ round, missing }));
    return { status: 'missingAssertion', missing: missingRounds.flatMap(r => r.missing), missingRounds, targets: [target(row)] };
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
  const peers = expected.map(indexed);
  const unchecked = examples.filter(row => row.reason);
  const rows = examples.filter(row => !row.reason).map(indexed);
  const counts = { covered: 0, missingInput: 0, missingAssertion: 0, missingFlow: 0, pending: 0 };
  const findings = expected.map((rule, i) => {
    const result = classify(peers[i], peers, rows, unchecked.length > 0);
    counts[result.status]++;
    return { ...rule, ...result };
  });
  return { contractVersion: 1, grantsProof: false, productApproved: false, counts, findings,
    repairs: groupRepairs(findings), unchecked };
}

/**
 * 合併唯一定位的修補建議。members 是逐筆 findings 的零起算索引，保留各自的行號與來源。
 * @param {object[]} findings 已完成判讀的逐筆結果。
 * @returns {object[]} 同一情境、手段、輪次及文字共用一項斷言，補列另按欄名和值區分。
 */
export function groupRepairs(findings) {
  const groups = new Map();
  findings.forEach((finding, index) => {
    if (finding.targets.length !== 1) return;
    const { feature, id, line } = finding.targets[0];
    /** 只合併修補內容相同的建議，絕不合併不同情境的覆蓋證據。 */
    function add(detail) {
      const key = JSON.stringify([feature, id, line, finding.method, detail]);
      if (!groups.has(key)) groups.set(key, { feature, id, line, ...detail, members: [] });
      const { members } = groups.get(key);
      if (members.at(-1) !== index) members.push(index);
    }
    if (finding.status === 'missingInput') {
      const values = Object.fromEntries(Object.keys(finding.values).sort().map(k => [k, finding.values[k]]));
      add({ action: 'addRow', values });
    }
    if (finding.status === 'missingAssertion') {
      for (const { round, missing } of finding.missingRounds) {
        for (const assertion of missing) add({ action: 'addAssertion', round, assertion });
      }
    }
  });
  return [...groups.values()];
}
