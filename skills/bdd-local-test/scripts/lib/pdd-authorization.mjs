import { lstat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createPublicKey, verify } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { approvedPlan } from './parallel-validators.mjs';
import { EvidenceError, localBytes, readCanonicalJson, requireEvidence as check, sha256 } from './pdd-input.mjs';
import { checkReviewResult } from './review-check.mjs';
import { document, proofItems, review } from './pdd-review.mjs';
import { inspectMask, maskTarget, replayMask } from './pdd-mask.mjs';

const boundary = { grantsProof: false, productApproved: false };
const roles = ['owner', 'scopeReviewer', 'proofReviewer', 'registrar'];
const json = data => JSON.stringify(data, null, 2) + '\n';
const positive = n => Number.isSafeInteger(n) && n > 0;
const hex = (s, length = 64) => typeof s === 'string' && s.length === length && /^[a-f0-9]+$/.test(s);
const identity = s => typeof s === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(s);

/** 僅接受可精確往返的 UTC ISO 時刻。 */
function time(value) {
  const ms = Date.parse(value);
  check(Number.isFinite(ms) && new Date(ms).toISOString() === value, 'timestamp');
  return ms;
}

/** 外部機構提供當前狀態摘要。禁止從待驗目錄尋找信任根。 */
async function currentRegistry(args) {
  const { registry, registrySha256 } = args;
  check(registry && hex(registrySha256), 'missing-registry', 'BLOCKED');
  const state = await document(registry, undefined, registrySha256);
  const { principals, permitSha256, asOf, expiresAt, selection, proof } = state;
  check(state.active === true, 'revoked');
  check(same(state, { schema: 'mask-registry/v1', active: true, principals, permitSha256,
    asOf, expiresAt, selection, proof }) && hex(permitSha256), 'registry');
  const now = Date.now();
  check(time(asOf) <= now && now < time(expiresAt), 'stale-registry', 'BLOCKED');
  const { author, worker } = principals;
  const ids = [author, worker];
  const keys = new Set();
  check(same(Object.keys(principals).sort(), ['author', 'worker', ...roles].sort()), 'roles');
  for (const role of roles) {
    const person = principals[role];
    const { id, publicKey } = person;
    check(same(person, { id, publicKey, active: true }) && hex(publicKey), 'principal');
    ids.push(id);
    keys.add(publicKey);
  }
  check(ids.every(identity) && new Set(ids).size === ids.length && keys.size === roles.length, 'independence');
  return state;
}

/** 在取自受信名冊的 Ed25519 公鑰下驗證。簽章包含用途與原始文件位元組。 */
async function signed(root, name, person, digest, archive) {
  const bytes = await localBytes(root, name);
  const hash = sha256(bytes);
  check(hash === digest, 'digest-' + name);
  const signature = await localBytes(root, name + '.sig');
  const key = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519',
    x: Buffer.from(person.publicKey, 'hex').toString('base64url') } });
  const payload = Buffer.concat([Buffer.from('bdd-mask/v1\0' + name + '\0'), bytes]);
  check(signature.length === 64 && verify(null, payload, key, signature), 'signature-' + name);
  if (archive) archive[name] = { digest, signature: signature.toString('base64'), bytes: bytes.toString('base64') };
  return readCanonicalJson(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
}

/** 固定核准的單一工程項，並將所有前置條件、角色與兩種輪次綁到授權。 */
async function authorize(root, state, archive) {
  const { principals, permitSha256 } = state;
  const permit = await signed(root, 'permit.json', principals.registrar, permitSha256, archive);
  const { registeredAt, authorizationSha256 } = permit;
  check(same(permit, { schema: 'mask-permit/v1', registeredAt, authorizationSha256 }) &&
    time(registeredAt) <= time(state.asOf), 'permit');
  const auth = await signed(root, 'authorization.json', principals.owner, authorizationSha256, archive);
  const { runId, groupId, bddAttempt, scopeAttempt, ciAttempt, approvedPlanSha256, scopeSha256,
    scopeReceiptSha256, approvedAt, expiresAt } = auth;
  check(same(auth, { schema: 'mask-authorization/v1', runId, groupId, bddAttempt, scopeAttempt,
    ciAttempt, approvedPlanSha256, scopeSha256, scopeReceiptSha256, approvedAt, expiresAt,
    owner: principals.owner.id, principalsSha256: sha256(json(principals)), assumptionsAccepted: true,
    independenceChecked: true, grantsProof: false }), 'authorization');
  check([runId, groupId].every(s => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(s)) &&
    [bddAttempt, scopeAttempt, ciAttempt].every(positive), 'assignment');
  check(time(approvedAt) <= time(registeredAt) && Date.now() < time(expiresAt), 'authorization-time');
  const scope = await document(root, 'scope.json', scopeSha256);
  const { commit, tree, workflowBlob, variant } = scope;
  check(same(scope, { schema: 'mask-scope/v1', ...maskTarget, commit, tree, workflowBlob, variant, bddAttempt, ciAttempt, scopeAttempt }) &&
    [commit, tree, workflowBlob].every(s => hex(s, 40)) && ['v1', 'v2'].includes(variant), 'scope');
  check(!['23605fc53d4c5bd4cd632c666fe563f288491f50', '8489c120f6013b9927f5797fb70fc735511afd38']
    .includes(commit), 'historical-commit');
  const revision = { head: commit, dirtySha256: null };
  const row = { id: scope.engineeringId, path: scope.path, action: '核對 Render 裁切呼叫、HasArea、Windows 組件及三組變異',
    expected: scope.expected, evidence: 'scope.json#sha256=' + scopeSha256 };
  const plan = await document(root, 'approved-plan.json', approvedPlanSha256);
  check(approvedPlan(plan) && same(plan, { contractVersion: 3, scope: 'batch', runId,
    selections: [{ path: 'scope.json', sha256: scopeSha256 }],
    groups: [{ groupId, repo: scope.project, revision, scenarios: [], engineeringChecks: [row] }] }), 'plan');
  const scopeReview = await signed(root, 'scope-review.json', principals.scopeReviewer, scopeReceiptSha256, archive);
  review(root, scopeReview, principals.scopeReviewer.id, { runId, revision, gate: 'execution-scope',
    attempt: scopeAttempt, subjectSha256: approvedPlanSha256, items: [row.id] });
  return { scope, auth, registeredAt, revision };
}

/** 只有登錄機構選定的當次 GitHub 原件能進入待審清單。 */
async function prepare(root, state, context) {
  const { scope, auth, registeredAt, revision } = context;
  const { selection, permitSha256 } = state;
  check(selection, 'missing-selection', 'BLOCKED');
  const { runId, attempt, artifactId, manifestSha256, digest } = selection;
  check(same(selection, { runId, attempt, artifactId, manifestSha256, digest }) &&
    positive(runId) && positive(artifactId) && attempt === auth.ciAttempt &&
    hex(manifestSha256) && typeof digest === 'string' && /^sha256:[a-f0-9]{64}$/.test(digest), 'selection');
  const evidence = await inspectMask(root, scope, selection, scope.variant);
  check(time(registeredAt) < Date.parse(evidence.created) && Date.parse(evidence.ci.finished) <= time(state.asOf),
    'late-authorization');
  return { schema: 'mask-result/v1', grantsProof: false, permitSha256,
    approvedPlanSha256: auth.approvedPlanSha256, scopeSha256: auth.scopeSha256,
    scopeReceiptSha256: auth.scopeReceiptSha256, runId: auth.runId, groupId: auth.groupId,
    bddAttempt: auth.bddAttempt, revision, engineeringId: scope.engineeringId, assertionId: scope.assertionId,
    ciIdentity: 'VERIFIED', ...evidence, limits: scope.exclusions };
}

/** 依外部最新紀錄取得不可覆寫的具名回執，核對簽署人和每項判定。 */
async function receipt(root, state, result, subjectSha256, archive) {
  check(state.proof, 'missing-proof', 'BLOCKED');
  const { attempt, registeredAt, sha256: digest } = state.proof;
  check(same(state.proof, { attempt, registeredAt, sha256: digest }) && positive(attempt) && hex(digest) &&
    Date.parse(result.ci.finished) < time(registeredAt) && time(registeredAt) <= time(state.asOf), 'proof-record');
  await document(root, 'result.json', subjectSha256);
  const reviewer = state.principals.proofReviewer;
  const r = await signed(root, 'proof-' + attempt + '.json', reviewer, digest, archive);
  check(r.reviewer === reviewer.id, 'reviewer');
  const decision = checkReviewResult(r, root, { gate: 'pdd-proof', runId: result.runId,
    revision: result.revision, attempt, subjectSha256, items: proofItems });
  check(decision.valid && r.checks.length === proofItems.length, 'pdd-proof');
  const verdict = decision.eligibleToProceed ? 'PASS' : decision.verdict === 'FAIL' ? 'FAIL' : 'BLOCKED';
  return { verdict, proofSha256: digest, reviewer: reviewer.id, proofAttempt: attempt };
}

/** 僅保存已驗簽回執。以主體及輪次排他建立，重送時逐位元組比對，禁止覆蓋。 */
async function preserve(dir, subjectSha256, result, status, archive) {
  check((await lstat(dir)).isDirectory(), 'ledger-directory');
  const name = subjectSha256 + '-' + status.proofAttempt + '.json';
  const record = Buffer.from(json({ schema: 'mask-receipts/v1', subjectSha256, status, result, archive }));
  check(record.length <= 256 * 1024, 'ledger-size');
  try {
    await writeFile(path.join(dir, name), record, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    check(record.equals(await localBytes(dir, name)), 'receipt-conflict');
  }
  return { ledgerFile: name, ledgerSha256: sha256(record) };
}

/**
 * 核對 3C-2 遮罩產品的授權、技術證據或獨審，任何路徑均不授予 Proven。
 * @param {object} args 明確指定階段及受信任的派工參數。
 * @param {string} args.stage history、authorize、prepare 或 verify。
 * @param {string} args.reviewDir 該版授權文件與回執目錄。
 * @param {string} [args.variant] 歷史模式使用的 v1 或 v2。
 * @param {string} [args.registry] 外部提供的此次登錄狀態檔。
 * @param {string} [args.registrySha256] 獨立受信管道提供的最新狀態摘要。
 * @param {string} [args.ledgerDir] verify 階段可另存不可覆寫的已驗簽回執至既有目錄。
 * @returns {Promise<object>} 核對結果、待審主體或固定錯誤代碼。
 */
export async function reviewMask(args) {
  try {
    const { stage, reviewDir: root, variant } = args;
    check(stage && root, 'missing-input', 'BLOCKED');
    const allowed = ['stage', 'reviewDir', ...(stage === 'history' ? ['variant'] : ['registry', 'registrySha256'])];
    if (stage === 'verify') allowed.push('ledgerDir');
    check(Object.entries(args).every(([k, v]) => v === undefined || allowed.includes(k)), 'mixed-input');
    if (stage === 'history') return { ...boundary, ...await replayMask(root, variant) };
    check(['authorize', 'prepare', 'verify'].includes(stage), 'stage');
    const state = await currentRegistry(args);
    const archive = {};
    const context = await authorize(root, state, archive);
    const base = { ...boundary, permitSha256: state.permitSha256, owner: state.principals.owner.id };
    if (stage === 'authorize') {
      await currentRegistry(args);
      check(Date.now() < time(context.auth.expiresAt), 'expired');
      check(state.selection === null && state.proof === null, 'already-executed');
      return { ...base, verdict: 'AUTHORIZED' };
    }
    check(stage !== 'prepare' || state.proof === null, 'existing-proof');
    const result = await prepare(root, state, context);
    const subjectSha256 = sha256(json(result));
    const status = stage === 'prepare' ? { verdict: 'PENDING' } :
      await receipt(root, state, result, subjectSha256, archive);
    await currentRegistry(args);
    check(Date.now() < time(context.auth.expiresAt) && Date.now() < Date.parse(result.ci.expires), 'expired');
    const saved = args.ledgerDir === undefined ? {} :
      await preserve(args.ledgerDir, subjectSha256, result, status, archive);
    if (args.ledgerDir !== undefined) {
      await currentRegistry(args);
      check(Date.now() < time(context.auth.expiresAt) && Date.now() < Date.parse(result.ci.expires), 'expired');
    }
    return { ...base, ...status, ...saved, ciIdentity: 'VERIFIED', subjectSha256, result };
  } catch (error) {
    if (error instanceof EvidenceError) return { ...boundary, verdict: error.verdict, reason: error.message };
    if (['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) return { ...boundary, verdict: 'BLOCKED', reason: 'unavailable' };
    return { ...boundary, verdict: 'REJECTED', reason: 'invalid-record' };
  }
}
