import fs from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { timestamp } from './run-insights.mjs';
import { requireUniqueReceiptOptions } from './receipt-options.mjs';
import { parseContractJson } from './parallel-contracts.mjs';

const phases = ['planning', 'review', 'build', 'serviceReady', 'fixture', 'agentWait',
  'browserStart', 'browserClose', 'agentReceipt', 'handoff', 'uiAction', 'apiAction', 'dbAction', 'evidence', 'report', 'retry'];
const counters = ['cliCalls', 'agentDispatches', 'logins', 'screenshots', 'fixtureRequests', 'fixtureReused'];

const active = new AsyncLocalStorage();

/** 將同程序的工作端計時限定在本輪非同步呼叫鏈。 */
export function withProfile(measure, operation) {
  return active.run(measure, operation);
}

/** 僅自動歸入意義相同的階段，其他活動保留在交接紀錄。 */
export function profileWorker(kind, operation) {
  const measure = active.getStore();
  return measure && phases.includes(kind) ? measure(kind, operation) : operation();
}

/** 限制回執欄位，避免誤將操作內容帶入摘要。 */
export function checkKeys(row, keys) {
  if (!row || typeof row !== 'object' || Array.isArray(row) ||
      Object.keys(row).some(k => !keys.includes(k))) throw Error('無效的耗時紀錄欄位');
}

/** 將已按開始時間排序的區間聯集換算成毫秒。 */
export function duration(rows) {
  let end = -Infinity;
  let total = 0;
  for (const row of rows) {
    total += Math.max(0, row.end - Math.max(end, row.start));
    end = Math.max(end, row.end);
  }
  return total;
}

/** 計算同時至少有兩筆操作的實際時間，三筆以上重疊也只計一次。 */
function overlap(rows) {
  let end = -Infinity;
  const intersections = [];
  for (const row of rows) {
    if (row.start < end) intersections.push({ start: row.start, end: Math.min(row.end, end) });
    end = Math.max(end, row.end);
  }
  return duration(intersections);
}

/** 驗證本輪原件並產生去重後的整輪與各階段摘要。 */
export function analyzeProfile(data, runId) {
  checkKeys(data, ['version', 'runId', 'startedAt', 'endedAt', 'counts', 'spans']);
  const from = timestamp(data.startedAt);
  const to = timestamp(data.endedAt);
  if (data.version !== 1 || typeof runId !== 'string' || !runId.trim() || data.runId !== runId ||
      !(from <= to) || !Array.isArray(data.spans)) throw Error('耗時紀錄版本、輪次或時間範圍不符');
  const raw = data.counts === undefined ? {} : data.counts;
  checkKeys(raw, counters);
  const counts = {};
  for (const key of counters) {
    if (Object.hasOwn(raw, key) && (!Number.isSafeInteger(raw[key]) || raw[key] < 0)) throw Error('計數必須為非負整數');
    counts[key] = raw[key] ?? null;
  }
  const { fixtureRequests, fixtureReused } = counts;
  if (fixtureReused !== null && (fixtureRequests === null || fixtureReused > fixtureRequests)) {
    throw Error('測資重用數需有對應需求總數且不可超過總數');
  }
  const ids = new Set();
  const rows = data.spans.map(row => {
    checkKeys(row, ['id', 'phase', 'startedAt', 'endedAt']);
    const { id, phase } = row;
    const start = timestamp(row.startedAt);
    const end = timestamp(row.endedAt);
    if (typeof id !== 'string' || !/^[A-Za-z0-9_.-]{1,96}$/.test(id) || ids.has(id) ||
        !phases.includes(phase) || !(from <= start && start <= end && end <= to)) {
      throw Error('耗時區段代碼重複、格式錯誤或時間越界');
    }
    ids.add(id);
    return { id, phase, start, end, ms: end - start };
  }).sort((a, b) => a.start - b.start);
  const wallClockMs = to - from;
  const coveredMs = duration(rows);
  const metrics = {};
  for (const phase of phases) {
    const samples = rows.filter(row => row.phase === phase);
    metrics[phase + 'Ms'] = samples.length ? duration(samples) : null;
  }
  return {
    runId, wallClockMs, coveredMs, overlapMs: overlap(rows), unmeasuredMs: wallClockMs - coveredMs,
    ...metrics, counts, fixtureReuseRate: fixtureRequests && fixtureReused !== null ? fixtureReused / fixtureRequests : null,
    spanCount: rows.length,
    longest: rows.sort((a, b) => b.ms - a.ms).slice(0, 10).map(({ id, phase, ms }) => ({ id, phase, ms })),
  };
}

/** 供本輪腳本並行包裝操作。失敗仍記錄時間，原例外由呼叫端處理。 */
export function createProfile(runId) {
  const startedAt = new Date().toISOString();
  const spans = [];
  let pending = 0;
  return {
    /** 只記代碼與起訖，保留操作原回傳值。 */
    async measure(id, phase, operation) {
      const start = new Date().toISOString();
      pending++;
      try { return await operation(); }
      finally {
        spans.push({ id, phase, startedAt: start, endedAt: new Date().toISOString() });
        pending--;
      }
    },
    /** 核對完整性後以排他方式保存，避免覆蓋其他輪次。 */
    save(dir, counts = {}) {
      if (pending) throw Error('仍有操作尚未結束');
      const data = { version: 1, runId, startedAt, endedAt: new Date().toISOString(), counts, spans };
      const result = analyzeProfile(data, runId);
      fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify(data), { flag: 'wx', mode: 0o600 });
      return result;
    },
  };
}

/** 一次讀取本輪普通檔案，供查詢共用已驗證的原件與摘要。 */
export function readProfile(dir, runId) {
  const file = path.resolve(dir, 'profile.json');
  if (!fs.lstatSync(dir).isDirectory() || !fs.lstatSync(file).isFile()) throw Error('需要本機耗時紀錄檔');
  const data = parseContractJson(fs.readFileSync(file), file);
  return { data, summary: analyzeProfile(data, runId) };
}

/** 從指定本機目錄讀取完整耗時紀錄，不更動派工狀態。 */
export function profileCommand(args) {
  const options = { dir: { type: 'string' }, 'run-id': { type: 'string' } };
  const { tokens, values } = parseArgs({ args, options, tokens: true });
  requireUniqueReceiptOptions(tokens, Object.keys(options));
  if (!values.dir?.trim() || !values['run-id']?.trim()) throw Error('Expected run profile --dir DIR --run-id ID');
  console.log(JSON.stringify(readProfile(values.dir, values['run-id']).summary));
  return 0;
}
