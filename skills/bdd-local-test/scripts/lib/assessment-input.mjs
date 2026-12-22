import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { approvedPlan, result as validResult } from './parallel-validators.mjs';
import { parseContractJson } from './parallel-contracts.mjs';
import { artifact, groupEvidenceChecker, readObserved } from './summary-evidence.mjs';
import { parseVerificationIndex, verifiedRound } from './verification-round.mjs';

const byteLimit = 8 * 1024 * 1024;
const roundDocument = Symbol('輪次單獨核對');
const digest = /^[0-9a-f]{64}$/;

/** 只接受去敏單行摘要，常見驗證資訊拒寫，不能代替來源端遮罩。 */
export function safeText(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 4096 &&
    !/[\x00-\x1f]|bearer\s|-----BEGIN [A-Z ]*PRIVATE KEY|eyJ[\w-]+\.[\w-]+\.[\w-]+|(?:authorization|cookie|password|passwd|token|secret|api[_-]?key|密碼)["']?\s*[:=]|[\w.+-]+@[\w.-]+\.\w+/i.test(value);
}

/** 交接資料只接受輸出目錄內的直接相對路徑。 */
function relative(file) {
  if (typeof file !== 'string' || /[\\:#\x00-\x1f]/.test(file) ||
      file.split('/').some(part => !part || part === '.' || part === '..' || /[ .]$/.test(part))) {
    throw new Error('原件路徑無效');
  }
  return file;
}

/** 先查驗路徑、檔案身分與交接摘要，才解析本輪資料。 */
function read(root, name, expected, json = true) {
  const observed = artifact(root, relative(name), true, true, true);
  if (observed.stat.size > byteLimit) throw new Error('原件過大');
  const bytes = readObserved(observed, fs.readFileSync);
  if (expected !== roundDocument && (typeof expected !== 'string' || !digest.test(expected) ||
      createHash('sha256').update(bytes).digest('hex') !== expected)) throw new Error('原件摘要不符');
  if (!json) return;
  return parseEvidence(bytes);
}

/** 實測串流與交接檔共用嚴格 JSON 解析，拒絕重複鍵。 */
export function parseEvidence(bytes) {
  const data = parseContractJson(bytes, 'evidence');
  // 每個 JSON 物件鍵恰有一個字串外的冒號，拒絕解析時覆蓋的重複鍵。
  const separators = bytes.toString('utf8').replace(/"(?:[^"\\]|\\.)*"/g, '').split(':').length - 1;
  let keys = 0;
  JSON.stringify(data, (_, item) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) keys += Object.keys(item).length;
    return item;
  });
  if (keys !== separators) throw new Error('重複鍵');
  return data;
}

/** 實測端以獨立提供的摘要核對核准 v3 清單。 */
export function readPlan(root, sha256) {
  const plan = read(root, 'approved-plan.json', sha256);
  if (!approvedPlan(plan) || plan.contractVersion !== 3) throw new Error('核准清單無效');
  return plan;
}

/** 檢查交接摘要與 v3 原清單，禁止從原件指定的 repo 啟動外部工具。 */
export function loadAssessment(root, sha256) {
  try {
    if (typeof sha256 !== 'string' || !digest.test(sha256)) throw new Error();
    const handoff = read(root, 'assessment.json', sha256);
    if (handoff.contractVersion !== 1 || typeof handoff.approvedPlanSha256 !== 'string') throw new Error();
    const plan = readPlan(root, handoff.approvedPlanSha256);
    if (handoff.runId !== plan.runId ||
        !Array.isArray(handoff.groups) || plan.groups.length !== handoff.groups.length) throw new Error();
    const ids = new Map(handoff.groups.map(g => [g.groupId, g]));
    const owners = new Set(), engineering = new Set();
    for (const group of plan.groups) {
      if (!ids.delete(group.groupId)) throw new Error();
      for (const { feature, id } of group.scenarios) {
        const key = JSON.stringify([group.repo, feature, id]).toLowerCase();
        if (owners.has(key)) throw new Error();
        owners.add(key);
      }
      for (const { id } of group.engineeringChecks ?? []) {
        const key = JSON.stringify([group.groupId, id]);
        if (engineering.has(key)) throw new Error();
        engineering.add(key);
      }
    }
    if (ids.size) throw new Error();
    return { plan, handoff };
  } catch {
    throw new Error('交接或核准清單無法核對，請確認原檔、組別與獨立保存的 SHA-256');
  }
}

/** 依分組取得已指定原件，確認每一層目錄都沒有連結。 */
export function loadGroup(root, group, pin) {
  const prefix = pin.directory === '.' ? '' : relative(pin.directory) + '/';
  const dir = path.join(root, prefix);
  const resultName = relative(pin.result);
  const result = read(root, prefix + resultName, pin.resultSha256);
  if (!validResult(result) || !result.verification) throw new Error('結果契約不符');
  const index = parseVerificationIndex(String(pin.roundIndex), group.revision.head);
  const doc = read(dir, result.verification.path, roundDocument);
  const round = verifiedRound(doc.rounds, index, group.revision.head);
  if (createHash('sha256').update(JSON.stringify(round)).digest('hex') !== pin.roundSha256 ||
      !round.repo?.name || typeof round.repo.url !== 'string' || !isDeepStrictEqual(round.repo, pin.repo)) throw new Error('輪次或倉庫摘要不符');
  const report = result.artifacts.report;
  if (!/\.md$/i.test(report) || !/^evidence\/.+\.json$/i.test(pin.observations)) throw new Error('原件類別無效');
  read(dir, report, pin.reportSha256, false);
  const observations = read(dir, pin.observations, pin.observationsSha256);
  const checker = groupEvidenceChecker(dir);
  const anchors = new Map();
  for (const row of [...result.scenarios, ...(result.engineeringChecks ?? [])]) {
    const links = row.evidence.filter(value => value.startsWith(report + '#'));
    if (!links.length || !row.evidence.includes(pin.observations)) continue;
    try {
      for (const link of row.evidence) {
        const name = relative(link.split('#', 1)[0]);
        if (/\.(?:md|markdown|json)$/i.test(name) &&
            artifact(dir, name, true, true, true).stat.size > byteLimit) throw new Error('原件過大');
        checker.check(link, true);
      }
      anchors.set(row, links);
    } catch { /* 不可定位的段落只阻塞引用該段落的項目。 */ }
  }
  checker.recheck();
  read(dir, report, pin.reportSha256, false);
  return { round, observations, result, anchors };
}
