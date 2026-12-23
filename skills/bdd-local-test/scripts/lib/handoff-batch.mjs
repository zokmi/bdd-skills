import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { timestamp } from './run-insights.mjs';
import { parseContract } from './parallel-contracts.mjs';

/** 派工與交接雙方以相同原始位元組比對，避免混用不同版本摘要。 */
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
/** 限收契約欄位，不接受腳本、憑證或操作文字。 */
function exact(row, keys) {
  if (!row || typeof row !== 'object' || Object.keys(row).length !== keys.length ||
      !keys.every(key => Object.hasOwn(row, key))) throw Error('交接摘要欄位不符');
}

/** 群組只取得自己的資源引用，合併工程檢查限不依賴測資者。 */
function validate(group) {
  exact(group, ['groupId', 'attempt', 'assignmentSha256', 'environmentRefs', 'fixtureRefs', 'engineeringChecks']);
  if (typeof group.assignmentSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(group.assignmentSha256)) throw Error('需要派工原件摘要');
  for (const list of [group.environmentRefs, group.fixtureRefs, group.engineeringChecks]) {
    if (!Array.isArray(list) || list.some(id => typeof id !== 'string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,95}$/.test(id)) ||
        new Set(list.map(id => id.toLowerCase())).size !== list.length) throw Error('引用或工程項代碼不符');
  }
  if (group.fixtureRefs.length && group.engineeringChecks.length) throw Error('有測資相依時不可合併工程項');
}

/** 只讀取指定大小內的普通檔案。 */
function bytes(file, max = 4096) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > max) throw Error('交接檔案類型或大小不符');
  return fs.readFileSync(file);
}

/** 非法 JSON 不回顯輸入內容。 */
function parse(raw) {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)); }
  catch { throw Error('無效的交接 JSON'); }
}

/** 先驗整批再建立個別摘要，未成功取得整批回執不得派送。 */
export function batchTickets(root, runId, file, folder) {
  const input = parse(bytes(file, 512 * 1024));
  exact(input, ['version', 'runId', 'groups']);
  if (input.version !== 1 || input.runId !== runId || !Array.isArray(input.groups) ||
      !input.groups.length || input.groups.length > 128) throw Error('批次版本、輪次或組數不符');
  const seen = new Set();
  const prepared = input.groups.map(group => {
    validate(group);
    const { groupId, attempt } = group;
    const workerDir = path.join(root, folder({ runId, groupId, attempt }));
    if (seen.has(groupId.toLowerCase()) || fs.lstatSync(workerDir, { throwIfNoEntry: false })) throw Error('重複派工');
    seen.add(groupId.toLowerCase());
    const body = JSON.stringify(group);
    if (Buffer.byteLength(body) > 4096) throw Error('交接摘要超過 4096 位元組');
    return { workerDir, body, meta: { version: 1, runId, groupId, attempt, briefSha256: digest(body) } };
  });
  return prepared.map(({ workerDir, body, meta }) => {
    fs.mkdirSync(workerDir, { mode: 0o700 });
    const options = { flag: 'wx', mode: 0o600 };
    fs.writeFileSync(path.join(workerDir, 'brief.json'), body, options);
    fs.writeFileSync(path.join(workerDir, 'dispatch.json'), JSON.stringify({ ...meta, at: new Date().toISOString() }), options);
    return { ...meta, workerDir };
  });
}

/** 核對派工時保留的獨立回執，避免只信任磁碟上的摘要。 */
export function confirmTicket(ticket, meta) {
  for (const key of ['version', 'runId', 'groupId', 'attempt', 'briefSha256']) {
    if (meta[key] !== ticket[key]) throw Error('交接回執不符');
  }
  if (!/^[a-f0-9]{64}$/.test(meta.briefSha256)) throw Error('缺少批次摘要');
}

/** 在送出邊界留下單次標記，不允許重送同一張回執。 */
export function markSent(dir) {
  fs.writeFileSync(path.join(dir, 'sent.json'), JSON.stringify({ at: new Date().toISOString() }), { flag: 'wx', mode: 0o600 });
}

const received = new WeakSet();

/** 共用派送前與實際接收的原件核對，不標記為已接收。 */
export function inspectBrief(ticket, file) {
  const raw = bytes(path.join(ticket.workerDir, 'brief.json'));
  if (digest(raw) !== ticket.briefSha256) throw Error('交接摘要已改變');
  const group = parse(raw);
  validate(group);
  if (group.groupId !== ticket.groupId || group.attempt !== ticket.attempt) throw Error('摘要組別不符');
  const original = bytes(file, 8 * 1024 * 1024);
  if (digest(original) !== group.assignmentSha256) throw Error('派工原件已變動');
  const assignment = parseContract(original, file, 'assignment');
  if (assignment.runId !== ticket.runId || assignment.groupId !== group.groupId ||
      assignment.attempt !== group.attempt) throw Error('派工原件身分不符');
  if (group.engineeringChecks.length && (assignment.scenarios.length || assignment.environment.writeAuthorized ||
      assignment.environment.databaseTarget !== null || assignment.environment.uiUrl || assignment.environment.apiUrl ||
      assignment.browser.tool || assignment.dataScope.length || assignment.resources.length ||
      assignment.dependsOn.length || Object.values(assignment.permissions).some(list => list.length) ||
      JSON.stringify(assignment.engineeringChecks?.map(item => item.id)) !== JSON.stringify(group.engineeringChecks))) {
    throw Error('只允許核准順序一致且無外部相依的純工程項');
  }
  return { group, assignment };
}

/** 檢查執行端重用所依據的核准清單仍為同一份。 */
export function checkPlanFile(reference) {
  if (!path.isAbsolute(reference.path) || digest(bytes(reference.path, 8 * 1024 * 1024)) !== reference.sha256) {
    throw Error('核准清單原件已變動或路徑不符');
  }
}

/** 一次核對本組摘要，讀取完成前不將交接列為成功。 */
export function acceptBrief(ticket, receivedAt, file) {
  const { workerDir } = ticket;
  const sent = parse(bytes(path.join(workerDir, 'sent.json')));
  if (!(timestamp(sent.at) <= timestamp(receivedAt))) throw Error('送出與接收時間不符');
  const { group } = inspectBrief(ticket, file);
  const summary = Object.freeze({ ...group, runId: ticket.runId, workerDir });
  for (const list of [summary.environmentRefs, summary.fixtureRefs, summary.engineeringChecks]) Object.freeze(list);
  fs.writeFileSync(path.join(workerDir, 'received.json'), JSON.stringify({ receivedAt, readAt: new Date().toISOString() }),
    { flag: 'wx', mode: 0o600 });
  received.add(summary);
  return summary;
}

/** 每次接收僅能啟動一次，連準備失敗也必須另開嘗試。 */
export function engineeringIds(summary) {
  if (!received.delete(summary)) throw Error('工程摘要未接收或已使用');
  if (!summary.engineeringChecks.length) throw Error('需要已接收的工程批次');
  return summary.engineeringChecks;
}

/** 一項只能有一筆布林結論，缺項、額外項與重複均中止。 */
export function orderedResults(ids, rows) {
  if (!Array.isArray(rows) || rows.length !== ids.length) throw Error('工程結果數量不符');
  const byId = new Map(rows.map(row => [row.id, row]));
  return ids.map(id => {
    const row = byId.get(id);
    if (typeof row?.passed !== 'boolean') throw Error('工程項目結果不符');
    return row;
  });
}
