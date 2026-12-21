import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openZip, writeZip } from '../scripts/lib/zip-io.mjs';
import { checkEvidence } from '../scripts/lib/pdd-evidence.mjs';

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

/** 只攔截網路邊界，測試 CLI 使用的核對器沒有接受本機回應或改寫主機的參數。 */
function github(t, f) {
  const calls = [];
  const base = '/repos/example/schedule/';
  t.mock.method(https, 'get', (url, options, callback) => {
    const key = String(url).replace('https://api.github.com' + base, '');
    calls.push(key);
    const replies = {
      'actions/runs/12345678901': f.run,
      'actions/runs/12345678901/attempts/2': f.attempt,
      'actions/artifacts/9876543210': f.artifact,
      ['git/trees/' + tree + '?recursive=1']: f.git,
    };
    const req = new EventEmitter();
    queueMicrotask(() => {
      const value = replies[key];
      const res = Readable.from([Buffer.from(JSON.stringify(value ?? { detail: 'private-token' }))]);
      res.statusCode = f.statusCode ?? (value ? 200 : 404);
      callback(res);
    });
    return req;
  });
  return calls;
}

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
