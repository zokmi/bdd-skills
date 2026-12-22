import path from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { loadAssessment, loadGroup, safeText } from './assessment-input.mjs';
import { recordedScenarios } from './parallel-summary.mjs';
import { hasEngineeringCoverage } from './engineering-checks.mjs';
import { statusFields } from './summary-cli.mjs';
import { requireUniqueReceiptOptions } from './receipt-options.mjs';

/** 情境依檔案、編號、角色定位，工程 ID 只在當組內使用。 */
export function key({ feature, id, kind }) {
  return JSON.stringify([feature ?? null, id, kind ?? null]);
}

/** 逐一對照核准的項目，不可由回報的列數決定分母。 */
export function planned(group) {
  return [...group.scenarios, ...(group.engineeringChecks ?? []).map(check => ({
    id: check.id, path: check.path, assertions: [{ ...check, method: '工程' }],
  }))];
}

/** 按項目彙總，保留 verification.json 的四個欄位名稱。 */
function totals(items) {
  const result = { passed: 0, failed: 0, blocked: 0, notRun: 0 };
  for (const item of items) result[statusFields[item.status]]++;
  return result;
}

/** 保留已確認的錯誤，其他項目缺件不會沖銷錯誤。 */
function verdict(items) {
  if (items.some(item => item.comparison === 'FAIL')) return 'FAIL';
  return items.some(item => item.comparison !== 'PASS') ? 'BLOCKED' : 'PASS';
}

/** 原輪必須剛好覆蓋核准集合，包含工程組的空情境清單。 */
function exactScenarios(round, scenarios) {
  const remaining = new Set(scenarios.map(key));
  for (const { path: feature, role: kind, ids } of round.scenarios) {
    if (!Array.isArray(ids) || !ids.length) return false;
    for (const id of ids) if (!remaining.delete(key({ feature, kind, id }))) return false;
  }
  return remaining.size === 0 && recordedScenarios(round, scenarios).size === scenarios.length;
}

/** 驗證同一份交接中的核准版、原輪、回報與觀察，舊版不得補成本輪實測。 */
function validate({ group, pin, result, runId, approvedPlanSha256 }, round, observations) {
  const { revision, groupId } = group;
  const { attempt, roundIndex, serviceVersion } = pin;
  const identity = { runId, groupId, attempt, roundIndex, serviceVersion, approvedPlanSha256 };
  if (!Number.isSafeInteger(attempt) || attempt < 1 || !Number.isSafeInteger(roundIndex) || roundIndex < 0 ||
      pin.runId !== runId || pin.groupId !== groupId || result.runId !== runId || result.groupId !== groupId ||
      result.attempt !== attempt || result.approvedPlanSha256 !== approvedPlanSha256 ||
      result.verification.roundIndex !== roundIndex || result.execution.serviceVersion !== serviceVersion ||
      (group.scenarios.length && !serviceVersion?.trim()) || round.head !== revision.head ||
      !isDeepStrictEqual(round.revision, revision) || !isDeepStrictEqual(observations.revision, revision) ||
      !Array.isArray(round.dirtyPaths) || Boolean(round.dirtyPaths.length) !== (revision.dirtySha256 !== null) ||
      !Array.isArray(observations.readings) || Object.entries(identity).some(([k, v]) => observations[k] !== v)) {
    throw new Error('版本或輪次無法對齊');
  }
  const submitted = [...result.scenarios, ...(result.engineeringChecks ?? [])];
  const rows = new Map(submitted.map(row => [key(row), row]));
  const ids = new Set(round.engineeringChecks ?? []);
  const assigned = group.engineeringChecks ?? [];
  if (rows.size !== submitted.length || planned(group).length !== rows.size ||
      !planned(group).every(row => rows.has(key(row))) ||
      !exactScenarios(round, result.scenarios) ||
      !hasEngineeringCoverage(round) || ids.size !== assigned.length ||
      assigned.some(check => !ids.has(check.id) ||
        !round.engineeringSources.some(s => s.id === check.id && s.path === check.path) ||
        (rows.get(key(check)).expected !== null && rows.get(key(check)).expected !== check.expected))) {
    throw new Error('原輪範圍無法對齊');
  }
  return { rows, identity };
}

/** 以項目和零起算的斷言位置核對全部觀察，重複或越界皆不任選一筆。 */
function readingsByItem(items, observations) {
  const index = new Map(items.map(item => [key(item), new Array(item.assertions.length)]));
  for (const [i, reading] of observations.readings.entries()) {
    const row = index.get(key(reading));
    const n = reading.assertion;
    if (!row || !Number.isSafeInteger(n) || n < 0 || n >= row.length || row[n]) throw new Error('斷言重複或範圍不符');
    row[n] = { reading, index: i };
  }
  return index;
}

/** 分開列出未驗部分與最小補測，不以工具退出碼或假設填補觀察。 */
function assessOne(spec, entry, reference) {
  const { expected, action, method } = spec;
  const base = { expected, action, method, actual: null, classification: null,
    location: entry ? reference + '#/readings/' + entry.index : null, difference: null };
  /** 已知未驗與暫時無法查證的狀態分開處理。 */
  function gap(unverified, next, uncertain = true, status = 'blocked', diagnosis = 'insufficient-evidence') {
    return { ...base, status, diagnosis, unverified, next, uncertain };
  }
  const reading = entry?.reading;
  if (!reading || reading.method !== method || reading.action !== action || reading.source === 'unreadable') {
    return gap('缺少可核對的本輪觀察', '取回同版同手段原件並核對操作');
  }
  const { source, actual, reason } = reading;
  if (source === 'blocked' || source === 'not-run') {
    if (typeof reason !== 'string' || !reason.trim()) return gap('缺少未驗原因', '確認執行狀態與解除條件');
    const summary = safeText(reason) ? reason : '原因已隱藏，請於受控環境核對';
    return source === 'blocked'
      ? gap(summary, '解除環境限制後補測此操作', false, source, 'environment-blocked')
      : gap(summary, '安排執行此操作', false, source, 'not-run');
  }
  if (typeof source !== 'string' || !source.trim()) return gap('無法確認觀察來源', '補原始來源');
  if (source !== 'execution') return gap('此來源缺少必要實測', '補測此操作並保留結果', false);
  if (typeof actual !== 'string' || !actual.trim()) return gap('缺少觀察值', '取回原件，確認缺件再補測');
  if (/^UI(?:$|[，,\s])/i.test(method)) {
    return { ...gap('畫面須獨立目視', '核對同版遮罩圖與操作', true, 'blocked', 'visual-review'), actual: safeText(actual) ? actual : null };
  }
  if (!['API', 'DB', '工程'].includes(method)) return gap('無法直接比較', '依核准手段讀原件');
  const equal = actual === expected;
  return { ...base, actual: safeText(actual) ? actual : null, classification: 'Tested', status: equal ? 'passed' : 'failed', diagnosis: equal ? 'passed' : 'failed',
    difference: equal ? null : '觀察值與核准預期不符', unverified: null, uncertain: false,
    next: equal ? null : '保留失敗原件，修正後重跑此操作' };
}

/** 依核准順序分輪，只合併連續的相同操作，保留各斷言的獨立判讀。 */
function operationTable(assertions) {
  const followUp = [];
  let operation = 0;
  for (const [index, row] of assertions.entries()) {
    if (row.action !== assertions[index - 1]?.action) operation++;
    Object.assign(row, { operation, assertion: index });
    if (row.status === 'passed') continue;
    const task = taskFor(row);
    let entry = followUp.at(-1);
    if (entry?.operation !== operation) {
      entry = { operation, action: row.action, assertions: [], tasks: [], task, restoreThrough: 0 };
      followUp.push(entry);
    }
    entry.assertions.push(index);
    if (!entry.tasks.includes(task)) entry.tasks.push(task);
    if (task === 'retest') {
      entry.task = task;
      entry.restoreThrough = operation - 1;
    } else if (task === 'retrieve' && entry.task === 'review') entry.task = task;
  }
  return { assertions, followUp };
}

/** 一項可含多列，任何明確失敗均優先，部分未驗不得進入通過數。 */
function assessItem(item, reported, entries, links, reference, incomplete) {
  const { assertions: specs, ...identity } = item;
  const assertions = specs.map((spec, i) => assessOne(spec, entries[i], reference));
  const status = ['failed', 'blocked', 'not-run'].find(s => assertions.some(a => a.status === s)) ?? 'passed';
  const uncertain = assertions.some(a => a.uncertain);
  const wrongLabel = assertions.some((a, i) => {
    const claim = entries[i]?.reading.classification;
    return claim != null && claim !== a.classification;
  });
  const invalid = wrongLabel || reported.status !== status && (!uncertain || status === 'failed' ||
    (reported.status === 'passed' && assertions.some(a => !a.uncertain && a.status !== 'passed')));
  const comparison = invalid ? 'FAIL' : incomplete || !links || uncertain ? 'BLOCKED' : 'PASS';
  return { ...identity, reported: reported.status, anchors: links ?? [], ...operationTable(assertions), comparison,
    status: (!links || incomplete) && status === 'passed' ? 'blocked' : status,
    issue: wrongLabel ? '實測分類不符或誤用 Proven' : !links ? '缺報告錨點或原始觀察引用' : invalid ? '回報狀態與逐項觀察不符' :
      incomplete ? '核對未完成派工及尚未解除的阻礙' : null };
}

/** 假設與排除只供呈現限制，必須和必要斷言分開。 */
function validLimitation(note) {
  const fields = [note?.source, note?.reason];
  if (note?.classification === 'Trusted') fields.push(note.impact);
  else if (note?.classification !== 'Not applicable') return false;
  return fields.every(value => typeof value === 'string' && value.trim());
}

/**
 * 比對已核對的單組原件，回傳逐斷言建議與回報差異，保留獨立審核。
 * @param {object} scope 由交接檔及核准清單取得的分組、版本、回報與已讀錨點。
 * @param {object} round 指定的 verification.json 輪次。
 * @param {object} observations 綁定同一輪次的結構化原始觀察。
 */
export function assessAssertions(scope, round, observations) {
  const { rows, identity } = validate(scope, round, observations);
  const { group, result, pin, anchors } = scope;
  const plan = planned(group);
  const index = readingsByItem(plan, observations);
  const incomplete = result.taskStatus !== 'completed' || result.blockers.length > 0;
  const items = plan.map(item => {
    const row = rows.get(key(item));
    return assessItem(item, row, index.get(key(item)), anchors.get(row), pin.observations, incomplete);
  });
  const counts = totals(items);
  const countMismatch = !isDeepStrictEqual(totals(rows.values()), round.result);
  const notes = observations.limitations ?? [];
  const limitations = Array.isArray(notes) ? notes.filter(validLimitation).map(({ classification, source, reason, impact }) =>
    classification === 'Trusted' ? { classification, source, reason, impact } : { classification, source, reason }) : [];
  const invalidNote = !Array.isArray(notes) || notes.length !== limitations.length;
  const comparison = countMismatch || invalidNote ? 'FAIL' : verdict(items);
  const reportedCounts = Object.fromEntries(Object.keys(counts).map(field => {
    const value = round.result?.[field];
    return [field, Number.isSafeInteger(value) && value >= 0 ? value : null];
  }));
  return { ...identity, revision: group.revision, items, counts, reportedCounts, comparison, limitations,
    issues: [invalidNote && '假設或排除缺依據，禁止 Proven', countMismatch && '原輪四數與回報項目不符', incomplete && '工作未完成或有未解除阻礙'].filter(Boolean),
    grantsProof: false, productApproved: false };
}

/** 僅依外部指定的交接摘要讀取全組，不搜尋最新檔，無法定位時仍保留核准分母。 */
export function assessReport(directory, sha256) {
  const root = path.resolve(directory);
  const { plan, handoff } = loadAssessment(root, sha256);
  const { runId, approvedPlanSha256 } = handoff;
  const groups = plan.groups.map(group => {
    const pin = handoff.groups.find(entry => entry.groupId === group.groupId);
    try {
      const { result, round, observations, anchors } = loadGroup(root, group, pin);
      return assessAssertions({ runId, approvedPlanSha256, group, pin, result, anchors }, round, observations);
    } catch {
      const items = planned(group).map(({ assertions, ...identity }) => ({ ...identity, status: 'blocked',
        ...operationTable(assertions.map(spec => assessOne(spec))), comparison: 'BLOCKED' }));
      return { groupId: group.groupId, items, counts: totals(items), comparison: 'BLOCKED',
        issues: ['交接版本、原件或斷言無法唯一對齊，請查回該組原件'] };
    }
  });
  return { contractVersion: 1, runId, approvedPlanSha256, groups, counts: totals(groups.flatMap(g => g.items)),
    comparison: verdict(groups), nextSteps: collectSteps(groups), grantsProof: false, productApproved: false, independentReviewRequired: true };
}

/** 依單一未通過斷言決定處置，與整輪優先任務分開。 */
function taskFor(row) {
  return row.diagnosis === 'visual-review' ? 'review' : row.uncertain ? 'retrieve' : 'retest';
}

/** 以報告內索引串接各組待辦，保留操作順序，不複製觀察原文或推定已有補測授權。 */
function collectSteps(groups) {
  const steps = [];
  groups.forEach((entry, group) => {
    if (entry.issues.length || entry.comparison === 'FAIL' || entry.items.some(item => item.issue)) {
      steps.push({ group, task: 'reconcile' });
    }
    entry.items.forEach((row, item) => {
      for (const { operation, tasks, assertions, restoreThrough } of row.followUp) {
        for (const task of tasks) {
          const selected = assertions.filter(i => taskFor(row.assertions[i]) === task);
          steps.push({ group, item, operation, task, assertions: selected, restoreThrough: task === 'retest' ? restoreThrough : 0 });
        }
      }
    });
  });
  return steps;
}

/** 退出碼僅表示是否完成判讀，審核結論與四數須分開讀取。 */
export function assessmentCommand(args) {
  const string = { type: 'string' };
  const { values, tokens } = parseArgs({ args, tokens: true, options: { root: string, sha256: string } });
  requireUniqueReceiptOptions(tokens, ['root', 'sha256']);
  if (!values.root || !values.sha256) throw new Error('須提供交接 --root 與 --sha256');
  console.log(JSON.stringify(assessReport(values.root, values.sha256)));
  return 0;
}
