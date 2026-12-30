import { handoffCommand } from './run-handoff.mjs';
import { profileCommand } from './run-profile.mjs';
import { batchCommand } from './run-batch.mjs';
import { benchmarkCommand } from './run-benchmark.mjs';
import { explainCommand } from './run-explain.mjs';
import { planCommand } from './run-plan.mjs';
import { finishCommand } from './run-finish.mjs';
import { scheduleCommand } from './run-schedule.mjs';
import { scopeChecker, prepareResources } from './run-receipts.mjs';
import { readRegistry, checkRegistryCursor } from './run-registry.mjs';
import { timestamp, claimTiming, TimingError, priorityWindow, dispatchOverview, readyReceipt, summarize, timings, reportLine } from './run-insights.mjs';
import { coordinate, overlay, recovery, recoveryAction } from './run-coordination.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { requireUniqueReceiptOptions } from './receipt-options.mjs';
import { exclusiveResource, parseContract, parseContractJson } from './parallel-contracts.mjs';
import {
  approvedRepoKey, checkDependencies, checkPlanBeforePublication, compareApprovedPlan,
  liveRevisionIssues, loadApprovedPlan,
} from './parallel-plan.mjs';
import { inspectSubmission } from './parallel-summary.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
const key = id => id.toLowerCase();

function requireDirectory(file) {
  if (!stat(file)?.isDirectory()) throw Error('Expected a local run directory: ' + file);
}

// Only the highest numbered attempt in each physical group directory is current.
// An incomplete retry must never silently fall back to a previous pass.
function discover(root) {
  const base = path.join(root, 'groups');
  const entries = [];
  const baseInfo = stat(base);
  if (!baseInfo) return entries;
  if (!baseInfo.isDirectory()) throw Error('Expected a local run directory: ' + base);
  const groups = fs.readdirSync(base, { withFileTypes: true });
  groups.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  for (const entry of groups) {
    if (entry.isFile()) continue;
    const name = entry.name;
    const dir = path.join(base, name);
    if (!entry.isDirectory()) throw Error('Expected a local run directory: ' + dir);
    const coordination = path.join(dir, 'coordination');
    requireDirectory(coordination);
    let attempt = 0;
    for (const n of fs.readdirSync(coordination)) {
      if (!n.startsWith('attempt-')) continue;
      const number = Number(n.slice(8));
      if (!Number.isSafeInteger(number) || number < 1 || n !== 'attempt-' + number) throw Error('Invalid attempt directory');
      if (number > attempt) attempt = number;
    }
    if (!attempt) throw Error('Missing group attempt: ' + name);
    const folder = path.join(coordination, 'attempt-' + attempt);
    requireDirectory(folder);
    const file = path.join(folder, 'assignment.json');
    const result = path.join(folder, 'result.json');
    entries.push({ file, result, attempt, dir });
  }
  return entries;
}

function readSnapshot(file, plan, ids, now, context, bytes, parsed) {
  if (!bytes) return { reason: 'missing-observation' };
  const state = parsed ?? parseContractJson(bytes, file);
  context.coordination = state?.coordination;
  if (![1, 2].includes(state?.contractVersion) || state.runId !== plan.runId || !Array.isArray(state.groups)) {
    throw Error('Invalid run-state.json or runId mismatch');
  }
  if (state.approvedPlanSha256 !== plan.reference.sha256) return { reason: 'plan-changed' };
  if (state.review !== 'PASS') return { reason: 'review-required' };
  const observed = timestamp(state.observedAt);
  const expires = timestamp(state.validUntil);
  if (!(observed <= now && now < expires)) return { reason: 'stale-observation' };
  if (state.contractVersion === 1 && state.reviewResults !== undefined) throw Error('Structured receipts require run-state v2');
  const groups = new Map();
  for (const row of state.groups) {
    if (!ids.has(row?.groupId) || groups.has(row.groupId)) throw Error('Unknown or duplicate observation group');
    if (row.readyResources !== undefined && (!Array.isArray(row.readyResources) ||
        !row.readyResources.every(id => typeof id === 'string'))) throw Error('Invalid readyResources');
    if (state.contractVersion === 1 && ['reviewId', 'reviewResult', 'fixtureResult', 'environmentResult'].some(k => Object.hasOwn(row, k))) {
      throw Error('Structured receipts require run-state v2');
    }
    groups.set(row.groupId, row);
  }
  return { groups, structured: state.contractVersion === 2, reviews: state.reviewResults, expires, observed, approvedAt: state.approvedAt };
}

function firstItem(group) {
  const scenario = group.scenarios[0];
  if (scenario) return { type: 'scenario', feature: scenario.feature, id: scenario.id, kind: scenario.kind };
  const check = group.engineeringChecks?.[0];
  if (check) return { type: 'engineering', id: check.id, path: check.path };
  throw Error('No approved item: ' + group.groupId);
}

function stop(row, status, reason, detail = {}) {
  return Object.assign(row, { status, reason, ...detail });
}

function classify(plan, group, entry, snapshot, checkTiming) {
  const row = { groupId: group.groupId, attempt: entry?.attempt ?? null };
  if (!entry) return stop(row, 'unknown', 'missing-assignment');
  const { file, result, assignment: a } = entry;
  const observation = snapshot.groups?.get(group.groupId);
  const bound = observation && observation.attempt === a.attempt && observation.assignmentSha256 === entry.hash;
  const resultBytes = readBytes(result);
  entry.resultHash = resultBytes && digest(resultBytes);
  if (bound && snapshot.structured && !snapshot.scopeApproved(group, observation)) {
    return stop(row, entry.resultHash ? 'unverified' : 'unknown', 'review-required');
  }
  if (entry.resultHash) {
    let summary;
    try { summary = inspectSubmission(file, plan, group, a, resultBytes); }
    catch { return stop(row, 'unverified', 'invalid-result', { source: result }); }
    if (snapshot.structured && summary.resultVersion !== 2) {
      return stop(row, 'unverified', 'result-version', { source: result });
    }
    entry.submission = summary;
    row.counts = summary.counts;
    if (summary.issues.length) return stop(row, 'unverified', 'check-evidence', {
      source: result, firstIssue: summary.issues[0],
    });
    if (!summary.eligibleForReview) return stop(row, 'incomplete', 'non-passing', { source: result });
    if (!bound || observation.activity !== 'completed' || observation.resultSha256 !== entry.resultHash) {
      return stop(row, 'unverified', snapshot.reason ?? 'confirm-completion', { source: result });
    }
    // Older observations omit these fields. Explicit conflicts must not unlock dependants.
    if (observation.role !== undefined && observation.role !== a.account.role) {
      return stop(row, 'unverified', 'role', { source: result });
    }
    if (observation.serviceVersion !== undefined && observation.serviceVersion !== a.target.serviceVersion) {
      return stop(row, 'unverified', 'service-version', { source: result });
    }
    for (const [field, reason] of [['authorized', 'authorization'], ['stageReady', 'stage'],
      ['preconditionsVerified', 'preconditions']]) {
      if (observation[field] !== undefined && observation[field] !== true) {
        return stop(row, 'unverified', reason, { source: result });
      }
    }
    return stop(row, 'completed', 'verified-result', { source: result, released: observation.released === true &&
      summary.released });
  }
  if (!bound) return stop(row, 'unknown', snapshot.reason ?? (observation ? 'assignment-changed' : 'missing-observation'));
  if (observation.activity === 'running') return stop(row, 'running', 'active');
  if (observation.activity !== 'idle') return stop(row, 'unknown', 'confirm-activity');
  if (observation.stageReady !== true) return stop(row, 'waiting', 'stage');
  if (observation.authorized !== true || !a.environment.confirmationBasis.trim() ||
      (a.scenarios.length && !a.environment.databaseTarget?.trim()) ||
      (a.resources.some(r => ['database', 'data'].includes(r.type) && r.access === 'exclusive-write') &&
        !a.environment.writeAuthorized)) return stop(row, 'waiting', 'authorization');
  if (a.environment.uiUrl && (!a.browser.isolationId?.trim() || a.browser.tool !== 'playwright-cli')) {
    return stop(row, 'waiting', 'browser-session');
  }
  if ((a.scenarios.length && !a.account.role?.trim()) || observation.role !== a.account.role) return stop(row, 'waiting', 'role');
  if (observation.serviceVersion !== a.target.serviceVersion ||
      ((a.scenarios.length || a.resources.some(r => r.type === 'service')) && !a.target.serviceVersion?.trim())) {
    return stop(row, 'waiting', 'service-version');
  }
  const scope = new Set(a.dataScope.map(key));
  for (const r of a.resources) {
    const scoped = scope.delete(key(r.id));
    if (!scoped && r.type === 'data' && r.access === 'exclusive-write') {
      return stop(row, 'waiting', 'data-scope', { resource: r.id, owner: r.owner });
    }
  }
  if (scope.size) return stop(row, 'waiting', 'data-scope');
  const gaps = snapshot.structured && prepareResources(snapshot, observation, entry);
  const ready = new Set(observation.readyResources ?? []);
  for (const r of a.resources) {
    if (!ready.has(r.id)) return stop(row, 'waiting', 'resource', { resource: r.id, owner: r.owner,
      ...(gaps && { receiptIssue: gaps.get(r.id) }) });
  }
  if (observation.preconditionsVerified !== true) return stop(row, 'waiting', 'preconditions');
  // Existing holders use the timing frozen at claim, even after observations rotate.
  if (checkTiming) {
    try { entry.timing = claimTiming(snapshot, a); }
    catch (error) {
      if (!(error instanceof TimingError)) throw error;
      return stop(row, 'waiting', 'prerequisite-timing');
    }
  }
  return stop(row, 'ready', 'confirmed');
}

function schedule(plan, entries, snapshot, coordinated, checkTiming) {
  if (snapshot.structured) snapshot.scopeApproved = scopeChecker(plan, snapshot.reviews, entries);
  const rows = new Map();
  const holders = new Map();
  const sessions = new Map();
  const owners = new Map();
  function reserve(a) {
    if (a.browser.isolationId) sessions.set(key(a.browser.isolationId.trim()), a.groupId);
    for (const r of a.resources) {
      const id = key(r.id);
      const existing = holders.get(id);
      const exclusive = exclusiveResource(r);
      if (!existing || exclusive) holders.set(id, { groupId: a.groupId, exclusive });
    }
  }
  for (const g of plan.groups) {
    const entry = entries.get(g.groupId);
    const row = classify(plan, g, entry, snapshot, coordinated && checkTiming);
    rows.set(g.groupId, row);
    if (!entry) continue;
    const a = entry.assignment;
    for (const r of a.resources) {
      const id = key(r.id);
      if (!r.owner.trim()) throw Error('Missing resource owner: ' + r.id);
      const previous = owners.get(id);
      if (previous && (previous.owner !== r.owner || previous.type !== r.type ||
          (r.type === 'service' && previous.version !== a.target.serviceVersion))) throw Error('Conflicting resource identity: ' + r.id);
      if (!previous) owners.set(id, { owner: r.owner, type: r.type, version: a.target.serviceVersion });
    }
    // Lack of a live observation is not a release acknowledgement.
    if (!['waiting', 'ready'].includes(row.status) && !row.released) reserve(a);
  }
  for (const g of plan.groups) {
    const row = rows.get(g.groupId);
    if (row.status !== 'ready') continue;
    const a = entries.get(g.groupId).assignment;
    const pending = a.dependsOn.find(id => rows.get(id)?.status !== 'completed');
    if (pending !== undefined) {
      stop(row, 'waiting', 'dependency', { owner: pending });
      continue;
    }
    const session = a.browser.isolationId && sessions.get(key(a.browser.isolationId.trim()));
    if (session) {
      stop(row, 'waiting', 'browser-conflict', { owner: session });
      continue;
    }
    for (const resource of a.resources) {
      const other = holders.get(key(resource.id));
      if (other && (other.exclusive || exclusiveResource(resource))) {
        stop(row, 'waiting', 'resource-conflict', { owner: other.groupId, resource: resource.id });
        break;
      }
    }
    if (row.status === 'ready') {
      row.item = firstItem(g);
      if (!coordinated) reserve(a);
    }
  }
  return [...rows.values()];
}

function readBytes(file) {
  const info = stat(file);
  if (!info) return null;
  if (!info.isFile()) throw Error('Expected a regular file: ' + file);
  return fs.readFileSync(file);
}

function hashFile(file) {
  const bytes = readBytes(file);
  return bytes && digest(bytes);
}

/** 綁定本輪原件與觀察快照。保留原始活動及指定組核准版，供重查就緒條件後比對存證。 */
export function loadRun(dir, runId, runningGroup, initialState, requestedGroup) {
  const context = {};
  const root = fs.realpathSync.native(dir);
  const files = discover(root);
  const entries = new Map();
  const records = [];
  const snapshotFile = path.join(root, 'run-state.json');
  const snapshotBytes = initialState?.bytes ?? readBytes(snapshotFile);
  const initial = snapshotBytes && digest(snapshotBytes);
  for (const file of files) {
    const bytes = readBytes(file.file);
    if (!bytes) throw Error('Missing assignment: ' + file.file);
    const hash = digest(bytes);
    const a = parseContract(bytes, file.file, 'assignment');
    if (a.runId !== runId || file.attempt !== a.attempt || entries.has(a.groupId) ||
        !path.isAbsolute(a.outputDir) || approvedRepoKey(a.outputDir) !== approvedRepoKey(file.dir)) {
      throw Error('Assignment identity, attempt or outputDir mismatch: ' + a.groupId);
    }
    records.push(a);
    entries.set(a.groupId, { ...file, assignment: a, hash });
  }
  const planFile = path.join(root, 'approved-plan.json');
  const plan = loadApprovedPlan(stat(planFile) ? planFile : records[0]?.approvedPlan?.path ?? planFile);
  if (plan.runId !== runId) throw Error('Approved plan does not match --run-id');
  const ids = new Set(plan.groups.map(g => g.groupId));
  if (requestedGroup !== undefined && !ids.has(requestedGroup)) throw Error('Unknown group: ' + requestedGroup);
  if (initialState?.expectedHash && entries.get(requestedGroup)?.hash !== initialState.expectedHash) {
    throw Error('Stale assignment receipt');
  }
  const issues = compareApprovedPlan(plan, records);
  checkDependencies(ids, records, issues);
  const snapshot = readSnapshot(snapshotFile, plan, ids, Date.now(), context, snapshotBytes, initialState?.snapshot);
  const running = snapshot.groups?.get(runningGroup);
  const observedActivity = running?.activity;
  if (observedActivity === 'running') running.activity = 'idle';
  let reason;
  if (plan.contractVersion !== 3) reason = 'legacy-plan';
  else if (issues.length) reason = 'invalid-dispatch';
  else if (snapshot.reason === 'plan-changed' || snapshot.reason === 'review-required') reason = snapshot.reason;
  else if (liveRevisionIssues(plan.groups, records).length) reason = 'review-required';
  const groups = reason ? plan.groups.map(({ groupId }) => ({
    groupId, attempt: entries.get(groupId)?.attempt ?? null, status: 'unknown',
    reason: entries.has(groupId) ? reason : 'missing-assignment',
  })) : schedule(plan, entries, snapshot, context.coordination, !initialState || initialState.expectedHash !== undefined);
  for (const entry of entries.values()) {
    if (entry.resultHash === undefined) entry.resultHash = hashFile(entry.result);
  }
  function verify() {
    checkPlanBeforePublication(plan);
    const latest = discover(root);
    if (latest.length !== files.length || latest.some((item, i) => item.file !== files[i].file) ||
        Date.now() >= snapshot.expires) {
      throw Error('Run changed during query. Read again.');
    }
    for (const e of entries.values()) {
      if (hashFile(e.file) !== e.hash || hashFile(e.result) !== e.resultHash) {
        throw Error('Run changed during query. Read again.');
      }
    }
    if (initial !== hashFile(snapshotFile) || Date.now() >= snapshot.expires) throw Error('Run changed during query. Read again.');
  }
  for (const row of groups) {
    const entry = entries.get(row.groupId);
    if (!entry) continue;
    row.assignmentSha256 = entry.hash;
    if (entry.resultHash) row.resultSha256 = entry.resultHash;
    if (row.status !== 'ready' && row.status !== 'completed') {
      row.owner ??= entry.assignment.agent;
      row.source ??= row.reason === 'dependency' || row.reason === 'resource-conflict' || row.reason === 'browser-conflict'
        ? entries.get(row.owner)?.file : snapshotFile;
    }
  }
  const report = { runId, approvedPlanSha256: plan.reference.sha256, groups,
    ...(reason && { issue: reason }), ...(issues.length && { firstIssue: issues[0] }) };
  const requestedRevision = requestedGroup === undefined ? undefined : plan.groups.find(g => g.groupId === requestedGroup)?.revision;
  return { ...context, root, plan, report, entries, snapshot, snapshotHash: initial, verify, observedActivity, requestedRevision };
}

/** 載入當次核驗完畢的調度狀態，僅供同步查詢或立即領取。 */
export function inspectContext(dir, runId, requestedGroup) {
  const context = loadRun(dir, runId, undefined, undefined, requestedGroup);
  const { report } = context;
  const { groups } = report;
  if (context.coordination !== undefined) {
    context.registry = readRegistry(context.coordination?.registryId, runId);
    overlay(context, context.registry);
  }
  context.verify();
  if (context.registry) checkRegistryCursor(context.registry);
  const counts = {};
  for (const row of groups) counts[row.status] = (counts[row.status] ?? 0) + 1;
  report.counts = counts;
  return context;
}

export function inspectRun(dir, runId) {
  return inspectContext(dir, runId).report;
}

/** 分流單輪查詢、跨版效能比較、交接與執行權操作。 */
export function runQuery([action, ...args], emit) {
  if (action === 'benchmark') return benchmarkCommand(args, emit);
  if (action === 'pipeline') return import('./run-session.mjs').then(module => module.pipelineCommand(args));
  if (action === 'session') return import('./run-session.mjs').then(module => module.sessionCommand(args));
  if (action === '--help' || action === '-h') {
    console.log([
      'bdd run <action> --dir DIR --run-id ID',
      '  plan [--preview]                  核對選測、受測版本、依賴與派工缺口',
      '  finish [--preview | --apply TOKEN] 核對整輪並產出待審報告草稿',
      '  finish --group ID --claim-id ID   工作端完成單組並確認釋放',
      '  session                           同一輪以 JSONL 逐次登記、調度、開始、工程存證與結案',
      '  pipeline                          共用 CLI 依序調度多輪，每輪獨立驗證及分析',
      '  prepare --file FILE [-- ...]       準備環境及前置測資',
      '  execute --file FILE [-- ...]       依序準備並執行 API、UI 批次（預設僅預覽）',
      '  explain                           整輪耗時、交接、缺口與阻塞',
      'bdd run benchmark --file FILE       跨版效能、冷暖分布與缺測檢查',
      '  batch --file FILE                 同輪唯讀查詢清單',
      '  schedule --slots N [--preview]    依可用名額與資源預覽派工',
      '  schedule --slots N --apply TOKEN  依預覽批次領取，工作端仍須 start',
      '  status, next, resume --preview, timing, summary, report, profile, handoff',
      '  claim, start, first-operation, begin-write, resolve-write, interrupt, release, finish',
      'bdd run init',
    ].join('\n'));
    return 0;
  }
  if (action === 'plan') return planCommand(args, inspectContext, emit);
  if (action === 'finish' && (args.some(a => /^--(?:preview|apply)(?:=|$)/.test(a)) ||
      !args.some(a => /^--(?:group|claim-id)(?:=|$)/.test(a)))) return finishCommand(args, inspectContext, emit);
  if (action === 'handoff') return handoffCommand(args);
  if (action === 'profile') return profileCommand(args);
  if (action === 'schedule') return scheduleCommand(args, inspectContext, loadRun, emit);
  if (action === 'explain') return explainCommand(args, inspectContext, emit);
  if (action === 'batch') return batchCommand(args, inspectContext, querySnapshot, parseQueryOptions);
  if (!['status', 'next', 'resume', 'timing', 'summary', 'report'].includes(action)) return coordinate(action, args, loadRun, emit);
  const { output, code } = querySnapshot(action, args);
  console.log(action === 'report' ? output : JSON.stringify(output));
  return code;
}

/** 在存取工作樹前驗證唯讀查詢，單次和批次共用同一份參數規則。 */
export function parseQueryOptions(action, args) {
  const string = { type: 'string' };
  const options = {
    dir: string, 'run-id': string, group: string, role: string, limit: string, resource: string,
    'affected-offset': string, 'slow-limit': string, phases: { type: 'boolean' }, action: string, stats: { type: 'boolean' }, 'gap-limit': string, 'needs-limit': string, 'needs-offset': string, owner: string, 'resource-type': string, access: string, 'affected-limit': string, needs: { type: 'boolean' }, preview: { type: 'boolean' }, brief: { type: 'boolean' },
  };
  const { values, tokens } = parseArgs({ args, tokens: true, options });
  requireUniqueReceiptOptions(tokens, Object.keys(options));
  function positiveLimit(name) {
    const raw = values[name];
    if (raw === undefined) return undefined;
    const value = Number(raw);
    if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(value)) throw Error('Expected --' + name + ' <positive integer>');
    return value;
  }
  const limit = positiveLimit('limit');
  const needsLimit = positiveLimit('needs-limit');
  function offset(name) {
    const raw = values[name];
    if (raw === undefined) return 0;
    const parsed = Number(raw);
    if (!/^(0|[1-9]\d*)$/.test(raw) || !Number.isSafeInteger(parsed)) {
      throw Error('Expected --' + name + ' <nonnegative integer>');
    }
    return parsed;
  }
  const needsOffset = offset('needs-offset');
  const affectedOffset = offset('affected-offset');
  if (values['affected-offset'] !== undefined && (!values.needs || values.resource === undefined)) {
    throw Error('--affected-offset requires --needs --resource ID');
  }
  if ((values['needs-offset'] !== undefined || needsLimit !== undefined) && (!values.needs || values.resource !== undefined)) {
    throw Error('--needs-limit and --needs-offset require --needs without --resource');
  }
  const affectedLimit = positiveLimit('affected-limit');
  if (affectedLimit !== undefined && !values.needs) throw Error('--affected-limit requires --needs');
  if (values.needs && (action !== 'summary' || values.role !== 'coordinator' || !values.brief)) {
    throw Error('--needs requires run summary --role coordinator --brief');
  }
  if (values.resource !== undefined && (!values.needs || !values.resource.trim() ||
      values.resource !== values.resource.trim())) {
    throw Error('--resource requires --needs and a resource ID without surrounding whitespace');
  }
  const resourceType = values['resource-type'];
  for (const [name, valid] of [
    ['owner', values.owner?.trim() && values.owner === values.owner.trim()],
    ['resource-type', ['service', 'database', 'data', 'browser', 'account', 'file'].includes(resourceType)],
    ['access', ['shared-read', 'exclusive-write'].includes(values.access)],
  ]) {
    if (values[name] !== undefined && (!values.needs || !valid)) throw Error('Invalid --' + name + ' or missing --needs');
  }
  const slowLimit = positiveLimit('slow-limit');
  if (slowLimit !== undefined && (action !== 'timing' || !values.brief)) {
    throw Error('--slow-limit requires run timing --brief');
  }
  if (values.phases && action !== 'timing') throw Error('--phases requires run timing');
  if (values.stats && action !== 'timing') throw Error('--stats requires run timing');
  const gapLimit = positiveLimit('gap-limit');
  if (gapLimit !== undefined && !(action === 'summary' && values.role === 'coordinator' && values.brief)) {
    throw Error('--gap-limit requires run summary --role coordinator --brief');
  }
  const focus = values.action;
  if (focus !== undefined && (action !== 'resume' || !values.preview || !values.brief ||
      !['verify-write', 'confirm-stop', 'check-result-and-release', 'contact-owner', 'verify-owner-and-version',
        'verify-participants', 'review-before-retry', 'review-plan', 'check-and-claim', 'manual-review',
        'restore-prerequisite', 'review-failure', 'check-evidence', 'verify-observation'].includes(focus))) {
    throw Error('Expected run resume --preview --brief --action <pending action>');
  }
  const limitAllowed = (action === 'resume' && values.preview) ||
    (action === 'summary' && values.role === 'coordinator' && values.group === undefined);
  if (limit !== undefined && (!limitAllowed || !values.brief)) {
    throw Error('Expected run resume --preview or run summary --role coordinator with --brief --limit <positive integer>');
  }
  if (action === 'resume' && !values.preview) throw Error('run resume requires --preview');
  if (action !== 'resume' && values.preview) throw Error('--preview requires run resume');
  if (action !== 'summary' && values.role !== undefined) throw Error('--role requires run summary');
  if (action === 'report' && values.brief) throw Error('run report does not accept --brief');
  if (action === 'report' && values.group !== undefined) throw Error('run report does not accept --group');
  if (values.group !== undefined && !values.group.trim()) throw Error('Expected --group ID');
  if (!values.dir?.trim()) throw Error('Expected run ' + action + ' --dir DIR --run-id ID');
  if (!values['run-id']?.trim()) throw Error('Expected --run-id ID');
  if (action === 'summary' && !(values.role === 'coordinator' && values.group === undefined ||
      values.role === 'worker' && values.group !== undefined)) {
    throw Error('Expected coordinator without --group or worker with one known --group');
  }
  return { values, limit, needsLimit, needsOffset, affectedLimit, affectedOffset, resourceType, slowLimit, gapLimit, focus };
}

/** 批次共用核對過的快照，回傳原始資料讓呼叫端決定輸出格式。 */
function querySnapshot(action, args, snapshot) {
  const { values, limit, needsLimit, needsOffset, affectedLimit, affectedOffset, resourceType, slowLimit, gapLimit, focus } =
    parseQueryOptions(action, args);
  const context = snapshot ?? inspectContext(values.dir, values['run-id'], values.group);
  const { groups, ...header } = context.report;
  const code = header.issue ? 1 : 0;
  if (snapshot && values.group && !groups.some(g => g.groupId === values.group)) {
    throw Error('Unknown group: ' + values.group);
  }
  if (action === 'summary') {
    return { code, output: summarize(context, recovery, {
      role: values.role, group: values.group, brief: values.brief, limit,
      gapLimit, needs: values.needs, needsLimit, needsOffset, resource: values.resource, affectedLimit, affectedOffset, owner: values.owner, resourceType, access: values.access,
    }) };
  }
  if (action === 'timing' || action === 'report') {
    const timing = timings(context, action === 'report' || values.brief, values.group, values.stats, values.phases, slowLimit);
    return { code, output: action === 'report' ? reportLine(timing) : timing };
  }
  const selected = values.group ? groups.filter(g => g.groupId === values.group) : groups;
  if (!selected.length) throw Error('Unknown group: ' + values.group);
  if (action === 'resume' && values.brief) {
    const actions = {};
    const window = limit === undefined ? [] : priorityWindow(limit);
    let total = 0;
    for (const row of selected) {
      const next = recoveryAction(row, header.coordinationEnabled);
      actions[next] = (actions[next] ?? 0) + 1;
      if (next === 'retain' || (focus && next !== focus)) continue;
      total++;
      window.push(row);
    }
    const preview = (limit === undefined ? window : window.rows()).map(row => ({
      groupId: row.groupId, attempt: row.attempt, action: recoveryAction(row, header.coordinationEnabled), reason: row.reason,
    }));
    return { code, output: { ...header, actions, preview, ...(focus && { action: focus, matched: total }), ...(limit !== undefined && { omitted: total - preview.length }) } };
  }
  if (action === 'resume') {
    return { code, output: { ...header, preview: selected.map(row => recovery(row, header.coordinationEnabled)) } };
  }
  const { firstReady: first, firstGap, running } = action === 'next' || values.brief ? dispatchOverview(selected) : {};
  const waiting = firstGap ?? running;
  if (action === 'next' && values.brief) {
    const row = first ?? waiting;
    const actionHint = row ? recovery(row, header.coordinationEnabled).action : 'retain';
    const next = first ? readyReceipt(first) : null;
    const group = !first && waiting ? {
      groupId: waiting.groupId, attempt: waiting.attempt, owner: waiting.owner, resource: waiting.resource,
    } : undefined;
    const { runId, approvedPlanSha256, issue } = header;
    return { code, output: { runId, approvedPlanSha256, issue, next, group, action: actionHint,
      reason: first ? undefined : waiting?.reason ?? 'completed' } };
  }
  const output = action === 'next' ? { next: first ?? null, ...(!first && { reason: waiting?.reason ?? 'completed', group: waiting }) }
    : values.brief ? { firstReady: first?.groupId ?? null,
      firstGap: firstGap ? { groupId: firstGap.groupId, reason: firstGap.reason } : null }
    : { groups: selected };
  return { code, output: { ...header, ...output } };
}
