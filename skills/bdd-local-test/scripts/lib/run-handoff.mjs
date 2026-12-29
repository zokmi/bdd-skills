import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { timestamp } from './run-insights.mjs';
import { duration, profileWorker } from './run-profile.mjs';
import { requireUniqueReceiptOptions } from './receipt-options.mjs';
import { acceptBrief, batchTickets, confirmTicket, engineeringIds, markSent, orderedResults } from './handoff-batch.mjs';

const phases = ['planning', 'browserStart', 'route', 'login', 'restore', 'evidence', 'report', 'engineering', 'uiAction', 'apiAction', 'dbAction'];
const operations = new Set(['engineering', 'uiAction', 'apiAction', 'dbAction']);
/** 限用不含路徑與業務內容的短代碼。 */
export const validCode = value => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,96}$/.test(value);

/** 固定輪次、組別與嘗試次數的目錄，不直接拼接外部代碼。 */
function folder({ runId, groupId, attempt }) {
  if (!validCode(runId) || !validCode(groupId) || !Number.isSafeInteger(attempt) || attempt < 1) throw Error('無效的交接身分');
  return 'handoff-' + createHash('sha256').update(JSON.stringify([runId, groupId, attempt])).digest('hex');
}

/** 只讀本機普通檔案，禁止透過連結借用其他輪次。 */
function read(dir, name) {
  const file = path.join(dir, name);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 4096) throw Error('無效的交接檔案');
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { throw Error('交接紀錄無法解析'); }
}

/** 驗證本組專屬目錄的派工原件。 */
function identity(dir) {
  if (!path.isAbsolute(dir) || !fs.lstatSync(dir).isDirectory()) throw Error('交接目錄須為本機絕對路徑');
  const meta = read(dir, 'dispatch.json');
  if (meta.version !== 1 || path.basename(dir) !== folder(meta) || !Number.isFinite(timestamp(meta.at))) throw Error('派工原件不符');
  return meta;
}

/** 工作端只能替實際持有的這一輪留下工具計時，批次預覽不建立任何事件。 */
export function checkWorkerRun(runId, groupId, attempt) {
  const dir = process.env.BDD_HANDOFF_DIR;
  if (!dir) return;
  const worker = identity(dir);
  if (worker.runId !== runId || (groupId !== undefined && (worker.groupId !== groupId || worker.attempt !== attempt))) {
    throw Error('工作端與本輪或組別不符');
  }
}

/** 每次操作獨立存檔，避免跨程序覆寫。計時失敗不影響業務操作。 */
function publish(event, claim, dir = process.env.BDD_HANDOFF_DIR) {
  if (!dir) return;
  try {
    const meta = identity(dir);
    if (claim && folder(claim) !== folder(meta)) throw Error('輪次不符');
    fs.writeFileSync(path.join(dir, 'event-' + randomUUID() + '.json'), JSON.stringify(event), { flag: 'wx', mode: 0o600 });
  } catch {
    console.error('交接計時未保存，請在報告列為缺項');
  }
}

/** 可信宿主直接使用與 CLI 相同的批次驗證及排他建檔，省去另起程序。 */
export function createHandoffs(dir, runId, file) {
  if (!validCode(runId) || !dir?.trim() || !fs.lstatSync(dir).isDirectory() || !file?.trim()) {
    throw Error('需要本輪私有目錄、輪次與交接原件');
  }
  return batchTickets(path.resolve(dir), runId, file, folder);
}

/** 檢查本組回執仍可送出，不跨過實際派送邊界。 */
export function checkUnsent(ticket) {
  confirmTicket(ticket, identity(ticket.workerDir));
  for (const name of ['sent.json', 'received.json']) {
    if (fs.lstatSync(path.join(ticket.workerDir, name), { throwIfNoEntry: false })) throw Error('禁止重派已送出的工作');
  }
}

/** 主代理呼叫派送介面前立即登記，避免把事前建立摘要的時間當成送出。 */
export function sendHandoff(ticket) {
  checkUnsent(ticket);
  markSent(ticket.workerDir);
}

/** 實測端收到回執後核對本組摘要，回傳不可修改的引用清單。 */
export function receiveHandoff(ticket, assignmentFile) {
  const receivedAt = new Date().toISOString();
  confirmTicket(ticket, identity(ticket.workerDir));
  return acceptBrief(ticket, receivedAt, assignmentFile);
}

/** 已核准且可共用程序的純工程項只準備一次，結果仍逐項回傳。 */
export async function runEngineeringBatch(summary, prepare, execute) {
  const ids = engineeringIds(summary);
  const dir = summary.workerDir;
  let from = new Date().toISOString();
  let failed = true;
  try {
    await prepare(summary.environmentRefs);
    failed = false;
  } finally {
    publish({ kind: 'planning', from, to: new Date().toISOString(), failed }, undefined, dir);
  }
  from = new Date().toISOString();
  failed = true;
  try {
    const rows = orderedResults(ids, await execute(ids));
    failed = rows.some(row => !row.passed);
    return rows;
  } finally {
    publish({ kind: 'engineering', from, to: new Date().toISOString(), failed }, undefined, dir);
  }
}

/** 同步已成功登記的時刻，不複製領取憑證、測資或身分內容。 */
export function recordTransition(claim) {
  if (!process.env.BDD_HANDOFF_DIR) return;
  const { readyAt, at, startedAt, firstAt } = claim;
  publish({ kind: 'registry', readyAt, claimedAt: at, startedAt, firstAt }, claim);
}

/** 包裝實際操作，失敗照常向外傳遞，不儲存參數、結果或錯誤內容。 */
export async function measureWorker(kind, operation, from = new Date().toISOString(), cli = false) {
  if (!process.env.BDD_HANDOFF_DIR) return profileWorker(kind, operation);
  if (!phases.includes(kind) && kind !== 'tool') throw Error('未知的交接階段');
  let failed = true;
  try {
    const value = await profileWorker(kind, operation);
    failed = cli && value !== 0;
    return value;
  } finally {
    publish({ kind, from, to: new Date().toISOString(), failed });
  }
}

/** 對應插件入口，保留一般查詢為工具活動，不把準備步驟當作正式操作。 */
export function workerCommand(command, args, operation, from) {
  if (command === 'run' && process.env.BDD_HANDOFF_DIR) {
    try {
      const meta = identity(process.env.BDD_HANDOFF_DIR);
      const selector = { type: 'string', multiple: true };
      const { values } = parseArgs({ args, strict: false, allowPositionals: true,
        options: { 'run-id': selector, group: selector } });
      if (values['run-id']?.some(id => id !== meta.runId) || values.group?.some(id => id !== meta.groupId)) {
        throw Error('派工身分不符');
      }
    } catch {
      console.error('無法核對本組派工，略過工具計時');
      return operation();
    }
  }
  const kind = new Map([['scenario-gaps', 'planning'], ['cli-probe', 'route'],
    ['cli-screenshot', 'evidence'], ['verification', 'report']]).get(command);
  const login = ['test-account', 'project-ui'].includes(command) && args[0] === 'login';
  return measureWorker(login ? 'login' : kind ?? 'tool', operation, from, true);
}

/** 以已知端點計算各段時間，缺漏、順序錯誤與重複登記衝突分開處理。 */
export function summarizeWorker(meta, events, sent, receipt) {
  const spans = new Map();
  const times = { dispatched: timestamp(meta.at) };
  let firstAction = Infinity;
  for (const event of events) {
    const { kind } = event;
    if (kind === 'registry') {
      for (const key of ['readyAt', 'claimedAt', 'startedAt', 'firstAt']) {
        if (event[key] === undefined) continue;
        const ms = timestamp(event[key]);
        if (!Number.isFinite(ms) || (times[key] !== undefined && times[key] !== ms)) throw Error('交接登記時刻衝突');
        times[key] = ms;
      }
      continue;
    }
    const start = timestamp(event.from);
    const end = timestamp(event.to);
    if ((!phases.includes(kind) && kind !== 'tool') || !(start <= end) || typeof event.failed !== 'boolean') throw Error('無效的操作區間');
    times.worker = Math.min(times.worker ?? Infinity, start);
    if (operations.has(kind)) firstAction = Math.min(firstAction, start);
    if (!spans.has(kind)) spans.set(kind, []);
    spans.get(kind).push({ start, end, failed: event.failed });
  }
  const steps = {};
  for (const [kind, rows] of spans) {
    rows.sort((a, b) => a.start - b.start || a.end - b.end);
    const success = rows.find(row => !row.failed);
    steps[kind] = { count: rows.length, failed: rows.filter(r => r.failed).length, ms: duration(rows),
      firstSuccessAt: success ? new Date(success.start).toISOString() : null,
      firstSuccessMs: success ? success.end - success.start : null,
      firstAt: new Date(rows[0].start).toISOString() };
  }
  const { dispatched, worker, readyAt, claimedAt, startedAt } = times;
  const first = times.firstAt ?? firstAction;
  const result = { groupId: meta.groupId, attempt: meta.attempt, steps, gaps: [],
    dispatchedAt: meta.at, workerAt: worker === undefined ? null : new Date(worker).toISOString(),
    firstAt: Number.isFinite(first) ? new Date(first).toISOString() : null,
    firstSource: times.firstAt !== undefined ? 'registry' : Number.isFinite(firstAction) ? 'operation' : null };
  /** 不以零補值，讓使用者識別缺漏的端點。 */
  function interval(key, a, b) {
    result[key] = Number.isFinite(b - a) && b >= a ? b - a : null;
    if (result[key] === null) result.gaps.push(key);
  }
  interval('dispatchToWorkerMs', dispatched, worker);
  interval('workerToFirstMs', worker, first);
  interval('dispatchToFirstMs', dispatched, first);
  if (meta.briefSha256) {
    const send = timestamp(sent?.at);
    const receive = timestamp(receipt?.receivedAt);
    const read = timestamp(receipt?.readAt);
    interval('dispatchToSendMs', dispatched, send);
    interval('sendToReceiveMs', send, receive);
    interval('readMs', receive, read);
    interval('readToFirstMs', read, first);
  }
  interval('readyToClaimMs', readyAt, claimedAt);
  interval('claimToStartMs', claimedAt, startedAt);
  interval('startToFirstMs', startedAt, first);
  if (result.workerToFirstMs !== null) {
    const before = [...spans.values()].flat().filter(row => row.start < first)
      .map(row => ({ start: row.start, end: Math.min(first, row.end) })).sort((a, b) => a.start - b.start);
    result.unobservedBeforeFirstMs = result.workerToFirstMs - duration(before);
  } else result.unobservedBeforeFirstMs = null;
  return result;
}

/** 派工前建立一次專用目錄，或唯讀彙整同輪各組歷次交接。 */
export function handoffCommand(args) {
  const string = { type: 'string' };
  const options = { dir: string, 'run-id': string, group: string, attempt: string, batch: string, dispatch: { type: 'boolean' } };
  const { values, tokens } = parseArgs({ args, options, tokens: true });
  requireUniqueReceiptOptions(tokens, Object.keys(options));
  const runId = values['run-id'];
  if (!validCode(runId) || !values.dir?.trim() || !fs.lstatSync(values.dir).isDirectory()) throw Error('需要本輪目錄與代碼');
  const root = path.resolve(values.dir);
  if (values.batch !== undefined) {
    if (values.dispatch || values.group !== undefined || values.attempt !== undefined) throw Error('批次不能混用單組參數');
    console.log(JSON.stringify({ runId, tickets: createHandoffs(root, runId, values.batch) }));
    return 0;
  }
  if (values.dispatch) {
    const attempt = Number(values.attempt);
    if (String(attempt) !== values.attempt) throw Error('需指定正整數 attempt');
    const meta = { version: 1, runId, groupId: values.group, attempt, at: new Date().toISOString() };
    const workerDir = path.join(root, folder(meta));
    fs.mkdirSync(workerDir, { mode: 0o700 });
    fs.writeFileSync(path.join(workerDir, 'dispatch.json'), JSON.stringify(meta), { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ ...meta, workerDir }));
    return 0;
  }
  if (values.group !== undefined || values.attempt !== undefined) throw Error('組別與次數只用於派工');
  const groups = readHandoffs(root, runId);
  if (!groups.length) throw Error('查無本輪派工');
  console.log(JSON.stringify({ runId, groups }));
  return 0;
}

/** 唯讀彙整各組交接，可在篩選前核對派工原件並記下相對目錄。 */
export function readHandoffs(root, runId, checkDispatch) {
  const groups = [];
  for (const name of fs.readdirSync(root).sort()) {
    if (!/^handoff-[a-f0-9]{64}$/.test(name)) continue;
    const dir = path.join(root, name);
    const meta = identity(dir);
    checkDispatch?.(meta, name);
    if (meta.runId !== runId) continue;
    const files = fs.readdirSync(dir);
    const events = files.filter(file => file.startsWith('event-')).map(file => read(dir, file));
    groups.push(summarizeWorker(meta, events, files.includes('sent.json') ? read(dir, 'sent.json') : null,
      files.includes('received.json') ? read(dir, 'received.json') : null));
  }
  return groups.sort((a, b) => (b.dispatchToFirstMs ?? -1) - (a.dispatchToFirstMs ?? -1));
}
