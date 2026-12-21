import { isDeepStrictEqual as same } from 'node:util';
import { EvidenceError, localBytes, readArtifacts, readCanonicalJson, requireEvidence as check, sha256 } from './pdd-input.mjs';
import { checkPulse, pulseFiles } from './pdd-pulse-csharp.mjs';
import { readCiSelection, verifyGitHub } from './pdd-github.mjs';

const inputs = ['src/Schedule.cs', 'src/Schedule.csproj', 'src/ScheduleSpots.cs', 'src/CommonMinute.cs',
  'tests/Checks.csproj', 'tests/Program.cs', 'probes/OutsideDomain.cs', 'check-domain.mjs', 'run.sh',
  'controls.sh', 'verify-mutations.mjs'];
const hex = /^[a-f0-9]{64}$/;
const boundary = { mode: 'sidecar', grantsProof: false, ciIdentity: 'UNVERIFIED' };

/** 先核對外部提供的範圍指紋，再核對可支援的性質與本地來源。 */
async function readScope(args) {
  const bytes = await localBytes(args.scope);
  check(sha256(bytes) === args.scopeSha256, 'scope-digest');
  const scope = readCanonicalJson(bytes.toString('utf8'));
  const expected = {
    schema: 'bdd-pdd-scope/v1', id: 'PDD-SCHEDULE-01', backend: 'pulse-csharp', version: '0.0.14',
    source: 'src/Schedule.cs', target: 'Schedule.HasConflict', requires: 'a < b && c < d',
    ensures: 'Result == (same && !(b <= c || d <= a))', assumptions: [],
    examples: ['SC-01-partial', 'SC-01-encloses', 'SC-02-touch', 'SC-02-other'],
    inputs: {},
  };
  for (const file of inputs) expected.inputs[file] = sha256(await localBytes(args.source, file));
  check(same(scope, expected), 'scope-or-source');
  return scope;
}

/**
 * 唯讀比對 3A 的本機證據，絕不授予證明等級或寫回派工結果。
 * @param {object} args 核對所需的外部基準和路徑
 * @param {string} args.scope 核准範圍 JSON 路徑
 * @param {string} args.scopeSha256 核准時固定的範圍雜湊
 * @param {string} args.source 本機受測來源根目錄
 * @param {string} args.evidence 含指定輪次的目錄或 ZIP
 * @param {string} args.run 本輪子目錄識別
 * @param {string} args.commit 受測專案預期的完整提交識別
 * @param {string} args.manifestSha256 獨立取得的本輪 SHA256SUMS 檔案雜湊
 * @param {string} [args.ciPolicy] 經獨立核准的 GitHub Actions 來源規則路徑
 * @param {string} [args.ciPolicySha256] 核准規則的原始位元組雜湊
 * @param {string} [args.ciRunId] 指定工作識別
 * @param {string} [args.ciAttempt] 指定執行次數
 * @param {string} [args.ciArtifactId] 指定原件識別
 * @returns {Promise<object>} 旁路核對結果、原件位置與限制
 */
export async function checkEvidence(args) {
  try {
    const { run, commit, scopeSha256, manifestSha256, evidence, scope, source } = args;
    check([run, commit, scopeSha256, manifestSha256, evidence, scope, source]
      .every(s => typeof s === 'string' && s), 'missing-input', 'BLOCKED');
    check(/^run[1-9]\d{0,5}$/.test(run) && /^[a-f0-9]{40}$/.test(commit) &&
      hex.test(scopeSha256) && hex.test(manifestSha256), 'invalid-input');
    const selection = await readCiSelection(args);
    const plan = await readScope(args);
    const required = [...inputs.map(f => 'sample/' + f), ...pulseFiles];
    if (selection) required.push('checkout.json');
    const { files, archive } = await readArtifacts(args, required, Boolean(selection));
    for (const file of inputs) {
      check(sha256(files.get('sample/' + file)) === plan.inputs[file], 'sample:' + file);
    }
    const gates = checkPulse(files, commit, plan.inputs);
    const ci = selection && await verifyGitHub(selection, files, archive, plan.inputs);
    return { ...boundary, ...(ci && { ciIdentity: 'VERIFIED', ci, ciPolicySha256: args.ciPolicySha256 }),
      verdict: 'MATCHED', engineeringId: plan.id, target: plan.target, backend: plan.backend,
      version: plan.version, run, commit, scopeSha256, manifestSha256, gates,
      files: ['SHA256SUMS', ...files.keys()].map(name => run + '/' + name) };
  } catch (error) {
    if (error instanceof EvidenceError) return { ...boundary, verdict: error.verdict, reason: error.message };
    if (['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) return { ...boundary, verdict: 'BLOCKED', reason: 'unavailable' };
    return { ...boundary, verdict: 'REJECTED', reason: 'invalid-evidence' };
  }
}
