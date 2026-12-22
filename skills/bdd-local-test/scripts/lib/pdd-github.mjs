import https from 'node:https';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { EvidenceError, localBytes, readCanonicalJson, requireEvidence as check, sha256 } from './pdd-input.mjs';

const sha = /^[a-f0-9]{40}$/;
const flags = ['ciPolicy', 'ciPolicySha256', 'ciRunId', 'ciAttempt', 'ciArtifactId'];

/** GitHub 數字 ID 僅接受正的安全整數，禁止把路徑或查詢字串插入 API。 */
function positive(value) {
  return Number.isSafeInteger(value) && value > 0;
}

/** 預先核准的來源與事後選定的執行分開傳入。部分參數不得退回本機核對。 */
export async function readCiSelection(args) {
  if (flags.every(key => args[key] === undefined)) return null;
  check(flags.every(key => typeof args[key] === 'string' && args[key]), 'missing-ci-input', 'BLOCKED');
  const ids = [args.ciRunId, args.ciAttempt, args.ciArtifactId];
  check(ids.every(id => /^[1-9]\d*$/.test(id) && positive(Number(id))), 'ci-id');
  const raw = await localBytes(args.ciPolicy);
  check(sha256(raw) === args.ciPolicySha256, 'ci-policy-digest');
  const policy = readCanonicalJson(raw.toString('utf8'));
  const { repository, repositoryId, branch, workflowPath, workflowId, workflowBlob } = policy;
  check(same(policy, { schema: 'bdd-pdd-github/v1', repository, repositoryId, branch,
    workflowPath, workflowId, workflowBlob, scopeSha256: args.scopeSha256 }), 'ci-policy');
  check(typeof repository === 'string' && /^[A-Za-z0-9-]+\/[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(repository) &&
    positive(repositoryId) && positive(workflowId) && typeof workflowBlob === 'string' && sha.test(workflowBlob) &&
    typeof workflowPath === 'string' && /^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(workflowPath) &&
    typeof branch === 'string' && /^[\w.-]+(?:\/[\w.-]+)*$/.test(branch) && !branch.includes('..'), 'ci-policy');
  const [runId, attempt, artifactId] = ids.map(Number);
  return { ...policy, runId, attempt, artifactId, commit: args.commit, run: args.run };
}

/** 固定 GitHub.com HTTPS 讀取來源。不接收本機 API 回應、代理位址或重新導向。 */
async function github(repository, endpoint) {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'bdd-pdd-sidecar',
    'X-GitHub-Api-Version': '2022-11-28' };
  if (process.env.PDD_GITHUB_TOKEN) headers.Authorization = 'Bearer ' + process.env.PDD_GITHUB_TOKEN;
  try {
    const url = 'https://api.github.com/repos/' + repository + '/' + endpoint;
    const response = await new Promise((resolve, reject) => {
      https.get(url, { headers, signal: AbortSignal.timeout(15000), rejectUnauthorized: true }, resolve)
        .on('error', reject);
    });
    if (response.statusCode !== 200) {
      response.destroy();
      throw new Error();
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > 8 * 1024 ** 2) throw new Error();
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new EvidenceError('github-unavailable', 'BLOCKED');
  }
}

/** 核對 GitHub 官方執行資料。拒絕 PR 合併提交、其他來源、舊 attempt 與未核准的可重用工作。 */
function checkRun(run, selection, tree) {
  const s = selection;
  check(run.id === s.runId && run.run_attempt === s.attempt && run.workflow_id === s.workflowId &&
    run.path === s.workflowPath && run.event === 'push' && run.head_branch === s.branch &&
    run.head_sha === s.commit && run.head_commit?.id === s.commit && run.head_commit.tree_id === tree &&
    [run.repository, run.head_repository].every(repo => repo?.id === s.repositoryId && repo.full_name === s.repository) &&
    same(run.referenced_workflows, []), 'github-run');
  check(run.status === 'completed' && ![null, 'timed_out', 'cancelled'].includes(run.conclusion), 'ci-incomplete', 'BLOCKED');
  check(run.conclusion === 'success', 'ci-failed');
}

/** 從原始位元組計算 Git 的 blob 物件識別，與來源樹比對。 */
function blobId(text) {
  return createHash('sha1').update('blob ' + Buffer.byteLength(text) + '\0').update(text).digest('hex');
}

/** 核對已審工作流程及每份受測來源。拒絕連結、額外編譯輸入與不完整樹。 */
function checkTree(result, selection, tree, files, inputs) {
  check(result.truncated === false && Array.isArray(result.tree), 'github-tree-incomplete', 'BLOCKED');
  check(result.sha === tree, 'github-tree');
  const entries = new Map(result.tree.map(entry => [entry.path, entry]));
  check(entries.size === result.tree.length, 'duplicate-tree-path');
  const expected = new Map(Object.keys(inputs).map(file => [file, blobId(files.get('sample/' + file))]));
  expected.set(selection.workflowPath, selection.workflowBlob);
  for (const [file, digest] of expected) {
    const entry = entries.get(file);
    check(entry?.type === 'blob' && ['100644', '100755'].includes(entry.mode) && entry.sha === digest, 'github-blob');
  }
  for (const entry of result.tree) {
    // 專案引用的 Pal.Annotations 必須來自固定工具，拒絕以提交內容或連結取代。
    check(!/(^|\/)\.pdd-kit(\/|$)/i.test(entry.path), 'github-vendored-tools');
    if (entry.type !== 'tree' && (/^(src|tests|probes)\//i.test(entry.path) ||
        /(^|\/)(global\.json|Directory\..+|NuGet\.Config|.+\.(props|targets|rsp))$/i.test(entry.path))) {
      check(expected.has(entry.path), 'github-extra-input');
    }
  }
}

/** 將受信任的 workflow 所記錄的乾淨 checkout 綁定到指定工作與提交。 */
function checkCheckout(selection, files, mask) {
  const s = selection;
  const receipt = readCanonicalJson(files.get('checkout.json'));
  const ref = 'refs/heads/' + s.branch;
  const { tree } = receipt;
  check(typeof tree === 'string' && sha.test(tree) && same(receipt, {
    schema: 'bdd-pdd-checkout/v1', repository: s.repository, repositoryId: s.repositoryId,
    workflowRef: s.repository + '/' + s.workflowPath + '@' + ref, workflowSha: s.commit,
    event: 'push', ref, runId: s.runId, attempt: s.attempt, commit: s.commit, tree,
    clean: true, expectedConfiguration: 'Release', platform: 'linux-x64', runner: 'github-hosted',
  }), 'ci-checkout');
  // 取證發生在建置前。另以已核對的 CI 原件確認實際比對的組建及來源檔。
  const sources = mask ? 'src/AreaDomain.cs src/AreaSpots.cs src/MaskRectangles.cs' :
    'src/CommonMinute.cs src/Schedule.cs src/ScheduleSpots.cs';
  const comparison = 'compared   ' + sources + '  as palcs reads them and as the Release build of src/' +
    (mask ? 'Mask' : 'Schedule') + '.csproj compiles them, with .NET SDK 10.0.405 ';
  check(files.get('logs/ci.log').split('\n').some(line => line.startsWith(comparison)), 'ci-build');
  return tree;
}

/** 比對原始 ZIP、不可重用的原件名及工作時間。原件 API 的 workflow_run 沒有 attempt 欄位。 */
function checkArtifact(artifact, selection, archive, attempt, files) {
  const s = selection;
  const origin = artifact.workflow_run;
  check(artifact.id === s.artifactId && artifact.name === 'pdd-' + s.runId + '-' + s.attempt + '-' + s.run &&
    origin?.id === s.runId && origin.repository_id === s.repositoryId && origin.head_repository_id === s.repositoryId &&
    origin.head_sha === s.commit && origin.head_branch === s.branch, 'github-artifact');
  check(artifact.digest && artifact.expired === false && Date.parse(artifact.expires_at) > Date.now(),
    'github-artifact-unavailable', 'BLOCKED');
  check(artifact.digest === archive.digest && artifact.size_in_bytes === archive.size, 'github-zip');
  const start = Date.parse(attempt.run_started_at);
  const created = Date.parse(artifact.created_at);
  const first = Date.parse(JSON.parse(files.get('logs/spec.json')).started);
  const last = Date.parse(JSON.parse(files.get('logs/gate-domain.json')).judged);
  // GitHub API 秒精度，原生紀錄毫秒精度。
  check(start <= first && last < created + 1000 && created <= Date.parse(attempt.updated_at), 'ci-time');
}

/** 只在選用模式取得 GitHub 現行資料。最後再比對最新 attempt，拒絕沿用重跑前的結果。 */
export async function verifyGitHub(selection, files, archive, inputs) {
  return verifyRun(selection, files, archive, inputs, false);
}

/** 遮罩試點另核對 Release 專案並保留 GitHub 建立時間，供事前授權核對。 */
export async function verifyMaskGitHub(selection, files, archive, inputs) {
  return verifyRun(selection, files, archive, inputs, true);
}

/** 兩個試點共用相同的來源、原件、時間及最新輪次查核。 */
async function verifyRun(s, files, archive, inputs, mask) {
  const tree = checkCheckout(s, files, mask);
  const endpoint = 'actions/runs/' + s.runId;
  const attempt = await github(s.repository, endpoint + '/attempts/' + s.attempt);
  checkRun(attempt, s, tree);
  const artifact = await github(s.repository, 'actions/artifacts/' + s.artifactId);
  checkArtifact(artifact, s, archive, attempt, files);
  checkTree(await github(s.repository, 'git/trees/' + tree + '?recursive=1'), s, tree, files, inputs);
  const current = await github(s.repository, endpoint);
  checkRun(current, s, tree);
  check(current.run_started_at === attempt.run_started_at, 'stale-attempt');
  if (mask) {
    check(Date.parse(current.created_at) <= Date.parse(current.run_started_at) &&
      current.updated_at === attempt.updated_at, 'github-time');
    return { tree, created: current.created_at, started: current.run_started_at, finished: current.updated_at,
      expires: artifact.expires_at };
  }
  return { repository: s.repository, repositoryId: s.repositoryId, workflowId: s.workflowId,
    workflowPath: s.workflowPath, workflowBlob: s.workflowBlob, branch: s.branch, runId: s.runId,
    attempt: s.attempt, artifactId: s.artifactId, artifactDigest: archive.digest, tree };
}
