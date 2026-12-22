import path from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { localBytes, readCanonicalJson, readArtifacts, requireEvidence as check, sha256 } from './pdd-input.mjs';
import { verifyMaskGitHub } from './pdd-github.mjs';
import { document, proofItems, review } from './pdd-review.mjs';

// 來源集合、Windows 最佳化組件的 IL 及兩次獨立審核主體均取自原始試點。
const pilots = {
  v1: {
    inputs: 'e7b99ddccbe0ff1a15b72798138face94be50b04595e56fcf6dcd31676c8e006',
    il: 'BAIxBQUD/gIqFio=',
    reports: {
      spec: '44d636f013a80d41db3b946bfbf6ac07d23fc81283dd3fce18d6b17c4c6091b0',
      code: '18f4a01892ee83ed9077fd599de1d53ff550d3b3a5bccabcd92eff9728aea99b',
      domain: 'fd56111c372797b80c2d6ed22c8da8eb6c74c48f1de07c20cdf8749d75dd8fa8',
    },
    result: 'd6dfe74112bbde8fb5cb01fb95d909249428e4e361c8f277e40bdf188ac3e7de',
    proof: '53c4c980e0882688c10930b0dc6e4285839cff224c29feb626ff93beaddd421e',
  },
  v2: {
    inputs: 'c2ac11240fe634529a04c77e31f6e978aaa89a281965c8f5ff3e43f27e6785ed',
    il: 'AgQvBQMF/gQqFio=',
    reports: {
      spec: '07eedab38e311d73961fc34c24c29a4ac36142f3303d94fa3d2989ab8ae63cde',
      code: '497bcfe15e7eaa6b3c04d98f8b2d9a143c598afc385a6f288c5d6d544f8e4d55',
      domain: '5ab50d90ea710e1f51980f81cf4e61062ae2623c8c22d2b6cae4f6ce5e3c55e2',
    },
    result: '56f95a690d6c96909e9ac9ac44e05f57ea454501e7bf85539c15c3fcd65e6508',
    proof: '20b7e8e12c15c7e974a34ec81f31d36d4bf2a101eafc8f7baf68b1285ddc27bb',
  },
};
const prefix = 'experiments/pdd-mask/';
const lib = 'skills/bdd-local-test/scripts/lib/';
const sources = ['bootstrap.sh', 'prove.sh', 'quality.mjs', 'check-source.mjs', 'check-windows.ps1',
  'src/Mask.csproj', 'src/AreaSpots.cs', 'src/AreaDomain.cs', 'src/MaskRectangles.cs'].map(f => prefix + f)
  .concat(['mask-rectangles.cs', 'mask-evidence.mjs', 'windows-compiler.mjs'].map(f => lib + f));
const required = ['checkout.json', 'method.log', 'windows.log', ...sources.map(f => 'sample/' + f),
  ...['build.log', 'ci.log', 'il.log', 'report.log', 'spec.json', 'gate-spec.json', 'code.json',
    'gate-code.json', 'domain.json', 'gate-domain.json'].map(f => 'logs/' + f)];

/** 固定產品及唯一斷言，拒絕將必要條件解讀成完整遮罩保證。 */
export const maskTarget = Object.freeze({
  project: 'zokmi/bdd-skills', repositoryId: 1394331569, workflowId: 462269772,
  workflow: '.github/workflows/pdd-mask.yml', branch: 'codex/pdd-mask-3c2',
  engineeringId: 'MASK-AREA', assertionId: 'MASK-AREA-01', path: lib + 'mask-rectangles.cs',
  caller: 'MaskRectangles.Render', target: 'MaskRectangles.HasArea', expected: '裁切後寬、高皆為正才允許繪製',
  domain: '四個 Int32 裁切端點，右、下界不包含',
  assumptions: Object.freeze(['畫布尺寸為正，左上取與零的最大值，右下取與畫布邊界的最小值。', '本斷言為繪圖必要條件，顏色不透明等檢查仍適用。']),
  exclusions: Object.freeze(['像素遮蔽完整性', '機密完全遮蔽', '其他繪圖途徑']),
  tool: 'PDD Kit 0.0.14 / pulse-csharp / Linux x64 / .NET 10.0.405 / Release',
  minimum: Object.freeze({ spec: 4, code: 3, domain: 4 }), required: true,
});

/** 逐項確認原生變異、程式與補強規格的來源、覆蓋位置與完整結果。 */
function mutations(files, name, count, variant, times) {
  const { started, finished, ...r } = readCanonicalJson(files.get('logs/' + name + '.json'));
  const { judged, ...g } = readCanonicalJson(files.get('logs/gate-' + name + '.json'));
  for (const stamp of [started, finished, judged]) {
    const ms = Date.parse(stamp);
    check(Number.isFinite(ms) && new Date(ms).toISOString() === stamp && ms >= times.last, 'mutation-time');
    times.last = ms;
  }
  const code = name === 'code';
  const kind = code ? 'code' : 'spec';
  const target = 'src/MaskRectangles.cs';
  const inputs = code ? [target] : name === 'spec' ? ['src/AreaSpots.cs'] : ['src/AreaSpots.cs', 'src/AreaDomain.cs'];
  const digest = file => ({ path: file, sha256: sha256(files.get('sample/' + prefix + file)) });
  check(r.schema === 'pdd-kit/mutation-report/v2' && r.kind === kind && same(r.files, [digest(target)]) &&
    same(r.inputs, inputs.map(digest)), 'mutation-source');
  const sites = code ? (variant === 'v1' ? [22, 26, 36] : [18, 26, 31]) : [22, 28, 36, 41];
  const ids = sites.map((column, i) => target + ':' + (i === (code ? 1 : 2) ? 'logical' : 'relational') +
    '@' + (code ? 9 : 6) + ':' + column);
  check(r.partial === false && r.timed_out === 0 && r.unviable === 0 && r.cached === 0 &&
    [r.available, r.planned, r.generated, r.killed].every(n => n === count) &&
    same(r.mutants.map(m => m.id), ids) && r.mutants.every(m => m.outcome === 'killed'), 'mutation-' + name, 'FAIL');
  const m = g.mutation[0];
  check(g.schema === 'pdd-kit/spec-quality-gate/v1' && g.unit === 'HasArea' && g.relation === 'in-place' &&
    g.phase === (code ? 'prove' : 'plan') && g.status === 'pass' && g.pass === true &&
    ['survivors', 'pending', 'problems', 'gaps'].every(key => same(g[key], [])) &&
    g.mutation.length === 1 && m.unit === g.unit && m.kind === kind && m.score === 1 &&
    [m.generated, m.available, m.killed].every(n => n === count) &&
    [m.equivalent, m.survived, m.unviable, m.timedOut].every(n => n === 0), 'gate-' + name, 'FAIL');
  // 時間另按工作時窗核對。其餘包含原生命令、每處變異前後原文、報告引用及門檻皆須吻合。
  check(sha256(JSON.stringify([r, g])) === pilots[variant].reports[name], 'report-' + name);
  return { generated: count, killed: count };
}

/** 固定完整工具輸出，只允許建置耗時與同一次工具產生的暫存路徑不同。 */
function transcript(build, report, ci, il) {
  const reportDir = report.match(/\/tmp\/pdd-kit-pulse-csharp-report-[A-Za-z0-9]{6}/)?.[0];
  const ciDir = ci.match(/\/tmp\/tmp\.[A-Za-z0-9]{10}/)?.[0];
  check(reportDir && ciDir, 'log-format');
  return sha256(JSON.stringify([
    build.replace(/\(in \d+ ms\)/, '(in N ms)').replace(/Time Elapsed \d\d:\d\d:\d\d\.\d\d/, 'Time Elapsed T'),
    report.replaceAll(reportDir, '<report>'), ci.replaceAll(ciDir, '<ci>'), il,
  ]));
}

/** 對照同一份 ZIP 中的產品、證明方法、Windows 組件、Release 及信任報告。 */
function inspect(files, variant) {
  const pilot = pilots[variant];
  const inputs = Object.fromEntries(sources.map(f => [f, sha256(files.get('sample/' + f))]));
  check(sha256(JSON.stringify(Object.entries(inputs).sort())) === pilot.inputs, 'mask-inputs');
  const product = files.get('sample/' + maskTarget.path);
  const proof = files.get('sample/' + prefix + 'src/MaskRectangles.cs');
  const method = /    public static bool HasArea[^}]+}/g;
  const match = product.match(method);
  check(match?.length === 1 && same(proof.match(method), match), 'method');
  const methodSha256 = sha256(match[0]);
  check(files.get('method.log').trim() === 'method ' + methodSha256, 'method-hash');
  const windows = files.get('windows.log').trim();
  check([product, product.replaceAll('\n', '\r\n')].some(text => windows ===
    'Windows Release cases=1296 source=' + sha256(text).toUpperCase() + ' IL=' + pilot.il), 'windows');
  const ci = files.get('logs/ci.log').split('\n');
  const report = files.get('logs/report.log').split('\n');
  check(ci.includes('trust account: justified') && report.includes('palcs reports no diagnostic.') &&
    files.get('logs/il.log').includes('leaves no PalLang callee'), 'trust');
  for (const unit of ['Func_MaskRectangles_HasArea', 'Func_AreaDomain_Check', 'Func_AreaSpots_Examples', 'TranslationErrors']) {
    check(report.includes('F* says: Verified module: ' + unit) && ci.includes('Verified module: ' + unit), 'module');
  }
  check(transcript(...['build', 'report', 'ci', 'il'].map(key => files.get('logs/' + key + '.log'))) ===
    '3b7c2da8b2ecd769e961aeeac5f47ba925640c8ec3b95b1324976985889311b4', 'transcript');
  // 依 spec、code、domain 次序比較九個時刻。GitHub 再核對首尾與工作及原件的時間。
  const times = { last: 0 };
  const gates = {};
  for (const [name, count] of Object.entries(maskTarget.minimum)) gates[name] = mutations(files, name, count, variant, times);
  return { inputs, methodSha256, windows, gates };
}

/** 核對遮罩原始 ZIP 與 GitHub 現況。輸入身分源自固定歷史清單或正式派工。 */
export async function inspectMask(root, scope, selection, variant) {
  const { runId, attempt, artifactId, manifestSha256, digest } = selection;
  const { files, archive } = await readArtifacts({ evidence: path.join(root, 'original.zip'),
    run: 'run1', manifestSha256 }, required, true, true);
  check(archive.digest === digest, 'mask-zip');
  const { inputs, ...result } = inspect(files, variant);
  const { workflowId, workflowBlob, tree } = scope;
  const times = await verifyMaskGitHub({ repository: maskTarget.project, repositoryId: maskTarget.repositoryId,
    workflowId, workflowBlob, workflowPath: maskTarget.workflow, branch: maskTarget.branch,
    runId, attempt, artifactId, commit: scope.commit, run: 'run1' }, files, archive, inputs);
  check(times.tree === tree, 'mask-tree');
  const { created, started, finished, expires } = times;
  return { ...result, created, ci: { runId, attempt, workflowId, workflowBlob, tree, artifactId, digest,
    manifestSha256, started, finished, expires } };
}

/** 歷史回執最後一行由 PowerShell 寫入 CRLF。先驗原始摘要再解碼，正式簽章不做正規化。 */
async function legacyReceipt(root, name, digest) {
  const bytes = await localBytes(root, name);
  check(sha256(bytes) === digest, name);
  return readCanonicalJson(bytes.toString('utf8').replace(/\r\n$/, '\n'));
}

/** 只重驗兩版既有試點，不承認事後整理的派工為事前授權。 */
export async function replayMask(root, variant) {
  check(['v1', 'v2'].includes(variant), 'variant');
  const pin = pilots[variant];
  const result = await document(root, 'result.json', pin.result);
  const scope = await document(root, 'scope.json', result.scopeSha256);
  const plan = await document(root, 'approved-plan.json', result.approvedPlanSha256);
  const receipt = await legacyReceipt(root, 'scope-review.json', result.scopeReceiptSha256);
  const proof = await legacyReceipt(root, 'proof-review.json', pin.proof);
  const expected = { runId: plan.runId, revision: plan.groups[0].revision, attempt: 1 };
  review(root, receipt, scope.scopeReviewer, { ...expected, gate: 'execution-scope',
    subjectSha256: result.approvedPlanSha256, items: [scope.engineeringId] });
  review(root, proof, scope.independentReviewer, { ...expected, gate: 'pdd-proof',
    subjectSha256: pin.result, items: proofItems });
  const { ci, gates, methodSha256, windows } = await inspectMask(root, scope, result.ci, variant);
  check(same(ci, result.ci) && same(gates, result.gates) && methodSha256 === result.methodSha256 &&
    windows === result.windows && result.grantsProof === false, 'historical-result');
  return { verdict: 'HISTORICAL', ciIdentity: 'VERIFIED', technical: 'PASS', subjectSha256: pin.result, ci };
}
