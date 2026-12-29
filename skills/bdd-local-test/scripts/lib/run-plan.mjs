import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { validateBatchScope } from './approved-batch.mjs';
import { parseContractJson } from './parallel-contracts.mjs';
import { checkPlanBeforePublication, liveRevisionIssues, loadApprovedPlan, parseApprovedPlan } from './parallel-plan.mjs';
import { requireUniqueReceiptOptions } from './receipt-options.mjs';
import { validCode } from './run-handoff.mjs';
import { resolveNewOutput, writeNewFile } from './write-new-file.mjs';

/** 驗證選項組合，避免將預覽或局部參數誤認為寫入請求。 */
function planOptions(args) {
  const string = { type: 'string' };
  const options = { dir: string, 'run-id': string, selection: string, group: string, assertions: string,
    output: string, preview: { type: 'boolean' } };
  const { values, tokens } = parseArgs({ args, tokens: true, options });
  requireUniqueReceiptOptions(tokens, Object.keys(options));
  const { dir, 'run-id': runId, selection, group, assertions, output, preview } = values;
  if (process.env.BDD_HANDOFF_DIR || !dir?.trim() || !validCode(runId) ||
      [selection, assertions, output].some(value => value !== undefined && !value.trim()) ||
      (selection ? !validCode(group) : group !== undefined || assertions || output) || (preview && output)) {
    throw Error('需要主代理指定本輪目錄與輪次，寫入及預覽請分開使用');
  }
  return { dir, runId, selection, group, assertions, output };
}

/** 只取普通檔案的原始位元組，讓斷言表及送審清單綁定同一份選測。 */
function source(name) {
  const file = path.resolve(name);
  if (!fs.lstatSync(file).isFile()) throw Error('需要一般檔案');
  const bytes = fs.readFileSync(file);
  const reference = { path: file, sha256: createHash('sha256').update(bytes).digest('hex') };
  return { reference, data: parseContractJson(bytes, file) };
}

/** 不推定驗證手段、情境種類或斷言。缺表時僅列出選測原件中的待補項目。 */
function candidate({ runId, selection, group, assertions }, file) {
  const { reference, data } = source(selection);
  const { repo, revision: { head, dirtySha256 }, engineeringChecks, selected } = data;
  const table = assertions && source(assertions);
  if (table && (table.data.runId !== runId || table.data.selectionSha256 !== reference.sha256)) {
    throw Error('斷言表與本輪選測不符');
  }
  const scenarios = table ? table.data.scenarios : selected.flatMap(({ feature, scenarios }) =>
    scenarios.flatMap(({ ids }) => ids.map(id => ({ feature, id }))));
  const draft = { contractVersion: 3, scope: 'batch', runId, selections: [reference],
    groups: [{ groupId: group, repo, revision: { head, dirtySha256 }, scenarios, engineeringChecks }] };
  if (!table && scenarios.length) {
    // 尚無逐案斷言時仍須核對選測狀態、輪次及工程項，不生成可派工的假清單。
    const batchEvidence = validateBatchScope(draft, () => { throw Error('選測工作區不一致'); });
    return { plan: { ...draft, batchEvidence }, issue: 'missing-assertions' };
  }
  const bytes = Buffer.from(JSON.stringify(draft, null, 2) + '\n');
  return { plan: parseApprovedPlan(bytes, file), bytes, table: table?.reference };
}

/** 僅列核對所需的代碼與引用，不複製斷言、帳號、憑證或實際業務資料。 */
function summary(plan, context, issue = null) {
  const groups = plan.groups.map(({ groupId, revision, scenarios, engineeringChecks }, index) => {
    const state = context?.report.groups[index];
    const assignment = context?.entries.get(groupId)?.assignment;
    return {
      groupId, revision,
      scenarios: scenarios.map(({ feature, id, kind }) => ({ feature, id, kind })),
      engineeringChecks: (engineeringChecks ?? []).map(({ id, path }) => ({ id, path })),
      dependsOn: assignment?.dependsOn ?? null,
      status: state?.status ?? (issue ? 'blocked' : 'review-required'),
      reason: state?.reason ?? issue ?? 'review-required',
    };
  });
  const gaps = groups.filter(g => !['ready', 'running', 'completed'].includes(g.status))
    .map(({ groupId, reason }) => ({ groupId, reason }));
  const selections = (plan.batchEvidence ?? []).map(({ path, sha256, issue, base }) => ({ path, sha256, issue, base }));
  return { issue, scope: plan.scope, approvedPlanSha256: plan.reference?.sha256 ?? null, groups, gaps, selections,
    status: issue ? 'blocked' : context ? 'planned' : 'review-required',
    next: issue === 'missing-assertions' ? 'supply-assertions' : issue || !context ? 'review-plan' : 'run-next' };
}

/** 只有完全沒有派工與觀察時可走預審，殘缺或不同輪的派工不得降級。 */
function hasDispatch(root) {
  if (fs.lstatSync(path.join(root, 'run-state.json'), { throwIfNoEntry: false })) return true;
  const groups = path.join(root, 'groups');
  const stat = fs.lstatSync(groups, { throwIfNoEntry: false });
  return Boolean(stat && (!stat.isDirectory() || fs.readdirSync(groups).length));
}

/** 已有派工沿用調度查核，未派工則核對完整候選與送審原件。 */
function inspectPlan(options, inspectContext) {
  const { dir, runId, selection, output } = options;
  if (!fs.lstatSync(dir).isDirectory()) throw Error('需要本輪目錄');
  const root = fs.realpathSync.native(dir);
  const file = path.join(root, 'approved-plan.json');
  const existing = fs.lstatSync(file, { throwIfNoEntry: false });
  const dispatched = hasDispatch(root);
  if (selection) {
    if (existing || dispatched || (output && path.resolve(output) !== path.resolve(dir, 'approved-plan.json'))) {
      throw Error('只允許在尚未派工的本輪目錄新建 approved-plan.json');
    }
    const { plan, bytes, table, issue } = candidate(options, file);
    const destination = !issue && output && resolveNewOutput([plan.groups[0].repo], file, '--output');
    if (liveRevisionIssues(plan.groups).length) return summary(plan, null, 'candidate-changed');
    checkPlanBeforePublication({ reference: plan.selections[0], selections: table ? [table] : [] });
    if (hasDispatch(root) || fs.realpathSync.native(dir) !== root) throw Error('本輪目錄已變更');
    if (issue) return summary(plan, null, issue);
    if (destination) writeNewFile(destination.file, bytes, 0o600, destination.staged);
    return { ...summary(plan), written: Boolean(output) };
  }
  if (!existing?.isFile()) throw Error('找不到本輪核准清單');
  const context = dispatched && inspectContext(root, runId);
  const plan = context ? context.plan : loadApprovedPlan(file);
  if (plan.runId !== runId || plan.reference.path !== file) throw Error('清單輪次或位置不符');
  if (plan.contractVersion !== 3) return { issue: 'legacy-plan' };
  if (context) {
    const issue = context.report.issue ?? context.snapshot.reason ??
      context.report.groups.find(g => ['unknown', 'unverified'].includes(g.status))?.reason;
    return summary(plan, context, issue);
  }
  const changed = liveRevisionIssues(plan.groups).length > 0;
  checkPlanBeforePublication(plan);
  if (hasDispatch(root)) throw Error('查詢期間派工已變更');
  return summary(plan, null, changed ? 'candidate-changed' : null);
}

/** 核對本輪 v3 選測、版本及相依，只在明示輸出時建立待審候選。 */
export function planCommand(args, inspectContext, emit = row => console.log(JSON.stringify(row))) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log([
      'bdd run plan --dir DIR --run-id ID [--preview]',
      'bdd run plan --dir DIR --run-id ID --selection FILE --group ID [--assertions FILE] [--preview | --output FILE]',
      '一般情境須提供含 runId、selectionSha256 與 scenarios 的逐案斷言表。',
      '預設唯讀。僅能新建本輪 approved-plan.json，另須獨立審核。',
    ].join('\n'));
    return 0;
  }
  const start = performance.now();
  let code = 2;
  let row = { schemaVersion: 1, runId: null, approvedPlanSha256: null, status: 'blocked', issue: 'invalid-arguments',
    next: 'check-options', groups: [], selections: [], gaps: [], written: false };
  try {
    const options = planOptions(args);
    row.runId = options.runId;
    row.issue = 'invalid-plan';
    row.next = 'review-plan';
    const result = inspectPlan(options, inspectContext);
    row = { ...row, ...result };
    code = result.issue ? 1 : 0;
  } catch {
    // 原件、Git 和參數錯誤可能帶有業務內容或機密，僅交付可安全傳遞的代碼。
  }
  emit({ ...row, elapsedMs: Math.round(performance.now() - start) });
  return code;
}
