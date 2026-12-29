import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { parseContractJson } from './parallel-contracts.mjs';
import { requireUniqueReceiptOptions } from './receipt-options.mjs';
import { checkRegistryCursor } from './run-registry.mjs';

const actions = new Set(['status', 'next', 'resume', 'timing', 'summary', 'report']);

/** 清單只允許已定義的欄位，避免把夾帶的命令或身分誤當成有效設定。 */
function hasOnlyFields(value, names) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(name => names.includes(name));
}

/** 先套用單筆查詢的選項規則，整份清單通過後才允許讀取本輪快照。 */
function readOperations(file, dir, runId, parseQueryOptions) {
  if (!fs.lstatSync(file).isFile()) throw Error('--file 必須是一般檔案');
  const manifest = parseContractJson(fs.readFileSync(file), file);
  if (!hasOnlyFields(manifest, ['version', 'runId', 'operations']) || manifest.version !== 1 ||
      !Array.isArray(manifest.operations) || !manifest.operations.length) {
    throw Error('批次清單須為 version 1 且 operations 至少包含一項查詢');
  }
  if (manifest.runId !== runId) throw Error('批次清單的 runId 與 --run-id 不符');
  const seen = new Set();
  return manifest.operations.map((operation, index) => {
    const label = '批次第 ' + (index + 1) + ' 項';
    if (!hasOnlyFields(operation, ['id', 'action', 'args'])) throw Error(label + ' 格式錯誤');
    const { id, action, args = [] } = operation;
    if (typeof id !== 'string' || !id.trim() || id.trim() !== id || seen.has(id)) {
      throw Error(label + ' 的 id 必須是唯一且前後無空白的非空字串');
    }
    seen.add(id);
    if (!actions.has(action)) throw Error(label + ' 限用唯讀查詢');
    if (!Array.isArray(args) || !args.every(arg => typeof arg === 'string')) {
      throw Error(label + ' 的 args 必須是字串陣列');
    }
    // 共用解析器會拒絕重複選項，單筆無法覆寫本輪目錄或識別碼。
    const argv = ['--dir', dir, '--run-id', runId, ...args];
    try { parseQueryOptions(action, argv); }
    catch (error) { throw Error(label + ' 的參數無效，' + error.message); }
    return { id, action, args: argv };
  });
}

/** 使用同一份快照執行單筆查詢，保留原本的輸出和結束碼。 */
function runOperation({ id, action, args }, context, querySnapshot) {
  const start = performance.now();
  let result;
  try {
    const { output, code } = querySnapshot(action, args, context);
    result = { code, output, ...(code && { error: context.report.issue ?? '查詢失敗' }) };
  } catch (error) {
    result = { code: 2, error: error.message };
  }
  return { id, action, ...result, elapsedMs: performance.now() - start };
}

/** 在同一程序內批次查詢本輪，重新核對原件和登記簿後才一次輸出結果。 */
export function batchCommand(args, inspectContext, querySnapshot, parseQueryOptions) {
  const start = performance.now();
  const string = { type: 'string' };
  const options = { dir: string, 'run-id': string, file: string };
  const { values, tokens } = parseArgs({ args, options, tokens: true });
  requireUniqueReceiptOptions(tokens, Object.keys(options));
  const { dir, 'run-id': runId, file } = values;
  if (!dir?.trim() || !runId?.trim() || !file?.trim()) {
    throw Error('請指定 bdd run batch --dir DIR --run-id ID --file FILE');
  }
  const operations = readOperations(file, dir, runId, parseQueryOptions);
  const context = inspectContext(dir, runId);
  const results = operations.map(operation => runOperation(operation, context, querySnapshot));
  const counts = { total: results.length, succeeded: 0, failed: 0 };
  let code = 0;
  for (const result of results) {
    if (result.code === 0) counts.succeeded++;
    else counts.failed++;
    code = Math.max(code, result.code);
  }
  context.verify();
  if (context.registry) checkRegistryCursor(context.registry);
  console.log(JSON.stringify({
    schemaVersion: 1, runId, approvedPlanSha256: context.report.approvedPlanSha256,
    status: code === 0 ? 'ok' : 'failed', counts, elapsedMs: performance.now() - start, results,
  }));
  return code;
}
