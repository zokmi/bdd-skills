import { checkEvidence } from './pdd-evidence.mjs';
import { localBytes, sha256 } from './pdd-input.mjs';
import { scheduleCases } from './pdd-schedule.mjs';
import { readExamples } from './scenario-gaps-cli.mjs';
import { compareCoverage, groupRepairs } from './scenario-gaps.mjs';

const scope = 'fbc1f8aca1d055fabf8449902630a2af30aad0bdc93e2a2df2bb95427c08cac3';
const programHash = '8e261615b3c860caa022e01564177faa8fe2b908794b2369b0cb1823f572a307';
// 離線來源僅限 3B 已審的最小包、兩輪原件與 CI 留存包，不能以自製清單新增來源。
const local = new Map([
  ['5bab3858f0c5b404a994de8b552fbebc6317b7e60f39f933140d7331a689b36f', 'run1/e57184dad5ecbc816e59e5ac10a494feafa9417f'],
  ['3544b3ae769039c99732bba73cf39163e86d48124b1867699771988af6ef18ad', 'run1/e57184dad5ecbc816e59e5ac10a494feafa9417f'],
  ['9fba5c71be8cf05a1d0b3de57846b6b1578f201d0a1d3a1c5ebec30c56e6878e', 'run2/affd903bc0a549fbec4959e63f7e2f355b08aea4'],
  ['6cadc80a45e094255ff19ca30441adc474b07ef2575be7b022d21153ccaef668', 'run1/2b744a7456681cf63220dca4643f0eb1a2067437'],
]);
const allowed = new Set(['source', 'scope', 'scopeSha256', 'evidence', 'run', 'commit', 'manifestSha256',
  'ciPolicy', 'ciPolicySha256', 'ciRunId', 'ciAttempt', 'ciArtifactId']);
const controls = new Map([
  ['start-only', 'SC-01-encloses'], ['closed', 'SC-02-touch'], ['other-venue', 'SC-02-other'],
]);
const actions = { covered: 'rerun', missingInput: 'addRow', missingAssertion: 'addAssertion',
  missingFlow: 'newScenario', pending: 'clarify' };
const boundary = { contractVersion: 1, mode: 'analysis', grantsProof: false, productApproved: false, executionApproved: false };

/** 工程核對不完整時不交付部分草稿，也不回顯原件內容。 */
function stop(verdict, reason) {
  return { ...boundary, verdict, reason, sources: [], findings: [], repairs: [], diagnostics: [{ action: 'engineering', reason }] };
}

/**
 * 僅用已審的固定比較式重播合成輸入，絕不求值原件中的程式或命令。
 * @param {string} variant 對照腳本中明列的錯誤實作。
 * @param {object} input a、b 是既有起迄分鐘，c、d 是新時段，same 表示是否同場地。
 * @returns {object|null} expectedConflict 為共同分鐘規則的答案，controlConflict 為對照值。無有效差異回傳 null。
 */
export function replayControl(variant, input) {
  if (!controls.has(variant) || !input || Object.keys(input).length !== 5 ||
      !['a', 'b', 'c', 'd', 'same'].every(key => Object.hasOwn(input, key))) return null;
  const { a, b, c, d, same } = input;
  if (typeof same !== 'boolean' || ![a, b, c, d].every(n => Number.isInteger(n) && n >= 0 && n < 1440) ||
      a >= b || c >= d) return null;
  const expectedConflict = same && Math.max(a, c) < Math.min(b, d);
  const correct = same && a < d && c < b;
  const controlConflict = variant === 'start-only' ? same && a <= c && c < b :
    variant === 'closed' ? same && a <= d && c <= b : a < d && c < b;
  return correct === expectedConflict && correct !== controlConflict ? { expectedConflict, controlConflict } : null;
}

/** 每輪原件均獨立通過 3B 才能加入。保留各自身分與品質結果，絕不合併授權。 */
async function inspect(args) {
  const request = { ...args };
  if (!Object.keys(request).every(k => allowed.has(k))) return stop('REJECTED', 'unsupported-field');
  if (!request.scopeSha256) return stop('BLOCKED', 'missing-input');
  if (request.scopeSha256 !== scope) return stop('REJECTED', 'unsupported-scope');
  const result = await checkEvidence(request);
  if (result.verdict !== 'MATCHED') return stop(result.verdict, result.reason);
  const { engineeringId, target, run, commit, scopeSha256, manifestSha256, ciIdentity, ci, ciPolicySha256, gates } = result;
  if (ciIdentity !== 'VERIFIED' && local.get(manifestSha256) !== run + '/' + commit) {
    return stop('REJECTED', 'unknown-source');
  }
  // 讀取本機測試程式時重新核對固定摘要，不採信前次查驗後可能已被替換的內容。
  const program = await localBytes(request.source, 'tests/Program.cs');
  if (sha256(program) !== programHash) return stop('REJECTED', 'input-digest');
  return { program, origin: { engineeringId, target, run, commit, scopeSha256, manifestSha256, ciIdentity,
    ...(ci && { ci, ciPolicySha256 }), gates } };
}

/** 保留每輪的相對路徑與來源索引，不把日誌中的錯版結果當成業務預期。 */
function references(sources, variant, caseId) {
  return sources.map(({ run }, source) => ({ source, report: run + '/controls/' + variant + '/report.log',
    runtime: run + '/logs/controls.log', baseline: run + '/logs/runtime.log',
    program: run + '/sample/tests/Program.cs' + (caseId ? '#' + caseId : '') }));
}

/** 僅在目標大綱及欄位順序唯一時產出可供人工核對的列。 */
function suggestion(finding, examples) {
  if (finding.status !== 'missingInput') return { action: actions[finding.status] };
  const [target] = finding.targets;
  const headers = new Set(examples.filter(r => r.feature === target.feature && r.line === target.line)
    .map(r => JSON.stringify(Object.keys(r.values))));
  if (headers.size !== 1 || finding.targets.length !== 1) {
    return { status: 'pending', action: 'clarify', reason: '補列目標或欄位順序不唯一' };
  }
  const columns = JSON.parse([...headers][0]);
  return { action: 'addRow', suggestedRow: '| ' + columns.map(k => finding.values[k]).join(' | ') + ' |' };
}

/**
 * 由已核對的排程對照產生 4A 規則建議。只分析一個同功能範圍，不寫入 Feature、派工或實測結果。
 * @param {object[]} requests 每筆沿用 checkEvidence 的完整輸入，批次各自核對。
 * @param {string} dir 已審閱、僅含脫敏情境的同功能目錄。
 * @returns {Promise<object>} sources 保留來源，findings 為去重建議，diagnostics 分開列規格與工程問題。
 */
export async function analyzeRegressions(requests, dir) {
  if (!Array.isArray(requests) || !requests.length || typeof dir !== 'string' || !dir.trim()) {
    return stop('BLOCKED', 'missing-input');
  }
  if (requests.length > 16) return stop('REJECTED', 'source-limit');
  const unique = new Map();
  let cases;
  try {
    for (const request of requests) {
      const checked = await inspect(request);
      if (!checked.origin) return checked;
      unique.set(JSON.stringify(checked.origin), checked.origin);
      cases ??= scheduleCases(checked.program.toString('utf8'));
    }
  } catch { return stop('BLOCKED', 'input-unavailable'); }
  const sources = [...unique.values()];
  const candidates = new Map();
  for (const [variant, caseId] of controls) {
    const row = cases.find(c => c.id === caseId);
    const diff = replayControl(variant, row?.input);
    if (!diff || diff.expectedConflict !== row.conflict) return stop('BLOCKED', 'no-reproducible-input');
    const { rule, input } = row;
    const key = sha256(JSON.stringify([scope, rule.method, rule.given, rule.when, input, diff.expectedConflict, rule.then]));
    const candidate = { rule, key, caseId, variant, input, ...diff, references: references(sources, variant, caseId) };
    if (candidates.has(key)) candidates.get(key).references.push(...candidate.references);
    else candidates.set(key, candidate);
  }
  const rows = [...candidates.values()];
  try {
    const { examples } = readExamples(null, null, dir);
    const comparison = compareCoverage(rows.map(r => r.rule), examples);
    const findings = comparison.findings.map((finding, index) => {
      const { rule, ...details } = rows[index];
      return { ...details, ...finding, ...suggestion(finding, examples) };
    });
    const diagnostics = [{ variant: 'weak', action: 'reviewSpec', reason: 'no-runtime-difference',
      references: references(sources, 'weak') }];
    return { ...boundary, verdict: 'ANALYZED', sources, findings, repairs: groupRepairs(findings),
      diagnostics, unchecked: comparison.unchecked };
  } catch { return stop('BLOCKED', 'feature-scope'); }
}
