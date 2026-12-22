import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { github } from './pdd-github-fixture.mjs';
import { buffer } from 'node:stream/consumers';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openZip, writeZip } from '../scripts/lib/zip-io.mjs';
import { analyzeRegressions } from '../scripts/lib/pdd-regression.mjs';
import { checkEvidence } from '../scripts/lib/pdd-evidence.mjs';
import { qualify } from '../scripts/lib/pdd-qualification.mjs';
import { reviewProof } from '../scripts/lib/pdd-review.mjs';

const source = fileURLToPath(new URL('../../../experiments/pdd-schedule/', import.meta.url));
const sample = path.join(source, '3b/sample.zip');
const commit = 'e57184dad5ecbc816e59e5ac10a494feafa9417f';
const scopeSha256 = 'fbc1f8aca1d055fabf8449902630a2af30aad0bdc93e2a2df2bb95427c08cac3';
const tree = '7'.repeat(40);
const policy = {
  schema: 'bdd-pdd-github/v1', repository: 'example/schedule', repositoryId: 314, branch: 'main',
  workflowId: 222, workflowPath: '.github/workflows/proof.yml', workflowBlob: 'a'.repeat(40), scopeSha256,
};
const checkout = {
  schema: 'bdd-pdd-checkout/v1', repository: policy.repository, repositoryId: policy.repositoryId,
  workflowRef: policy.repository + '/' + policy.workflowPath + '@refs/heads/main', workflowSha: commit,
  event: 'push', ref: 'refs/heads/main', runId: 12345678901, attempt: 2, commit, tree, clean: true,
  expectedConfiguration: 'Release', platform: 'linux-x64', runner: 'github-hosted',
};

/** 測試獨立計算原始檔摘要，避免沿用受測核對邏輯。 */
function hash(data) {
  return createHash('sha256').update(data).digest('hex');
}

/** 僅在測試模擬新的 checkout 與 GitHub 回應。3A 歷史原件不具 CI 身分。 */
async function fixture(t, change = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bdd-ci-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const ciPolicy = path.join(dir, 'policy.json');
  const evidence = path.join(dir, 'artifact.zip');
  const raw = JSON.stringify(policy, null, 2) + '\n';
  await fs.writeFile(ciPolicy, raw);
  const items = [];
  const zip = await openZip(sample);
  try {
    for (const entry of zip.entries) {
      items.push({ name: entry.name, data: await buffer(await entry.open()) });
    }
  } finally { await zip.close(); }
  const original = structuredClone(checkout);
  Object.assign(original, change);
  const data = Buffer.from(JSON.stringify(original, null, 2) + '\n');
  const sums = items.find(i => i.name === 'run1/SHA256SUMS');
  sums.data = Buffer.concat([sums.data, Buffer.from(hash(data) + '  ./checkout.json\n')]);
  items.push({ name: 'run1/checkout.json', data });
  await writeZip(evidence, items);
  const bytes = await fs.readFile(evidence);
  const args = { source, scope: path.join(source, '3b/scope.json'), scopeSha256, evidence, commit, run: 'run1',
    manifestSha256: hash(sums.data), ciPolicy, ciPolicySha256: hash(raw), ciRunId: '12345678901',
    ciAttempt: '2', ciArtifactId: '9876543210' };
  const repository = { id: policy.repositoryId, full_name: policy.repository };
  const run = { id: checkout.runId, run_attempt: 2, workflow_id: policy.workflowId, path: policy.workflowPath,
    event: 'push', status: 'completed', conclusion: 'success', head_branch: 'main', head_sha: commit,
    repository, head_repository: { ...repository }, head_commit: { id: commit, tree_id: tree },
    run_started_at: '2026-12-21T04:21:00Z', updated_at: '2026-12-21T04:35:00Z', referenced_workflows: [] };
  const artifact = { id: 9876543210, name: 'pdd-12345678901-2-run1', expired: false, size_in_bytes: bytes.length,
    digest: 'sha256:' + hash(bytes), created_at: '2026-12-21T04:33:12Z', expires_at: '2099-01-01T00:00:00Z',
    workflow_run: { id: run.id, repository_id: repository.id, head_repository_id: repository.id,
      head_branch: 'main', head_sha: commit } };
  const entries = [{ path: policy.workflowPath, type: 'blob', mode: '100644', sha: policy.workflowBlob }];
  for (const { name, data } of items.filter(i => i.name.startsWith('run1/sample/'))) {
    entries.push({ path: name.slice('run1/sample/'.length), type: 'blob', mode: '100644',
      sha: createHash('sha1').update('blob ' + data.length + '\0').update(data).digest('hex') });
  }
  return { args, run, attempt: structuredClone(run), artifact, git: { sha: tree, truncated: false, tree: entries } };
}

/** 使用原始 ZIP 建立試點 GitHub 回應，避免離線測試連線。 */
async function scheduleCi(t) {
  const args = {
    profile: '3c-1-ci', source, scope: path.join(source, '3c/ci/scope.json'),
    scopeSha256: '1bbf1fc8c531bcf78bdedd3d8d96de9a0b8d079b1ea89e15ac7ad165063f7fbe',
    ciPolicy: path.join(source, '3c/ci/policy.json'),
    ciPolicySha256: 'ccc8562772d896583f7ad1ce85cc287d0308c3ae0679d763ab2553cdab015815',
    evidence: path.join(source, '3c/ci/run-50758674050-1.zip'), run: 'run1',
    manifestSha256: 'dff81b66b91dc707fe33bc1e0b91d8f9c3dfb2b56830d583a2d6693a020b1383',
    commit: 'a40b2dd836799cea38cbff9230935d346b7d25b9',
    ciRunId: '50758674050', ciAttempt: '1', ciArtifactId: '17420115265',
  };
  const approved = JSON.parse(await fs.readFile(args.ciPolicy, 'utf8'));
  const revision = 'ed325dc4f82bab2f613d19307b70022b7ba3e941';
  const repository = { id: approved.repositoryId, full_name: approved.repository };
  const run = { id: Number(args.ciRunId), run_attempt: 1, workflow_id: approved.workflowId, path: approved.workflowPath,
    event: 'push', status: 'completed', conclusion: 'success', head_branch: approved.branch, head_sha: args.commit,
    repository, head_repository: repository, head_commit: { id: args.commit, tree_id: revision },
    run_started_at: '2026-12-21T08:17:00Z', updated_at: '2026-12-21T08:21:00Z', referenced_workflows: [] };
  const artifact = { id: Number(args.ciArtifactId), name: 'pdd-50758674050-1-run1', expired: false, size_in_bytes: 42652,
    digest: 'sha256:33d82f1ca45a9bb307df45cf22f120a338dc508b156e66b7861e8a12970ee4b6',
    created_at: '2026-12-21T08:20:06Z', expires_at: '2099-01-01T00:00:00Z',
    workflow_run: { id: run.id, repository_id: repository.id, head_repository_id: repository.id,
      head_branch: approved.branch, head_sha: args.commit } };
  const entries = [{ path: approved.workflowPath, type: 'blob', mode: '100644', sha: approved.workflowBlob }];
  const zip = await openZip(args.evidence);
  try {
    for (const entry of zip.entries.filter(e => e.name.startsWith('run1/sample/'))) {
      const data = await buffer(await entry.open());
      entries.push({ path: entry.name.slice(12), type: 'blob', mode: '100644',
        sha: createHash('sha1').update('blob ' + data.length + '\0').update(data).digest('hex') });
    }
  } finally { await zip.close(); }
  const f = { run, attempt: structuredClone(run), artifact, git: { sha: revision, truncated: false, tree: entries } };
  const calls = github(t, f, approved.repository, args, revision);
  return { args, calls, artifact, run, entries };
}

test('3C-1 固定原始 ZIP，模擬 GitHub 回應，身分與技術條件必須同時成立', async t => {
  const { args, calls, artifact, run, entries } = await scheduleCi(t);
  const result = await qualify(args);
  assert.equal(result.verdict, 'PASS', result.reason);
  assert.equal(result.mode, 'simulation');
  assert.equal(result.ciIdentity, 'VERIFIED');
  assert.equal(result.grantsProof, false);
  assert.equal(result.files.length, 34);
  assert.equal(result.ci.artifactDigest, artifact.digest);
  assert.equal(calls.length, 4);
  const mismatch = await qualify({ ...args, commit: '0'.repeat(40) });
  assert.equal(mismatch.reason, 'commit');
  assert.equal(mismatch.ciIdentity, 'UNVERIFIED');
  assert.equal(calls.length, 4);
  for (const [target, key, value, reason] of [
    [artifact, 'expired', true, 'github-artifact-unavailable'],
    [artifact, 'digest', 'sha256:' + '0'.repeat(64), 'github-zip'],
    [entries.find(e => e.path === '3b/run-ci.sh'), 'sha', '0'.repeat(40), 'github-blob'],
    [run, 'run_attempt', 2, 'github-run'],
  ]) {
    const saved = target[key];
    target[key] = value;
    const invalid = await qualify(args);
    target[key] = saved;
    assert.equal(invalid.reason, reason);
    assert.equal(invalid.ciIdentity, 'UNVERIFIED');
    assert.equal(invalid.grantsProof, false);
    assert.equal(invalid.verdict, key === 'expired' ? 'BLOCKED' : 'REJECTED');
  }
});

/** 在隔離副本中修改單一核准文件，另算摘要以測試語意檢查。 */
async function editReview(root, name, change) {
  const file = path.join(root, name + '.json');
  const data = JSON.parse(await fs.readFile(file, 'utf8'));
  change(data);
  const text = JSON.stringify(data, null, 2) + '\n';
  await fs.writeFile(file, text);
  return createHash('sha256').update(text).digest('hex');
}

test('3C-2 重算同份原件、分離兩種審核及輪次，還原後仍禁止授予', async t => {
  const { args, run } = await scheduleCi(t);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'review-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const original = path.join(source, '3c/review');
  const reviewDir = path.join(dir, 'review');
  // 模擬外層證據封存。只還原本測試明列的固定檔名，不重建內層 ZIP。
  const entries = [];
  for (const name of ['applicability', 'approved-plan', 'dispatch', 'scope-review', 'result', 'proof-review']) {
    entries.push({ name: name + '.json', data: await fs.readFile(path.join(original, name + '.json')) });
  }
  for (const key of ['evidence', 'scope', 'ciPolicy']) {
    entries.push({ name: path.basename(args[key]), data: await fs.readFile(args[key]) });
    args[key] = path.join(reviewDir, path.basename(args[key]));
  }
  const archive = path.join(dir, 'outer.zip');
  await writeZip(archive, entries);
  await fs.mkdir(reviewDir);
  const zip = await openZip(archive);
  try {
    for (const { name, data } of entries) {
      const restored = await buffer(await zip.entries.find(e => e.name === name).open());
      assert.deepEqual(restored, data);
      await fs.writeFile(path.join(reviewDir, name), restored);
    }
  } finally { await zip.close(); }
  const request = { ...args, profile: undefined, reviewDir, stage: 'verify',
    dispatchSha256: '9baeb7dab5dde1ca0b6e157ca848a7c603fec4eea3bbfed6c6bb9cdd641452fe',
    proofSha256: '9f9ff46a9fff6cc9d8c5e270e8fbc71148959279edb9f37176719e93031f82b0' };
  const pending = await reviewProof({ ...request, stage: 'prepare', proofSha256: undefined });
  assert.equal(pending.verdict, 'PENDING', pending.reason);
  assert.equal(pending.grantsProof, false);
  const pass = await reviewProof(request);
  assert.equal(pass.verdict, 'PASS', pass.reason);
  assert.deepEqual(pass.result, pending.result);
  assert.equal(pass.result.bddAttempt, 2);
  assert.equal(pass.result.ci.attempt, 1);
  assert.equal(pass.productApproved, false);
  assert.equal(pass.grantsProof, false);
  assert.equal(pass.ciIdentity, 'VERIFIED');
  for (const [patch, reason] of [
    [{ proofSha256: undefined }, 'missing-proof'], [{ dispatchSha256: undefined }, 'missing-dispatch'],
    [{ proofSha256: '0'.repeat(64) }, 'proof-review.json'], [{ dispatchSha256: '0'.repeat(64) }, 'dispatch.json'],
    [{ commit: '0'.repeat(40) }, 'commit'], [{ ciAttempt: '2' }, 'ci-checkout'],
  ]) {
    const rejected = await reviewProof({ ...request, ...patch });
    assert.equal(rejected.reason, reason);
    assert.equal(rejected.grantsProof, false);
  }
  run.run_attempt++;
  assert.equal((await reviewProof(request)).reason, 'github-run');
  run.run_attempt--;
  for (const [name, change, reason] of [
    ['dispatch', d => d.reviewer = d.author, 'independence'],
    ['dispatch', d => d.reviewer = d.worker, 'independence'],
    ['dispatch', d => d.owner = d.reviewer, 'independence'],
    ['dispatch', d => d.active = false, 'authority'],
    ['dispatch', d => d.approvedAt = '2026-12-21T09:00:00Z', 'approval-time'],
    ['dispatch', d => d.assumptionsAccepted = false, 'authority'],
    ['dispatch', d => d.bddAttempt++, 'result.json'],
    ['dispatch', d => d.scopeAttempt++, 'execution-scope'],
    ['applicability', a => a.excludes = [], 'applicability.json'],
    ['approved-plan', p => p.groups[0].revision.head = '0'.repeat(40), 'approved-plan.json'],
    ['scope-review', r => r.gate = 'pdd-proof', 'scope-review.json'],
    ['result', r => r.ci.artifactId++, 'result.json'],
    ['proof-review', r => r.reviewer = 'sample-author', 'reviewer'],
    ['proof-review', r => r.gate = 'execution-scope', 'pdd-proof'],
    ['proof-review', r => r.subjectSha256 = '0'.repeat(64), 'pdd-proof'],
    ['proof-review', r => r.attempt++, 'pdd-proof'],
    ['proof-review', r => r.checks.pop(), 'pdd-proof'],
    ['proof-review', r => r.checks.push({ ...r.checks[0], item: 'extra' }), 'pdd-proof'],
    ['proof-review', r => r.checks[1] = r.checks[0], 'pdd-proof'],
    ['proof-review', r => r.checks[0].status = 'FAIL', 'pdd-proof'],
  ]) {
    const digest = await editReview(reviewDir, name, change);
    const patch = name === 'dispatch' ? { dispatchSha256: digest } : name === 'proof-review' ? { proofSha256: digest } : {};
    const result = await reviewProof({ ...request, ...patch });
    assert.equal(result.reason, reason, String(change));
    assert.equal(result.verdict, 'REJECTED');
    assert.equal(result.grantsProof, false);
    await fs.copyFile(path.join(original, name + '.json'), path.join(reviewDir, name + '.json'));
  }
  for (const status of ['FAIL', 'BLOCKED']) {
    const proofSha256 = await editReview(reviewDir, 'proof-review', r => {
      r.verdict = status;
      r.checks[0].status = status;
      r.checks[0].findingIds = ['F1'];
      r.reviewFailures = [{ findingId: 'F1', gate: r.gate, item: r.checks[0].item, status, kind: 'artifact',
        basis: '提交身分', expected: '核准提交', actual: '待確認', reason: '版本疑義', fix: '重新核對',
        artifactEvidence: 'result.json', evidenceGap: '提交身分', codeEvidence: null }];
    });
    const denied = await reviewProof({ ...request, proofSha256 });
    assert.equal(denied.verdict, status, denied.reason);
    assert.equal(denied.grantsProof, false);
  }
  await fs.unlink(path.join(reviewDir, 'proof-review.json'));
  assert.equal((await reviewProof(request)).verdict, 'BLOCKED');
});

test('4D 僅在本次完成 GitHub 核對時保留來源身分，不授權執行或證明', async t => {
  const f = await fixture(t);
  const calls = github(t, f);
  const dir = fileURLToPath(new URL('../../bdd-scenario-audit/evals/fixtures/schedule/', import.meta.url));
  const result = await analyzeRegressions([f.args], dir);
  assert.equal(result.verdict, 'ANALYZED', result.reason);
  assert.equal(result.sources[0].ciIdentity, 'VERIFIED');
  assert.equal(result.sources[0].ci.artifactId, f.artifact.id);
  assert.equal(result.sources[0].ciPolicySha256, f.args.ciPolicySha256);
  assert.equal(result.grantsProof, false);
  assert.equal(result.executionApproved, false);
  assert.equal(result.findings.length, 3);
  assert.ok(calls.includes('actions/artifacts/9876543210'));
});

test('選用 GitHub 核對需綁定工作、attempt、原始 ZIP 和受測樹，仍禁止提升等級', async t => {
  const f = await fixture(t);
  const calls = github(t, f);
  const result = await checkEvidence(f.args);
  assert.equal(result.verdict, 'MATCHED', result.reason);
  assert.equal(result.ciIdentity, 'VERIFIED');
  assert.equal(result.grantsProof, false);
  assert.equal(result.ci.artifactId, f.artifact.id);
  assert.equal(result.ci.attempt, 2);
  assert.equal(result.ci.tree, tree);
  assert.equal(result.gates.spec.status, 'fail');
  assert(result.files.includes('run1/checkout.json'));
  assert(calls.includes('actions/runs/12345678901/attempts/2'));
  assert(calls.includes('actions/artifacts/9876543210'));
  assert(calls.includes('git/trees/' + tree + '?recursive=1'));
  assert(calls.includes('actions/runs/12345678901'));
});

test('沒有選用時不可聯網，有缺項時不可降為本機成功', async t => {
  const f = await fixture(t);
  const calls = github(t, f);
  const { ciPolicy, ciPolicySha256, ciRunId, ciAttempt, ciArtifactId, ...local } = f.args;
  assert.equal((await checkEvidence(local)).ciIdentity, 'UNVERIFIED');
  for (const key of ['ciPolicy', 'ciPolicySha256', 'ciRunId', 'ciAttempt', 'ciArtifactId']) {
    const args = { ...f.args, [key]: undefined };
    assert.equal((await checkEvidence(args)).verdict, 'BLOCKED', key);
  }
  assert.equal((await checkEvidence({ ...f.args, ciPolicySha256: 'f'.repeat(64) })).verdict, 'REJECTED');
  assert.equal((await checkEvidence({ ...f.args, ciRunId: '1?token=2' })).verdict, 'REJECTED');
  assert.equal((await checkEvidence({ ...f.args, evidence: path.dirname(f.args.evidence) })).verdict, 'BLOCKED');
  assert.equal((await checkEvidence({ ...f.args, evidence: sample,
    manifestSha256: '5bab3858f0c5b404a994de8b552fbebc6317b7e60f39f933140d7331a689b36f' })).verdict, 'BLOCKED');
  assert.deepEqual(calls, []);
});

test('外部規則不可任選主機、放寬核准範圍或把工作識別捨入', async t => {
  const f = await fixture(t);
  const calls = github(t, f);
  for (const edit of [{ repository: 'https://example.invalid/x' }, { api: 'https://example.invalid/' },
    { scopeSha256: '0'.repeat(64) }, { workflowId: Number.MAX_SAFE_INTEGER + 1 },
    { workflowBlob: 'main' }, { workflowPath: '.github/workflows/../test.yml' }]) {
    const raw = JSON.stringify({ ...policy, ...edit }, null, 2) + '\n';
    await fs.writeFile(f.args.ciPolicy, raw);
    const result = await checkEvidence({ ...f.args, ciPolicySha256: hash(raw) });
    assert.equal(result.verdict, 'REJECTED');
  }
  assert.deepEqual(calls, []);
});

for (const [label, change] of [
  ['實際 checkout 錯版', { commit: '1'.repeat(40) }], ['髒工作區', { clean: false }],
  ['PR 合併提交', { event: 'pull_request', ref: 'refs/pull/1/merge' }],
  ['改用另一個工作流程', { workflowSha: 'b'.repeat(40) }], ['不同建置設定', { expectedConfiguration: 'Debug' }],
  ['自行宣告驗證成功', { ciIdentity: 'VERIFIED' }], ['前次執行', { attempt: 1 }],
]) {
  test(label, async t => {
    const f = await fixture(t, change);
    github(t, f);
    const result = await checkEvidence(f.args);
    assert.equal(result.verdict, 'REJECTED');
    assert.equal(result.ciIdentity, 'UNVERIFIED');
    assert.equal(result.grantsProof, false);
  });
}

test('即使本機證據內容正確也必須逐項比對 GitHub 的回應', async t => {
  const baseline = await fixture(t);
  const f = {};
  github(t, f);
  for (const [label, change, verdict = 'REJECTED'] of [
    ['來源倉庫', d => d.run.repository.id++],
    ['分支來源', d => d.attempt.head_repository.full_name = 'fork/schedule'],
    ['PR 事件', d => d.run.event = 'pull_request'],
    ['工作路徑', d => d.run.path = '.github/workflows/other.yml'],
    ['工作識別', d => d.attempt.workflow_id++],
    ['未核准的可重用工作', d => d.attempt.referenced_workflows = [{}]],
    ['同一工作已重跑', d => d.run.run_attempt++],
    ['未結束', d => d.run.status = 'in_progress', 'BLOCKED'],
    ['失敗', d => d.attempt.conclusion = 'failure'],
    ['逾時', d => d.attempt.conclusion = 'timed_out', 'BLOCKED'],
    ['提交改變', d => d.run.head_sha = 'b'.repeat(40)],
    ['來源樹改變', d => d.attempt.head_commit.tree_id = 'b'.repeat(40)],
    ['同名流程不同內容', d => d.git.tree[0].sha = 'c'.repeat(40)],
    ['截斷的樹', d => d.git.truncated = true, 'BLOCKED'],
    ['換掉來源', d => d.git.tree[1].sha = '1'.repeat(40)],
    ['夾帶編譯來源', d => d.git.tree.push({ path: 'src/Other.cs', mode: '100644', type: 'blob' })],
    ['夾帶驗證組件', d => d.git.tree.push({ path: '.pdd-kit/vendor/pal-csharp/src/Pal.Annotations/bin/Debug/net10.0/Pal.Annotations.dll',
      mode: '100644', type: 'blob' })],
    ['驗證工具目錄連結', d => d.git.tree.push({ path: '.pdd-kit', mode: '120000', type: 'blob' })],
    ['跨工作原件', d => d.artifact.workflow_run.id++],
    ['原件屬於另一個提交', d => d.artifact.workflow_run.head_sha = 'a'.repeat(40)],
    ['錯誤原件識別', d => d.artifact.id++],
    ['錯誤原件大小', d => d.artifact.size_in_bytes++],
    ['重用舊 attempt', d => d.artifact.name = 'pdd-12345678901-1-run1'],
    ['封存被替換', d => d.artifact.digest = 'sha256:' + '2'.repeat(64)],
    ['沒有摘要', d => delete d.artifact.digest, 'BLOCKED'],
    ['已過期', d => d.artifact.expired = true, 'BLOCKED'],
    ['舊證據', d => d.artifact.created_at = '2026-12-21T04:00:00Z'],
    ['證明早於本次工作', d => d.attempt.run_started_at = d.run.run_started_at = '2026-12-21T04:30:00Z'],
  ]) {
    Object.assign(f, structuredClone(baseline));
    change(f);
    const result = await checkEvidence(f.args);
    assert.equal(result.verdict, verdict, label);
    assert.equal(result.ciIdentity, 'UNVERIFIED');
    assert.equal(result.grantsProof, false);
  }
});

test('重新導向、缺權限、服務中斷均阻塞，不轉送權杖也不洩露回應', async t => {
  const f = await fixture(t);
  const calls = github(t, f);
  for (const code of [301, 403, 404, 429, 503]) {
    f.statusCode = code;
    const result = await checkEvidence(f.args);
    assert.equal(result.verdict, 'BLOCKED');
    assert(!JSON.stringify(result).includes('private-token'));
  }
  assert.equal(calls.length, 5);
});

test('連線錯誤僅提供固定診斷，不洩漏網路資訊', async t => {
  const f = await fixture(t);
  t.mock.method(https, 'get', () => { throw new Error('private-token'); });
  const result = await checkEvidence(f.args);
  assert.equal(result.verdict, 'BLOCKED');
  assert.equal(result.reason, 'github-unavailable');
  assert(!JSON.stringify(result).includes('private-token'));
});

test('CLI 不接受半套 CI 參數，也不採用證據隨附的 GitHub 回應', async t => {
  const { args } = await fixture(t);
  const cli = fileURLToPath(new URL('../scripts/pdd-evidence.mjs', import.meta.url));
  const flags = ['source', 'scope', 'scopeSha256', 'evidence', 'run', 'commit', 'manifestSha256', 'ciPolicy']
    .flatMap(key => ['--' + key.replace(/[A-Z]/g, c => '-' + c.toLowerCase()), args[key]]);
  const result = spawnSync(process.execPath, [cli, ...flags], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.equal(JSON.parse(result.stdout).reason, 'missing-ci-input');
});

test('以實際 Git 提交產生 checkout 紀錄，拒絕錯版、暫存變更、忽略檔及隱藏異動', async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'bdd-checkout-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true, maxRetries: 3 }));
  // 只對測試建立的 Git 專案執行固定命令。
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  await fs.writeFile(path.join(cwd, '.gitignore'), 'ignored.txt\n');
  await fs.writeFile(path.join(cwd, 'Schedule.cs'), 'original');
  git('add', '.gitignore', 'Schedule.cs');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'test');
  const head = git('rev-parse', 'HEAD');
  const env = { ...process.env, GITHUB_REPOSITORY: policy.repository, GITHUB_REPOSITORY_ID: '314',
    GITHUB_WORKFLOW_REF: checkout.workflowRef, GITHUB_WORKFLOW_SHA: head, GITHUB_EVENT_NAME: 'push',
    GITHUB_REF: checkout.ref, GITHUB_RUN_ID: String(checkout.runId), GITHUB_RUN_ATTEMPT: '2', GITHUB_SHA: head,
    RUNNER_ENVIRONMENT: 'github-hosted', RUNNER_OS: 'Linux', RUNNER_ARCH: 'X64', GITHUB_ACTIONS: 'true',
    PDD_BUILD_CONFIGURATION: 'Release' };
  const script = path.join(source, '3b/capture-checkout.mjs');
  const capture = overrides => spawnSync(process.execPath, [script], { cwd, env: { ...env, ...overrides }, encoding: 'utf8' });
  const clean = capture();
  assert.equal(clean.status, 0, clean.stderr);
  assert.deepEqual(JSON.parse(clean.stdout), { ...checkout, commit: head, workflowSha: head, tree: git('rev-parse', 'HEAD^{tree}') });
  for (const overrides of [{ PDD_BUILD_CONFIGURATION: 'Debug' }, { PDD_BUILD_CONFIGURATION: '' },
    { GITHUB_SHA: commit }, { GITHUB_EVENT_NAME: 'pull_request' },
    { GITHUB_WORKFLOW_SHA: commit }, { RUNNER_ENVIRONMENT: 'self-hosted' }]) {
    assert.equal(capture(overrides).status, 1);
  }
  await fs.writeFile(path.join(cwd, 'ignored.txt'), 'ignored');
  assert.equal(capture().status, 1);
  await fs.unlink(path.join(cwd, 'ignored.txt'));
  git('update-index', '--assume-unchanged', 'Schedule.cs');
  await fs.writeFile(path.join(cwd, 'Schedule.cs'), 'changed');
  assert.equal(capture().status, 1);
  git('update-index', '--no-assume-unchanged', 'Schedule.cs');
  assert.equal(capture().status, 1);
  git('add', 'Schedule.cs');
  assert.equal(capture().status, 1);
});
