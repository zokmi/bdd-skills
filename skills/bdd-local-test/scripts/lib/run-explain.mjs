import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { requireUniqueReceiptOptions } from './receipt-options.mjs';
import { parseContractJson } from './parallel-contracts.mjs';
import { checkKeys, duration, readProfile } from './run-profile.mjs';
import { readHandoffs, validCode } from './run-handoff.mjs';
import { timestamp, timings } from './run-insights.mjs';

/** 檢查原件本身，避免把連結或無權讀取視為缺件。 */
const stat = (dir, name) => fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false });

/** 有派工原件就必須走既有驗證，不可在查詢失敗時降級成單一 profile。 */
function hasDispatch(dir) {
  return ['approved-plan.json', 'groups', 'run-state.json'].some(name => stat(dir, name));
}

/** 只讀明確記錄的末案結束與人工等待，拒絕範圍外的時刻。 */
function readMilestones(dir, runId, profile) {
  const info = stat(dir, 'milestones.json');
  if (!info) return null;
  if (!profile || !info.isFile() || info.size > 65536) throw Error('里程碑須有整輪計時且限 64 KiB 普通檔案');
  const data = parseContractJson(fs.readFileSync(path.join(dir, 'milestones.json')), 'milestones.json');
  checkKeys(data, ['version', 'runId', 'lastCaseAt', 'humanWaits']);
  const { lastCaseAt, humanWaits } = data;
  if (data.version !== 1 || data.runId !== runId || (lastCaseAt === undefined && humanWaits === undefined) ||
      (humanWaits !== undefined && !Array.isArray(humanWaits))) throw Error('里程碑版本、輪次或欄位不符');
  const from = timestamp(profile.startedAt);
  const to = timestamp(profile.endedAt);
  /** 驗證時區和端點是否在本輪內。 */
  function point(value) {
    const ms = timestamp(value);
    if (!(from <= ms && ms <= to)) throw Error('里程碑時間不符');
    return ms;
  }
  const waits = humanWaits?.map(row => {
    checkKeys(row, ['startedAt', 'endedAt']);
    const start = point(row.startedAt);
    const end = point(row.endedAt);
    if (start > end) throw Error('人工等待時間倒置');
    return { start, end };
  }).sort((a, b) => a.start - b.start);
  return { lastCaseAt: lastCaseAt === undefined ? null : new Date(point(lastCaseAt)).toISOString(),
    humanWaitMs: waits ? duration(waits) : null };
}

/** 對已驗證的 profile 取聯集的補集，忽略不覆蓋時間的零長度操作。 */
function unmeasuredIntervals({ startedAt, endedAt, spans }) {
  const rows = spans.map(row => ({ start: timestamp(row.startedAt), end: timestamp(row.endedAt) }))
    .filter(row => row.end > row.start).sort((a, b) => a.start - b.start);
  const gaps = [];
  let cursor = timestamp(startedAt);
  /** 只保留期間內未被任何操作覆蓋的時段。 */
  function recordGap(until) {
    if (until > cursor) gaps.push({ startedAt: new Date(cursor).toISOString(), endedAt: new Date(until).toISOString() });
  }
  for (const row of rows) {
    recordGap(row.start);
    cursor = Math.max(cursor, row.end);
  }
  recordGap(timestamp(endedAt));
  return gaps;
}

/** 保留原摘要，分辨未量到重試和實際量到零毫秒。 */
function profileSummary({ data, summary }, milestones) {
  const retries = data.spans.filter(row => row.phase === 'retry');
  return { ...summary, startedAt: data.startedAt, endedAt: data.endedAt,
    retryCount: retries.length || null, humanWaitMs: milestones?.humanWaitMs ?? null,
    unmeasuredRate: summary.wallClockMs ? summary.unmeasuredMs / summary.wallClockMs : null,
    unmeasuredIntervals: unmeasuredIntervals(data) };
}

/** 派工與前置可含自由文字，診斷只保留可回查的短代碼。 */
const code = value => validCode(value) ? value : null;

/** 保留已驗證的時刻、狀態與代碼，避免夾帶登記簿的身分及操作內容。 */
function attemptSummary(row) {
  if (!row) return null;
  const { groupId, attempt, scenarioId, approvedAt, readyAt, firstAt, lastPrerequisite, waitMs, state } = row;
  return { groupId: code(groupId), attempt, scenarioId: code(scenarioId), approvedAt: approvedAt ?? null,
    readyAt: readyAt ?? null, firstAt: firstAt ?? null, lastPrerequisite: code(lastPrerequisite), waitMs, state };
}

/** 沿用登記簿的首案缺口與歷次就緒等待，不用交接事件補猜。 */
function timingSummary(context) {
  const { approvedAt, firstMs, firstGap, first, longest, measured, missing, pending, attempts } = timings(context);
  return { approvedAt, firstMs, firstGap: firstGap ?? null, measured, missing, pending,
    first: attemptSummary(first), longest: attemptSummary(longest), attempts: attempts.map(attemptSummary) };
}

/** 現況與歷史用時分列，僅對核准派工的明列依賴指出阻塞組。 */
function currentBlockers({ report, entries }) {
  return report.groups.filter(row => !['completed', 'running', 'ready'].includes(row.status))
    .map(({ groupId, attempt, status, reason, owner }) => {
      const dependency = reason === 'dependency' && entries.get(groupId)?.assignment.dependsOn?.includes(owner);
      return { groupId: code(groupId), attempt, status, reason, ...(dependency && { dependsOn: code(owner) }) };
    });
}

/** 以可確認的端點計算時間差，時鐘衝突時保留原件供核對。 */
function elapsed(profile, timing, milestones, issue, reasons) {
  const start = timestamp(profile?.startedAt);
  const end = timestamp(profile?.endedAt);
  const approved = timestamp(timing?.approvedAt);
  const first = timestamp(timing?.first?.firstAt);
  const last = timestamp(milestones?.lastCaseAt);
  const outside = approved < start || approved > end || first < start || first > end;
  const reversed = last < approved || timing?.attempts.some(row => last < timestamp(row.firstAt));
  if (outside || reversed) reasons.add('clock-conflict');
  const firstKnown = !timing?.firstGap || timing.firstGap === 'approval-missing';
  const usable = !issue && !outside;
  return {
    selectionToApprovalMs: usable && approved >= start ? approved - start : null,
    approvalToFirstMs: usable ? timing?.firstMs ?? null : null,
    firstToLastMs: usable && firstKnown && !reversed && last >= first ? last - first : null,
    lastToDeliveryMs: usable && !reversed && end >= last ? end - last : null,
  };
}

/** 讀取同輪原件，回傳可由批次查詢共用的診斷資料。 */
export function explainRun(dir, runId, context) {
  if (!validCode(runId) || !fs.lstatSync(dir).isDirectory()) throw Error('需要本輪目錄與代碼');
  const root = fs.realpathSync.native(dir);
  if (context ? context.report.runId !== runId || context.root !== root : hasDispatch(root)) {
    throw Error('派工目錄或輪次不符');
  }
  const raw = stat(root, 'profile.json') ? readProfile(root, runId) : null;
  const milestones = readMilestones(root, runId, raw?.data);
  const profile = raw && profileSummary(raw, milestones);
  const handoffDirs = new Map();
  const groups = readHandoffs(root, runId, (meta, name) => {
    if (meta.runId !== runId) throw Error('交接輪次不符');
    handoffDirs.set(meta.groupId + '/' + meta.attempt, name);
  });
  for (const group of groups) group.source = handoffDirs.get(group.groupId + '/' + group.attempt);
  if (!profile && !context && !groups.length) throw Error('查無本輪原件');
  const timing = context ? timingSummary(context) : null;
  const handoff = groups.length ? { groups } : null;
  const blockers = context ? currentBlockers(context) : [];
  const issue = context?.report.issue ?? null;
  const sources = { profile: profile && 'profile.json', timing: timing && 'run timing',
    handoff: handoff && groups.map(group => group.source), milestones: milestones && 'milestones.json' };
  const missingSources = Object.keys(sources).filter(key => !sources[key]);
  const reasons = new Set();
  if (issue) reasons.add(issue);
  if (timing?.firstGap) reasons.add(timing.firstGap);
  if (timing?.pending) reasons.add('pending-attempts');
  if (timing?.missing) reasons.add('unmeasured-attempts');
  if (groups.some(row => row.gaps.length)) reasons.add('handoff-gaps');
  if (missingSources.length) reasons.add('missing-sources');
  for (const row of blockers) reasons.add(row.reason);
  const intervals = elapsed(profile, timing, milestones, issue, reasons);
  const missingIntervals = Object.keys(intervals).filter(key => intervals[key] === null);
  if (missingIntervals.length) reasons.add('missing-intervals');
  return { schemaVersion: 1, runId, approvedPlanSha256: context?.report.approvedPlanSha256 ?? null,
    status: issue ? 'review-required' : reasons.size ? 'partial' : 'measured',
    issue, next: issue ? 'review-plan' : reasons.size ? 'check-sources' : 'review-timing',
    reasons: [...reasons], sources, missingSources, intervals, missingIntervals,
    lastCaseAt: milestones?.lastCaseAt ?? null, profile, timing, handoff, blockers };
}

/** 核對命令列參數，僅在存在派工資料時讀取已核准的候選。 */
export function explainCommand(args, inspectContext, emit = row => console.log(JSON.stringify(row))) {
  const options = { dir: { type: 'string' }, 'run-id': { type: 'string' } };
  const { values, tokens } = parseArgs({ args, options, tokens: true });
  requireUniqueReceiptOptions(tokens, Object.keys(options));
  const { dir, 'run-id': runId } = values;
  if (!dir?.trim() || !validCode(runId)) throw Error('Expected run explain --dir DIR --run-id ID');
  if (!fs.lstatSync(dir).isDirectory()) throw Error('需要本輪目錄');
  let context;
  if (hasDispatch(dir)) {
    try { context = inspectContext(dir, runId); }
    catch { throw Error('無法核對本輪派工，請以 run status 檢查原件'); }
  }
  const result = explainRun(dir, runId, context);
  emit(result);
  return result.issue ? 1 : 0;
}
