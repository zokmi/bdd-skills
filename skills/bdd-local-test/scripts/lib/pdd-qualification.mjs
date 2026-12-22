import { checkEvidence } from './pdd-evidence.mjs';
import { readCiSelection, verifyGitHub } from './pdd-github.mjs';
import { EvidenceError, localBytes, readArtifacts, readCanonicalJson, requireEvidence as check, sha256 } from './pdd-input.mjs';
import { checkTrialPulse, pulseFiles } from './pdd-pulse-csharp.mjs';

const boundary = { mode: 'simulation', grantsProof: false, ciIdentity: 'UNVERIFIED' };
// 事前審核過的試點範圍與 GitHub 來源，不能由待驗原件自行指定。
const ciScope = '1bbf1fc8c531bcf78bdedd3d8d96de9a0b8d079b1ea89e15ac7ad165063f7fbe';
const ciPolicy = 'ccc8562772d896583f7ad1ce85cc287d0308c3ae0679d763ab2553cdab015815';
const ciPaths = {
  'src/Schedule.cs': '3c/Schedule.cs',
  '3b/run-ci.sh': '3c/ci/run-ci.sh',
  'verify-mutations.mjs': '3c/ci/verify-mutations.mjs',
};
const baseDigest = 'fbc1f8aca1d055fabf8449902630a2af30aad0bdc93e2a2df2bb95427c08cac3';
const tree = '0eb7b1e6d875d26c967571176d782880134c1f3d';
const overrides = {
  'src/Schedule.cs': 'f9bbd3f657a80f088b1a8cbccacda71ac32162cd45f955dfce710ba9b4ae6c15',
  'trial.sh': '1dd4846b5b2d976a5c886071099ce9950ca53a61cc67d6ce5a8c5a35add86b51',
};

/** CI 模式綁定受測提交與預審規則。缺任何必要欄位都不改走本機試算。 */
async function ciTrial(args) {
  check(args.tree === undefined, 'mixed-profile');
  check([args.source, args.evidence, args.manifestSha256, args.scope, args.scopeSha256, args.commit, args.run]
    .every(s => typeof s === 'string' && s), 'missing-input', 'BLOCKED');
  check(args.run === 'run1' && /^[a-f0-9]{40}$/.test(args.commit) && /^[a-f0-9]{64}$/.test(args.manifestSha256), 'invalid-input');
  check(args.scopeSha256 === ciScope, 'scope-digest');
  const scope = await localBytes(args.scope);
  check(sha256(scope) === ciScope, 'scope-digest');
  const selection = await readCiSelection(args);
  check(selection, 'missing-ci-input', 'BLOCKED');
  check(args.ciPolicySha256 === ciPolicy, 'ci-policy-digest');
  const plan = readCanonicalJson(scope.toString('utf8'));
  return { plan, inputs: plan.inputs, paths: ciPaths, revision: args.commit, selection };
}

/** 本機模式以固定的 3B 契約為基準。只允許替換兩個已核對的 3C-1 輸入。 */
async function localTrial(args) {
  const allowed = ['source', 'evidence', 'manifestSha256', 'tree', 'profile'];
  check(Object.entries(args).every(([key, value]) => value === undefined || allowed.includes(key)), 'mixed-profile');
  check(allowed.every(key => typeof args[key] === 'string' && args[key]), 'missing-input', 'BLOCKED');
  check(args.tree === tree, 'tree');
  check(/^[a-f0-9]{64}$/.test(args.manifestSha256), 'invalid-input');
  const scope = await localBytes(args.source, '3b/scope.json');
  check(sha256(scope) === baseDigest, 'scope-digest');
  const plan = readCanonicalJson(scope.toString('utf8'));
  return { plan, inputs: { ...plan.inputs, ...overrides }, revision: tree,
    paths: { 'src/Schedule.cs': '3c/Schedule.cs', 'trial.sh': '3c/trial.sh' } };
}

/** 同一份原件同時提供技術試算與身分查核。兩者都成功後才輸出 VERIFIED。 */
async function inspectTrial(args) {
  const { plan, inputs, paths, revision, selection } = await (args.profile === '3c-1-ci' ? ciTrial(args) : localTrial(args));
  const required = [...Object.keys(inputs).map(name => 'sample/' + name), ...pulseFiles];
  if (selection) required.push('checkout.json');
  const { files, archive } = await readArtifacts({ ...args, run: 'run1' }, required, Boolean(selection));
  for (const [name, digest] of Object.entries(inputs)) {
    const path = paths[name] ?? name;
    check(sha256(await localBytes(args.source, path)) === digest, 'source:' + name);
    check(sha256(files.get('sample/' + name)) === digest, 'sample:' + name);
  }
  const gates = checkTrialPulse(files, revision, inputs);
  const identity = selection ? {
    ci: await verifyGitHub(selection, files, archive, inputs),
    ciIdentity: 'VERIFIED', commit: revision, scopeSha256: ciScope, ciPolicySha256: ciPolicy, run: args.run,
  } : { tree };
  return { engineeringId: plan.id, target: plan.target, backend: plan.backend, version: plan.version,
    ...identity, manifestSha256: args.manifestSha256, gates, files: ['SHA256SUMS', ...required].map(name => 'run1/' + name) };
}

/**
 * 只試算技術條件。無論技術結果及 CI 身分為何，都沒有產品核准或正式證明權限。
 * @param {object} args 獨立取得的試算輸入，3b 沿用 checkEvidence 的參數。
 * @param {string} args.profile 3b 歷史對照、3c-1 本機試算或 3c-1-ci 可信來源試算。CI 必須提供完整 3B GitHub 參數。
 * @param {string} args.source 排程試點根目錄。
 * @param {string} args.evidence 原件 ZIP 或含 run1 的目錄。
 * @param {string} args.manifestSha256 事先固定的 SHA256SUMS 摘要。
 * @param {string} [args.tree] 本機試算的 Git 索引樹識別。
 * @returns {Promise<object>} 技術結果、依據、限制及原件位置。
 */
export async function qualify(args) {
  try {
    check(args?.profile, 'missing-profile', 'BLOCKED');
    check(['3b', '3c-1', '3c-1-ci'].includes(args.profile), 'profile');
    let evidence;
    if (args.profile === '3b') {
      check(args.tree === undefined, 'mixed-profile');
      evidence = await checkEvidence(args);
      if (evidence.verdict !== 'MATCHED') return { ...evidence, ...boundary };
    } else {
      evidence = await inspectTrial(args);
    }
    const { spec, code, domain } = evidence.gates;
    const checks = {
      source: 'pass', proof: 'pass', trust: 'pass', release: 'pass', counterexamples: 'pass',
      nativeSpec: spec.status, code: code.status, domain: domain.status,
    };
    const failed = Object.values(checks).includes('fail');
    return { ...boundary, ...evidence, mode: 'simulation', grantsProof: false, profile: args.profile,
      checks, verdict: failed ? 'FAIL' : 'PASS', ...(failed && { reason: 'native-spec' }),
      limitations: ['sample-only', 'no-product-approval', 'no-independent-proof-review'] };
  } catch (error) {
    if (error instanceof EvidenceError) return { ...boundary, verdict: error.verdict, reason: error.message };
    if (['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) return { ...boundary, verdict: 'BLOCKED', reason: 'unavailable' };
    return { ...boundary, verdict: 'REJECTED', reason: 'invalid-evidence' };
  }
}
