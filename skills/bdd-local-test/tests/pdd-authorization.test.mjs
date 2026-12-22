import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { buffer } from 'node:stream/consumers';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { openZip, writeZip } from '../scripts/lib/zip-io.mjs';
import { sha256 } from '../scripts/lib/pdd-input.mjs';
import { maskTarget } from '../scripts/lib/pdd-mask.mjs';
import { reviewMask } from '../scripts/lib/pdd-authorization.mjs';
import { github } from './pdd-github-fixture.mjs';

const base = fileURLToPath(new URL('../../../experiments/pdd-mask/', import.meta.url));
const json = obj => JSON.stringify(obj, null, 2) + '\n';
const read = async (dir, name) => JSON.parse(await fs.readFile(path.join(dir, name), 'utf8'));
const now = Date.parse('2026-12-21T10:00:00Z');

/** 複製公開原件，僅合成正式流程測試所需的新提交、checkout 及對應清單。 */
async function fixture(t, variant = 'v2', synthetic = true) {
  t.mock.method(Date, 'now', () => now);
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'mask-auth-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, 'evidence');
  await fs.cp(path.join(base, variant), root, { recursive: true });
  const history = await read(root, 'result.json');
  const { ci } = history;
  const commit = synthetic ? 'a'.repeat(40) : history.revision.head;
  const original = path.join(root, 'original.zip');
  const zip = await openZip(original);
  const files = new Map();
  try {
    for (const e of zip.entries) files.set(e.name.slice(5), await buffer(await e.open()));
  } finally { await zip.close(); }
  if (synthetic) {
    const checkout = JSON.parse(files.get('checkout.json'));
    files.set('checkout.json', Buffer.from(json({ ...checkout, commit, workflowSha: commit })));
    files.set('SHA256SUMS', Buffer.from([...files.keys()].filter(k => k !== 'SHA256SUMS').sort()
      .map(k => sha256(files.get(k)) + '  ./' + k + '\n').join('')));
    await fs.unlink(original);
    await writeZip(original, [...files].map(([name, data]) => ({ name: 'run1/' + name, data })));
  }
  const bytes = await fs.readFile(original);
  const selection = { runId: ci.runId, artifactId: ci.artifactId, attempt: 1,
    manifestSha256: sha256(files.get('SHA256SUMS')), digest: 'sha256:' + sha256(bytes) };
  const repository = { id: maskTarget.repositoryId, full_name: maskTarget.project };
  const run = { id: ci.runId, run_attempt: 1, workflow_id: ci.workflowId, path: maskTarget.workflow,
    event: 'push', head_branch: maskTarget.branch, head_sha: commit, head_commit: { id: commit, tree_id: ci.tree },
    repository, head_repository: repository, referenced_workflows: [], status: 'completed', conclusion: 'success',
    created_at: ci.started, run_started_at: ci.started, updated_at: ci.finished };
  const artifact = { id: ci.artifactId, name: 'pdd-' + ci.runId + '-1-run1', expired: false, size_in_bytes: bytes.length,
    digest: selection.digest, created_at: ci.finished, expires_at: ci.expires,
    workflow_run: { id: ci.runId, repository_id: repository.id, head_repository_id: repository.id,
      head_sha: commit, head_branch: maskTarget.branch } };
  const tree = [{ path: maskTarget.workflow, sha: ci.workflowBlob, mode: '100644', type: 'blob' }];
  for (const [key, data] of files) if (key.startsWith('sample/')) {
    tree.push({ path: key.slice(7), type: 'blob', mode: '100644',
      sha: createHash('sha1').update('blob ' + data.length + '\0').update(data).digest('hex') });
  }
  const f = { run, attempt: structuredClone(run), artifact, git: { sha: ci.tree, truncated: false, tree } };
  const calls = github(t, f, maskTarget.project, { ciRunId: ci.runId, ciAttempt: 1, ciArtifactId: ci.artifactId }, ci.tree);
  if (!synthetic) return { root, calls, f };
  const scope = { schema: 'mask-scope/v1', ...maskTarget, bddAttempt: 2, ciAttempt: 1, scopeAttempt: 1, commit, tree: ci.tree, workflowBlob: ci.workflowBlob, variant };
  const plan = await read(root, 'approved-plan.json');
  const group = plan.groups[0];
  group.revision.head = commit;
  plan.runId = 'formal-test';
  const keys = {};
  const principals = { author: 'developer', worker: 'runner' };
  for (const role of ['owner', 'scopeReviewer', 'proofReviewer', 'registrar']) {
    const pair = generateKeyPairSync('ed25519');
    keys[role] = pair.privateKey;
    principals[role] = { id: role.toLowerCase(), active: true,
      publicKey: Buffer.from(pair.publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex') };
  }
  /** 使用測試程序內的一次性金鑰，永不寫入私人金鑰。 */
  async function save(name, data, role) {
    const raw = json(data);
    await fs.writeFile(path.join(root, name), raw);
    if (role) await fs.writeFile(path.join(root, name + '.sig'),
      sign(null, Buffer.from('bdd-mask/v1\0' + name + '\0' + raw), keys[role]));
    return sha256(raw);
  }
  const scopeReview = await read(root, 'scope-review.json');
  const proof = await read(root, 'proof-review.json');
  for (const r of [scopeReview, proof]) Object.assign(r, { runId: plan.runId, revision: group.revision });
  scopeReview.reviewer = principals.scopeReviewer.id;
  proof.reviewer = principals.proofReviewer.id;
  const state = { schema: 'mask-registry/v1', active: true, principals, asOf: '2026-12-21T09:59:00.000Z',
    expiresAt: '2026-12-21T10:05:00.000Z', selection: null, proof: null };
  const permit = { schema: 'mask-permit/v1', registeredAt: '2026-12-21T09:01:00.000Z' };
  const auth = { schema: 'mask-authorization/v1', runId: plan.runId, groupId: group.groupId,
    bddAttempt: 2, scopeAttempt: 1, ciAttempt: 1, approvedAt: '2026-12-21T09:00:00.000Z',
    expiresAt: '2026-12-21T11:00:00.000Z', owner: principals.owner.id, principalsSha256: sha256(json(principals)),
    assumptionsAccepted: true, independenceChecked: true, grantsProof: false };
  /** 依照角色順序分別固定計畫、範圍回執、核准與簽收。 */
  async function register() {
    auth.scopeSha256 = await save('scope.json', scope);
    plan.selections[0].sha256 = auth.scopeSha256;
    group.engineeringChecks[0].evidence = 'scope.json#sha256=' + auth.scopeSha256;
    auth.approvedPlanSha256 = await save('approved-plan.json', plan);
    scopeReview.subjectSha256 = auth.approvedPlanSha256;
    auth.scopeReceiptSha256 = await save('scope-review.json', scopeReview, 'scopeReviewer');
    permit.authorizationSha256 = await save('authorization.json', auth, 'owner');
    state.permitSha256 = await save('permit.json', permit, 'registrar');
  }
  await register();
  const registry = path.join(temp, 'registry.json');
  /** 摘要由測試中的外部派工方固定，驗收端不得自行計算。 */
  async function runStage(stage, patch = {}) {
    await fs.writeFile(registry, json(state));
    const result = await reviewMask({ stage, reviewDir: root, registry, registrySha256: sha256(json(state)), ...patch });
    assert.equal(result.grantsProof, false);
    assert.equal(result.productApproved, false);
    return result;
  }
  /** 保存目前有效輪次，舊版保留在各自編號的回執檔案中。 */
  async function record(role = 'proofReviewer') {
    state.proof = { attempt: proof.attempt, registeredAt: '2026-12-21T09:40:00.000Z',
      sha256: await save('proof-' + proof.attempt + '.json', proof, role) };
  }
  return { root, selection, f, calls, principals, plan, scope, scopeReview, auth, state, permit, proof,
    register, save, runStage, record };
}

for (const variant of ['v1', 'v2']) test('遮罩 ' + variant + ' 實際 ZIP 及舊回執僅供歷史重驗', async t => {
  const { root, calls, f } = await fixture(t, variant, false);
  const args = { stage: 'history', variant, reviewDir: root };
  const old = await reviewMask(args);
  assert.equal(old.verdict, 'HISTORICAL', old.reason);
  assert.equal(old.ciIdentity, 'VERIFIED');
  assert.equal(old.grantsProof, false);
  assert.equal(old.productApproved, false);
  assert.equal(calls.length, 4);
  assert.equal((await reviewMask({ ...args, stage: 'verify', variant: undefined })).verdict, 'BLOCKED');
  assert.equal((await reviewMask({ ...args, registry: 'other' })).reason, 'mixed-input');
  f.run.run_attempt++;
  assert.equal((await reviewMask(args)).reason, 'github-run');
  const original = path.join(root, 'original.zip');
  const raw = await fs.readFile(original);
  const zip = await openZip(original);
  const entries = [];
  try {
    for (const e of zip.entries) entries.push({ name: e.name, data: await buffer(await e.open()) });
  } finally { await zip.close(); }
  await fs.unlink(original);
  await writeZip(original, [...entries, { name: 'run1/extra.txt', data: Buffer.from('unexpected') }]);
  assert.equal((await reviewMask(args)).reason, 'artifact-set');
  await fs.writeFile(original, raw);
  await fs.appendFile(path.join(root, 'proof-review.json'), ' ');
  assert.equal((await reviewMask(args)).reason, 'proof-review.json');
});

test('事前簽收與獨審正例、舊版留存、不同輪次、角色冒用與撤銷', async t => {
  const x = await fixture(t);
  const { runStage, state, proof, record, save, calls } = x;
  assert.equal((await runStage('authorize')).verdict, 'AUTHORIZED');
  assert.equal(calls.length, 0);
  state.selection = x.selection;
  const prepared = await runStage('prepare');
  assert.equal(prepared.verdict, 'PENDING', prepared.reason);
  assert.equal(prepared.result.bddAttempt, 2);
  assert.equal(prepared.result.ci.attempt, 1);
  assert.equal(await save('result.json', prepared.result), prepared.subjectSha256);
  assert.equal((await runStage('verify')).verdict, 'BLOCKED');
  proof.subjectSha256 = prepared.subjectSha256;
  await record();
  assert.equal((await runStage('verify')).verdict, 'PASS');
  assert.equal((await runStage('prepare')).reason, 'existing-proof');
  const old = sha256(json(state));
  proof.attempt = 2;
  await record();
  assert.equal((await runStage('verify')).proofAttempt, 2);
  assert.equal((await runStage('verify', { registrySha256: old })).verdict, 'REJECTED');
  await record('owner');
  assert.equal((await runStage('verify')).reason, 'signature-proof-2.json');
  proof.reviewer = 'developer';
  await record();
  assert.equal((await runStage('verify')).reason, 'reviewer');
  proof.reviewer = 'proofreviewer';
  proof.checks.pop();
  await record();
  assert.equal((await runStage('verify')).reason, 'pdd-proof');
  state.active = false;
  assert.equal((await runStage('verify')).reason, 'revoked');
});

test('核准前拒絕名冊過期、共用身分或金鑰、事後竄改與擴張範圍', async t => {
  const x = await fixture(t);
  const { state, principals, runStage, auth, register, scope, root } = x;
  for (const [object, key, value, reason] of [
    [state, 'expiresAt', '2026-12-21T10:00:00.000Z', 'stale-registry'],
    [principals, 'author', principals.proofReviewer.id, 'independence'],
    [principals.owner, 'publicKey', principals.registrar.publicKey, 'independence'],
    [principals.scopeReviewer, 'active', false, 'principal'],
    [state, 'permitSha256', '0'.repeat(64), 'digest-permit.json'],
  ]) {
    const old = object[key];
    object[key] = value;
    assert.equal((await runStage('authorize')).reason, reason);
    object[key] = old;
  }
  for (const name of ['permit.json.sig', 'authorization.json.sig', 'scope-review.json.sig']) {
    await fs.writeFile(path.join(root, name), Buffer.alloc(64));
    assert.equal((await runStage('authorize')).verdict, 'REJECTED');
    await register();
  }
  auth.assumptionsAccepted = false;
  await register();
  assert.equal((await runStage('authorize')).reason, 'authorization');
  auth.assumptionsAccepted = true;
  scope.expected = '所有機密都已遮罩';
  await register();
  assert.equal((await runStage('authorize')).reason, 'scope');
  assert.equal(x.calls.length, 0);
});

test('正式流程拒絕事後簽收、錯誤輪次、ZIP 置換與失效的 CI 原件', async t => {
  const x = await fixture(t);
  x.state.selection = x.selection;
  x.permit.registeredAt = new Date(x.f.run.created_at).toISOString();
  await x.register();
  assert.equal((await x.runStage('prepare')).reason, 'late-authorization');
  x.selection.attempt++;
  assert.equal((await x.runStage('prepare')).reason, 'selection');
  x.selection.attempt--;
  x.f.artifact.expired = true;
  assert.equal((await x.runStage('prepare')).reason, 'github-artifact-unavailable');
  x.selection.digest = 'sha256:' + '0'.repeat(64);
  assert.equal((await x.runStage('prepare')).reason, 'mask-zip');
});

test('有效失敗回執保留判定、同輪不覆寫且更換主體需獨審', async t => {
  const x = await fixture(t);
  const ledgerDir = path.join(path.dirname(x.root), 'store');
  await fs.mkdir(ledgerDir);
  x.state.selection = x.selection;
  const prepared = await x.runStage('prepare');
  await x.save('result.json', prepared.result);
  x.proof.subjectSha256 = prepared.subjectSha256;
  for (const status of ['FAIL', 'BLOCKED']) {
    x.proof.verdict = status;
    x.proof.checks[0].status = status;
    x.proof.checks[0].findingIds = ['F1'];
    x.proof.reviewFailures = [{ findingId: 'F1', gate: x.proof.gate, item: x.proof.checks[0].item, status,
      kind: 'artifact', basis: '提交', expected: '已核准', actual: '待確認', reason: '版本疑義', fix: '重新核對',
      artifactEvidence: 'result.json', evidenceGap: '身分', codeEvidence: null }];
    await x.record();
    const first = await x.runStage('verify', { ledgerDir });
    assert.equal(first.verdict, status, first.reason);
    const saved = path.join(ledgerDir, first.ledgerFile);
    const bytes = await fs.readFile(saved);
    assert.equal(sha256(bytes), first.ledgerSha256);
    assert.equal((await x.runStage('verify', { ledgerDir })).ledgerSha256, first.ledgerSha256);
    x.proof.reviewFailures[0].reason = '不同資料';
    await x.record();
    assert.equal((await x.runStage('verify', { ledgerDir })).reason, 'receipt-conflict');
    assert.deepEqual(await fs.readFile(saved), bytes);
    x.proof.attempt++;
  }
  assert.equal((await fs.readdir(ledgerDir)).length, 2);
  await fs.appendFile(path.join(x.root, 'result.json'), ' ');
  assert.equal((await x.runStage('verify')).reason, 'result.json');
});

test('歷史提交、跨 BDD 輪次與不符合核准項的派工禁止進入正式流程', async t => {
  const x = await fixture(t);
  const commit = x.scope.commit;
  x.scope.commit = '23605fc53d4c5bd4cd632c666fe563f288491f50';
  await x.register();
  assert.equal((await x.runStage('authorize')).reason, 'historical-commit');
  x.scope.commit = commit;
  x.auth.bddAttempt++;
  await x.register();
  assert.equal((await x.runStage('authorize')).reason, 'scope');
  x.auth.bddAttempt--;
  x.plan.groups[0].engineeringChecks[0].id = 'OTHER';
  await x.register();
  assert.equal((await x.runStage('authorize')).reason, 'plan');
  assert.equal(x.calls.length, 0);
});

test('讀取派工期間授權先於名冊到期時，不得回傳執行許可', async t => {
  const x = await fixture(t);
  x.auth.expiresAt = new Date(now + 1).toISOString();
  await x.register();
  let reads = 0;
  Date.now.mock.mockImplementation(() => ++reads > 2 ? now + 1 : now);
  assert.equal((await x.runStage('authorize')).reason, 'expired');
  assert.equal(x.calls.length, 0);
});

test('即使同步更新原件清單、外部選取及 GitHub 摘要，也拒絕跨輪或矛盾報告', async t => {
  const x = await fixture(t);
  x.state.selection = x.selection;
  const original = path.join(x.root, 'original.zip');
  const zip = await openZip(original);
  const files = new Map();
  try {
    for (const e of zip.entries) files.set(e.name.slice(5), await buffer(await e.open()));
  } finally { await zip.close(); }
  for (const [key, change, reason] of [
    ['spec.json', r => r.check = 'custom', 'report-spec'],
    ['code.json', r => r.mutants[0].after = 'return true;', 'report-code'],
    ['gate-domain.json', g => g.thresholds.mutationScore = 0, 'report-domain'],
    ['gate-code.json', g => g.reports = ['/home/node/logs/spec.json'], 'report-code'],
    ['code.json', r => r.started = '2026-01-01T00:00:00.000Z', 'mutation-time'],
    ['domain.json', r => r.finished = '2026-01-01T00:00:00.000Z', 'mutation-time'],
    ['gate-spec.json', g => g.judged = '2026-12-21T11:00:00.000Z', 'mutation-time'],
    ['ci.log', 'trust account: unjustified', 'transcript'],
    ['report.log', 'ERROR: failed', 'transcript'],
    ['build.log', 'Build FAILED.', 'transcript'],
    ['il.log', 'unexpected callee', 'transcript'],
  ]) {
    const changed = new Map(files);
    const name = 'logs/' + key;
    if (typeof change === 'string') changed.set(name, Buffer.from(files.get(name) + change + '\n'));
    else {
      const data = JSON.parse(files.get(name));
      change(data);
      changed.set(name, Buffer.from(json(data)));
    }
    const manifest = [...changed.keys()].filter(k => k !== 'SHA256SUMS').sort()
      .map(k => sha256(changed.get(k)) + '  ./' + k + '\n').join('');
    changed.set('SHA256SUMS', Buffer.from(manifest));
    await fs.unlink(original);
    await writeZip(original, [...changed].map(([entry, data]) => ({ name: 'run1/' + entry, data })));
    const raw = await fs.readFile(original);
    x.selection.manifestSha256 = sha256(manifest);
    x.selection.digest = 'sha256:' + sha256(raw);
    Object.assign(x.f.artifact, { digest: x.selection.digest, size_in_bytes: raw.length });
    assert.equal((await x.runStage('prepare')).reason, reason, key);
  }
});
