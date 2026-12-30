import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { requireUniqueReceiptOptions } from './receipt-options.mjs';
import { parseEvidence } from './assessment-input.mjs';
import { timestamp } from './run-insights.mjs';
import { checkKeys } from './run-profile.mjs';
import { validCode } from './run-handoff.mjs';

const variants = ['baseline', 'candidate'];
const metrics = ['totalMs', 'firstMs', 'humanWaitMs', 'cliCalls', 'agentDispatches'];
const outcomes = ['passed', 'failed', 'blocked', 'not-run'];
const minimum = 20;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const isHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;

/** 檔案錯誤只回傳狀態碼，避免將使用者路徑送入紀錄。 */
function localSource(read) {
  try { return read(); }
  catch (error) { throw Error('無法讀取量測來源 ' + (error.code ?? 'IO')); }
}

/** 限定於一般檔案，拒絕連結、裝置和超大型清單。 */
function readBytes(file) {
  const stat = localSource(() => fs.lstatSync(file));
  if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw Error('量測來源必須是 8 MiB 內的一般檔案');
  return localSource(() => fs.readFileSync(file));
}

/** 同版號的開發工作樹仍須能以實際程式指紋分辨。 */
function variantOf(input, sha) {
  const variant = variants.find(key => input[key].skillsSha256 === sha);
  if (!variant) throw Error('樣本不屬於指定的兩份程式');
  return variant;
}

/** 所有格與工程取樣共用識別碼，禁止同一輪或同一份證據重複計數。 */
function register(seen, runId, proof) {
  if (!validCode(runId) || seen.has(runId.toLowerCase()) || !isHash(proof) || seen.has(proof)) {
    throw Error('輪次或證據識別無效或重複');
  }
  seen.add(runId.toLowerCase());
  seen.add(proof);
}

/** 檢查正式量測的單位、來源和可比較條件，缺測明列 null。 */
function readSample(input, row, seen) {
  checkKeys(row, ['runId', 'workload', 'mode', 'skillsSha256', 'startedAt', 'conditionsSha256',
    'coverageSha256', 'evidenceSha256', 'status', ...metrics]);
  register(seen, row.runId, row.evidenceSha256);
  if (!['api', 'ui', 'shared'].includes(row.workload) || !['cold', 'warm'].includes(row.mode) ||
      !outcomes.includes(row.status) || !Number.isFinite(timestamp(row.startedAt)) ||
      !isHash(row.conditionsSha256) || !isHash(row.coverageSha256)) throw Error('測試條件或樣本狀態無效');
  for (const field of metrics) {
    const value = row[field];
    if (value === null) continue;
    if (!Number.isSafeInteger(value) || value < 0 || value > Number.MAX_SAFE_INTEGER / 105 || (field === 'totalMs' && !value) ||
        (['humanWaitMs', 'firstMs'].includes(field) && row.totalMs !== null && value > row.totalMs)) {
      throw Error('無效的量測值 ' + field);
    }
  }
  return { ...row, variant: variantOf(input, row.skillsSha256) };
}

/** 使用最近秩百分位數，樣本不足仍可觀察分布，不能據此通過門檻。 */
function distribution(rows, field) {
  const values = rows.map(row => row[field]).filter(value => value !== null).sort((a, b) => a - b);
  const percentile = p => values[Math.ceil(values.length * p / 100) - 1] ?? null;
  return { count: values.length, missing: rows.length - values.length, p50: percentile(50), p95: percentile(95) };
}

/** 失敗與阻塞仍計入原始分布，另列各狀態與不足輪數。 */
function summarize(rows) {
  const counts = Object.fromEntries(outcomes.map(key => [key, rows.filter(row => row.status === key).length]));
  const timing = Object.fromEntries(metrics.map(key => [key, distribution(rows, key)]));
  return { count: rows.length, shortfall: Math.max(0, minimum - rows.length), counts, ...timing };
}

/** 僅顯示用的差異百分比，門檻判斷直接比較原值。 */
function change(before, after) {
  return before > 0 && after !== null ? Number(((after - before) / before * 100).toFixed(2)) : null;
}

/** 每格單獨核對同機、業務候選、測資、名額與覆蓋指紋，再判斷交替量測是否成立。 */
function compareCell(samples, workload, mode) {
  const rows = samples.filter(row => row.workload === workload && row.mode === mode)
    .sort((a, b) => timestamp(a.startedAt) - timestamp(b.startedAt));
  const [baseline, candidate] = variants.map(key => summarize(rows.filter(row => row.variant === key)));
  const reasons = [];
  if (baseline.shortfall || candidate.shortfall) reasons.push('insufficient-runs');
  if (baseline.count !== candidate.count) reasons.push('unpaired');
  if (rows.some(row => row.status !== 'passed')) reasons.push('non-passing');
  if (rows.some(row => metrics.some(field => row[field] === null))) reasons.push('missing-measurements');
  if (rows.some(row => row.conditionsSha256 !== rows[0].conditionsSha256 ||
      row.coverageSha256 !== rows[0].coverageSha256)) reasons.push('different-conditions');
  if (rows.some((row, i) => i && (row.variant === rows[i - 1].variant ||
      timestamp(row.startedAt) - timestamp(rows[i - 1].startedAt) < rows[i - 1].totalMs))) reasons.push('not-alternating');
  if (rows.length && mode === 'warm' && baseline.firstMs.p50 === 0) reasons.push('zero-first-baseline');
  const comparable = !reasons.length;
  const deltaPercent = {};
  for (const field of metrics) {
    for (const percentile of ['p50', 'p95']) {
      const name = field.replace(/Ms$/, '') + percentile.toUpperCase();
      deltaPercent[name] = comparable ? change(baseline[field][percentile], candidate[field][percentile]) : null;
    }
  }
  const checks = {};
  if (comparable) {
    checks.totalP50 = candidate.totalMs.p50 * 100 <= baseline.totalMs.p50 * 80;
    if (mode === 'warm') checks.firstP50 = candidate.firstMs.p50 * 100 <= baseline.firstMs.p50 * 70;
    else checks.totalP95 = candidate.totalMs.p95 * 100 <= baseline.totalMs.p95 * 105;
  }
  const status = !comparable ? 'incomplete' : Object.values(checks).every(Boolean) ? 'met' : 'missed';
  return { workload, mode, status, reasons, baseline, candidate, deltaPercent, checks };
}

/** 工程樣本只接受清單下的實體子目錄，禁止由清單任意指定來源檔。 */
function pilotFolder(root, folder) {
  if (typeof folder !== 'string' || !/^[a-zA-Z0-9_-]{1,96}(?:\/[a-zA-Z0-9_-]{1,96})?$/.test(folder)) {
    throw Error('工程樣本目錄無效');
  }
  for (const part of folder.split('/')) {
    root = path.join(root, part);
    if (!localSource(() => fs.lstatSync(root)).isDirectory()) throw Error('工程樣本目錄不可為連結');
  }
  return root;
}

/** 草稿總耗時須涵蓋最後一次成功存檔，單組時間則與原始起訖一致。 */
function verifyWall(wall) {
  const last = Array.isArray(wall.samples) && wall.samples.at(-1);
  const start = timestamp(wall.started);
  const end = timestamp(wall.end);
  if (last?.label !== 'close-save' || last.exit !== 0 || end - start !== wall.elapsedMs ||
      !(end <= timestamp(last.startedAt) && timestamp(last.startedAt) <= timestamp(last.endedAt) &&
        timestamp(last.endedAt) - start <= wall.finishMs)) throw Error('工程樣本的結案時間不符');
}

/** 只讀取本輪工程結果與計時，不回傳草稿、帳號、目錄或業務內容。 */
function readPilot(input, row, root, seen) {
  checkKeys(row, ['runId', 'folder']);
  const { runId } = row;
  const dir = pilotFolder(root, row.folder);
  const read = name => readBytes(path.join(dir, name));
  const planBytes = read('approved-plan.json');
  const parse = (file, bytes = read(file)) => {
    const item = parseEvidence(bytes);
    if (item?.runId !== runId) throw Error('工程樣本輪次不符');
    return item;
  };
  const plan = parse('approved-plan.json', planBytes);
  const meta = parse('meta.json');
  const wall = parse('wall.json');
  const result = parse('execute.json');
  const explain = parse('explain.json');
  const saved = parse('close-save.json');
  const planSha = digest(planBytes);
  const proof = digest(read('RUN-REPORT.md'));
  register(seen, runId, proof);
  const { counts } = saved;
  const kinds = ['env', 'api', 'ui'];
  if (saved.status !== 'draft-saved' || saved.eligibleForReview !== true || saved.reportSha256 !== proof ||
      saved.approvedPlanSha256 !== planSha || explain.approvedPlanSha256 !== planSha ||
      counts?.passed !== 1 || counts.failed !== 0 || counts.blocked !== 0 || counts['not-run'] !== 0 ||
      result.status !== 'passed' || !Array.isArray(result.results) || result.results.length !== kinds.length ||
      kinds.some((kind, i) => result.results[i]?.kind !== kind || result.results[i].status !== 'passed')) {
    throw Error('工程樣本結案證據不符');
  }
  const [, api, ui] = result.results;
  const session = ui.items?.[0]?.evidence?.session;
  if (api.results?.length !== 2 || !api.results.every((item, index) => item.index === index &&
      item.status === 'passed' && item.httpStatus === 201 && item.verifyStatus === 200) ||
      typeof session !== 'string' || !session || ui.items?.length !== 2 || !ui.items.every((item, index) =>
        item.status === 'passed' && item.id === 'task' + (index + 1) && item.evidence?.session === session)) {
    throw Error('工程樣本逐筆證據不符');
  }
  verifyWall(wall);
  const revision = plan.groups?.[0]?.revision;
  const reused = ui.timings?.browserReused;
  const firstMs = explain.intervals?.approvalToFirstMs ?? null;
  const profile = explain.profile;
  if (plan.contractVersion !== 3 || plan.groups.length !== 1 || plan.groups[0].groupId !== 'daily' ||
      plan.groups[0].scenarios?.length !== 0 || plan.groups[0].engineeringChecks?.length !== 1 ||
      plan.groups[0].engineeringChecks[0].id !== 'daily-batch' ||
      revision?.dirtySha256 !== null || revision.head !== meta.head ||
      typeof meta.head !== 'string' || !/^[a-f0-9]{40}$/.test(meta.head) || wall.head !== meta.head ||
      !isHash(meta.build) || !isHash(meta.pilot) || (firstMs !== null && (!Number.isSafeInteger(firstMs) || firstMs < 0)) ||
      typeof reused !== 'boolean' || meta.pages !== 2 || meta.pages !== wall.usage?.documents ||
      wall.usage.logins !== 1 || profile?.runId !== runId || !positive(profile.wallClockMs) ||
      !positive(wall.finishMs) || !positive(wall.elapsedMs) || wall.finishMs < wall.elapsedMs ||
      wall.elapsedMs < profile.wallClockMs || !Number.isFinite(timestamp(wall.started))) throw Error('工程樣本版本或計時不符');
  return { variant: variantOf(input, meta.skills), runId, mode: reused ? 'reused-browser' : 'fresh-browser',
    head: meta.head, build: meta.build, pilot: meta.pilot, pages: meta.pages, logins: wall.usage.logins,
    startedAt: wall.started, throughGroupMs: wall.elapsedMs, throughDraftMs: wall.finishMs,
    firstMs, reportSha256: proof };
}

/** 已建置站台與接續預熱只做工程觀察，不折算成正式冷暖輪次。 */
function comparePilots(input, root, seen) {
  const groups = new Map();
  for (const row of input.pilots ?? []) {
    const sample = readPilot(input, row, root, seen);
    const { mode, variant } = sample;
    if (!groups.has(mode)) groups.set(mode, { mode, baseline: null, candidate: null, deltaPercent: null });
    const group = groups.get(mode);
    if (group[variant]) throw Error('工程觀察每種瀏覽器狀態限一對');
    group[variant] = sample;
    const { baseline, candidate } = group;
    if (!baseline || !candidate) continue;
    if (['head', 'build', 'pilot', 'pages', 'logins'].some(key => baseline[key] !== candidate[key])) {
      throw Error('兩版工程取樣條件不同');
    }
    group.deltaPercent = change(baseline.throughDraftMs, candidate.throughDraftMs);
  }
  return [...groups.values()];
}

/** 唯讀比較兩份指定版本，輸入不符回傳用法錯誤，缺測與未達標皆非零退出。 */
export function benchmarkCommand(args, emit = row => console.log(JSON.stringify(row))) {
  const { values, tokens } = parseArgs({ args, options: { file: { type: 'string' } }, tokens: true });
  requireUniqueReceiptOptions(tokens, ['file']);
  if (!values.file?.trim()) throw Error('Expected bdd run benchmark --file FILE');
  const file = path.resolve(values.file);
  const bytes = readBytes(file);
  const input = parseEvidence(bytes);
  checkKeys(input, ['version', ...variants, 'samples', 'pilots']);
  if (input.version !== 1 || !Array.isArray(input.samples) || input.samples.length > 10000 ||
      (input.pilots !== undefined && (!Array.isArray(input.pilots) || input.pilots.length > 4))) {
    throw Error('無效的效能比較清單');
  }
  for (const key of variants) {
    const build = input[key];
    checkKeys(build, ['version', 'skillsSha256']);
    if (typeof build.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(build.version) ||
        !isHash(build.skillsSha256)) throw Error('需要版本與程式指紋');
  }
  if (input.baseline.skillsSha256 === input.candidate.skillsSha256) throw Error('程式指紋相同');
  const seen = new Set();
  const samples = input.samples.map(row => readSample(input, row, seen));
  const pilots = comparePilots(input, path.dirname(file), seen);
  const cells = ['api', 'ui', 'shared'].flatMap(workload =>
    ['cold', 'warm'].map(mode => compareCell(samples, workload, mode)));
  const status = cells.some(cell => cell.status === 'incomplete') ? 'incomplete'
    : cells.some(cell => cell.status === 'missed') ? 'missed' : 'met';
  emit({ schemaVersion: 1, inputSha256: digest(bytes), baseline: input.baseline, candidate: input.candidate,
    minimumPerBuild: minimum, status, cells, samples, pilots });
  return status === 'met' ? 0 : 1;
}
