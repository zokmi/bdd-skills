import { isDeepStrictEqual as same } from 'node:util';
import { approvedPlan } from './parallel-validators.mjs';
import { checkReviewResult } from './review-check.mjs';
import { qualify } from './pdd-qualification.mjs';
import { EvidenceError, localBytes, readCanonicalJson, requireEvidence as check, sha256 } from './pdd-input.mjs';

const boundary = { mode: 'simulation', grantsProof: false, productApproved: false, sampleOnly: true };
const applicability = '038f8dfe7d18b71e0905985530fe055a4a0770387b1898f9de0bbb6ce9da411b';
/** 排程與遮罩均逐項驗證同一份證明審核清單。 */
export const proofItems = Object.freeze(['identity', 'caller', 'contract', 'domain', 'assumptions', 'trust', 'release',
  'counterexamples', 'nativeSpec', 'code', 'domainMutation', 'exclusions']);

/** 固定原始位元組，不接受重複欄位或非 UTF-8。 */
export async function document(root, name, digest) {
  const bytes = await localBytes(root, name);
  check(sha256(bytes) === digest, name ?? 'registry-digest');
  return readCanonicalJson(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
}

/** 只接受完整的具名審核。合法失敗回執也不得放行。 */
export function review(root, receipt, reviewer, expected) {
  check(receipt?.reviewer === reviewer, 'reviewer');
  const result = checkReviewResult(receipt, root, expected);
  check(result.valid && receipt.checks.length === expected.items.length, expected.gate);
  check(result.eligibleToProceed, expected.gate, result.verdict === 'FAIL' ? 'FAIL' : 'BLOCKED');
}

/** 由受信任派工取得授權資料，限定已審核過的單一範例與乾淨提交。 */
async function preflight(root, digest) {
  const d = await document(root, 'dispatch.json', digest);
  const { runId, groupId, bddAttempt, approvedPlanSha256, scopeReceiptSha256, author, worker, owner, reviewer,
    scopeAttempt, proofAttempt, approvedAt } = d;
  check(same(d, { schema: 'sample-dispatch/v1', runId, groupId, bddAttempt, approvedPlanSha256,
    applicabilitySha256: applicability, scopeReceiptSha256, author, worker, owner, reviewer, scopeAttempt,
    proofAttempt, approvedAt, assumptionsAccepted: true, independenceChecked: true, active: true }), 'authority');
  const roles = [author, worker, owner, reviewer];
  check(roles.every(id => typeof id === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(id)) &&
    new Set(roles).size === roles.length, 'independence');
  check([bddAttempt, scopeAttempt, proofAttempt].every(n => Number.isSafeInteger(n) && n > 0), 'attempt');
  // 此版只接受已知試點，事前核准須早於此輪 CI 的保守截止點。
  check(typeof approvedAt === 'string' && new Date(approvedAt).toISOString() === approvedAt.replace(/Z$/, '.000Z') &&
    Date.parse(approvedAt) < Date.parse('2026-12-21T08:17:00Z'), 'approval-time');
  const a = await document(root, 'applicability.json', applicability);
  const plan = await document(root, 'approved-plan.json', approvedPlanSha256);
  const revision = { head: a.commit, dirtySha256: null };
  const row = { id: a.engineeringId, path: a.path, action: '核對 ' + a.target + ' 的 ' + a.assertionId,
    expected: a.claim, evidence: 'applicability.json#sha256=' + applicability };
  check(approvedPlan(plan) && same(plan, { contractVersion: 3, scope: 'batch', runId,
    selections: [{ path: 'applicability.json', sha256: applicability }],
    groups: [{ groupId, repo: a.project, revision, scenarios: [], engineeringChecks: [row] }] }), 'plan');
  const receipt = await document(root, 'scope-review.json', scopeReceiptSha256);
  review(root, receipt, owner, { gate: 'execution-scope', runId, revision, attempt: scopeAttempt,
    subjectSha256: approvedPlanSha256, items: [row.id] });
  return { a, d, revision };
}

/** 對實際原件重算結果清單。清單不包含後續獨審回執。 */
function subject(digest, { a, d, revision }, t) {
  check(t.ciIdentity === 'VERIFIED' && t.commit === a.commit && t.ci.tree === a.tree &&
    t.ci.repository === a.project && t.ci.runId === 50758674050 && t.ci.attempt === 1 &&
    t.ci.artifactId === 17420115265 && t.scopeSha256 === a.scopeSha256 && t.ciPolicySha256 === a.ciPolicySha256 &&
    t.engineeringId === a.engineeringId && t.target === a.target, 'applicability');
  for (const [key, minimum] of Object.entries(a.minimum)) {
    const gate = t.gates[key];
    check(gate.status === 'pass' && gate.killed === gate.generated && gate.generated >= minimum, 'quality');
  }
  return { schema: 'sample-proof/v1', dispatchSha256: digest, approvedPlanSha256: d.approvedPlanSha256,
    applicabilitySha256: applicability, runId: d.runId, groupId: d.groupId, bddAttempt: d.bddAttempt,
    revision, engineeringId: a.engineeringId, assertionId: a.assertionId, ci: t.ci,
    manifestSha256: t.manifestSha256, technicalSha256: sha256(JSON.stringify(t, null, 2) + '\n'),
    checks: t.checks, gates: t.gates };
}

/**
 * 試算排程範例的適用範圍與獨立審核，永不授權產品或 Proven。
 * @param {object} args 原有 3C-1 CI 參數及下列獨立輸入。
 * @param {string} args.reviewDir 本輪不可變的派工、清單及回執目錄。
 * @param {string} args.dispatchSha256 由派工方另行提供的現行授權摘要。
 * @param {string} [args.proofSha256] 由審核管道另行提供的本輪回執摘要。
 * @param {string} args.stage prepare 僅產生待審主體，verify 重算並核對審核。
 * @returns {Promise<object>} 限範例的判定及可追溯依據。
 */
export async function reviewProof(args) {
  try {
    const { reviewDir: root, dispatchSha256, proofSha256, stage, ...ci } = args;
    check(root && dispatchSha256 && stage, 'missing-dispatch', 'BLOCKED');
    check(stage === 'verify' || (stage === 'prepare' && proofSha256 === undefined), 'stage');
    check(stage !== 'verify' || proofSha256, 'missing-proof', 'BLOCKED');
    check(ci.profile === undefined && ci.tree === undefined, 'mixed-profile');
    const context = await preflight(root, dispatchSha256);
    const t = await qualify({ ...ci, profile: '3c-1-ci' });
    if (t.verdict !== 'PASS') return { ...boundary, verdict: t.verdict, reason: t.reason };
    const result = subject(dispatchSha256, context, t);
    const subjectSha256 = sha256(JSON.stringify(result, null, 2) + '\n');
    if (stage === 'prepare') return { ...boundary, verdict: 'PENDING', subjectSha256, result };
    await document(root, 'result.json', subjectSha256);
    const receipt = await document(root, 'proof-review.json', proofSha256);
    const { d, revision } = context;
    review(root, receipt, d.reviewer, { gate: 'pdd-proof', runId: d.runId, revision,
      attempt: d.proofAttempt, subjectSha256, items: proofItems });
    return { ...boundary, verdict: 'PASS', ciIdentity: t.ciIdentity, dispatchSha256, subjectSha256,
      proofSha256, reviewer: d.reviewer, owner: d.owner, result };
  } catch (error) {
    if (error instanceof EvidenceError) return { ...boundary, verdict: error.verdict, reason: error.message };
    if (['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) return { ...boundary, verdict: 'BLOCKED', reason: 'unavailable' };
    return { ...boundary, verdict: 'REJECTED', reason: 'invalid-review' };
  }
}
