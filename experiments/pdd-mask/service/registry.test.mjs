import { readPermit, requireRevocation } from './session.mjs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import { boot, challenge, checkSnapshot, digest, encode, principalsFor } from './registry.mjs';

/** 在隔離的記憶體建立和容器相同的服務，測試不保存私鑰。 */
function setup() {
  const roles = ['scopeReviewer', 'proofReviewer', 'owner', 'registrar'];
  const service = Object.fromEntries(roles.map(role => [role, boot(role)]));
  const principals = principalsFor(Object.fromEntries(roles.map(role => [role, service[role]({ op: 'public' })])));
  const call = service.registrar;
  call({ op: 'enroll', principals });
  return { service, principals, call };
}

test('登錄只允許一次綁定。未簽收不可讀取，也不能以其他角色簽署', () => {
  const { service, principals, call } = setup();
  assert.throws(() => call({ op: 'enroll', principals }));
  assert.throws(() => call({ op: 'read', nonce: challenge() }));
  assert.throws(() => service.scopeReviewer({ op: 'sign', name: 'proof-1.json', data: {} }));
  assert.throws(() => service.owner({ op: 'sign', name: 'permit.json', data: {} }));
  assert.throws(() => call({ op: 'sign', name: 'permit.json', data: {} }));
});

/** 依測試輪次建立兩個角色在記憶體簽署的派工。 */
function assignment(ctx, attempt = 1) {
  const { service, principals } = ctx;
  const revision = { head: 'a'.repeat(40), dirtySha256: null };
  const scope = service.scopeReviewer({ op: 'sign', name: 'scope-review.json', data: {
    gate: 'execution-scope', reviewer: 'case-review', runId: 'mask', revision, attempt,
    subjectSha256: digest({ attempt }), verdict: 'PASS',
  } });
  const authorization = service.owner({ op: 'sign', name: 'authorization.json', data: {
    schema: 'mask-authorization/v1', owner: 'pilot-owner', runId: 'mask', groupId: 'windows',
    assumptionsAccepted: true, independenceChecked: true, grantsProof: false,
    approvedPlanSha256: scope.data.subjectSha256, principalsSha256: digest(principals),
    scopeSha256: digest(revision), scopeReceiptSha256: digest(scope.data), bddAttempt: attempt,
    scopeAttempt: attempt, ciAttempt: 1, approvedAt: new Date(Date.now() - 5000).toISOString(),
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
  } });
  return { op: 'issue', authorization, scope };
}

test('撤銷後無法重播簽收或舊快照，僅下一輪重新派工可取得新許可', () => {
  const ctx = setup();
  const { service, principals, call } = ctx;
  const first = assignment(ctx);
  const second = assignment(ctx, 2);
  assert.throws(() => call(second));
  assert.throws(() => call({ ...first, scope: second.scope }));
  const permit = digest(call(first).data);
  assert.throws(() => call(second));
  const nonce = challenge();
  const old = call({ op: 'read', nonce });
  assert.equal(checkSnapshot(old, nonce, principals, permit).version, 1);
  const packet = service.owner({ op: 'sign', name: 'revoke.json', data: { permitSha256: permit } });
  call({ op: 'revoke', packet });
  assert.throws(() => checkSnapshot(old, challenge(), principals, permit));
  assert.throws(() => checkSnapshot(call({ op: 'read', nonce }), nonce, principals, permit));
  assert.throws(() => call(first));
  assert.throws(() => call(assignment(ctx, 3)));
  const next = digest(call(second).data);
  assert.notEqual(next, permit);
  assert.throws(() => call({ op: 'revoke', packet }));
  const fresh = call({ op: 'read', nonce });
  assert.throws(() => checkSnapshot(fresh, nonce, principals, permit));
  assert.equal(checkSnapshot(fresh, nonce, principals, next).version, 3);
});

test('過期、竄改、換根與重複金鑰皆不得通過', t => {
  const ctx = setup();
  const { principals, call } = ctx;
  const req = assignment(ctx);
  const altered = structuredClone(req);
  altered.authorization.data.grantsProof = true;
  assert.throws(() => call(altered));
  const permit = digest(call(req).data);
  const nonce = challenge();
  const signed = call({ op: 'read', nonce });
  assert.throws(() => checkSnapshot(signed, nonce, setup().principals, permit));
  const key = challenge();
  assert.throws(() => principalsFor({ owner: key, scopeReviewer: key, proofReviewer: challenge(), registrar: challenge() }));
  const bad = structuredClone(signed);
  bad.data.version++;
  assert.throws(() => checkSnapshot(bad, nonce, principals, permit));
  t.mock.method(Date, 'now', () => Date.parse(signed.data.state.expiresAt));
  assert.throws(() => checkSnapshot(signed, nonce, principals, permit));
});

test('原件不可改選，回執須依序更新且同主體，舊的 PASS 無法覆蓋新判定', () => {
  const ctx = setup();
  const { call, service } = ctx;
  const req = assignment(ctx);
  const permitSha256 = digest(call(req).data);
  const { approvedPlanSha256, scopeSha256, scopeReceiptSha256 } = req.authorization.data;
  const selection = { runId: 10, artifactId: 20, attempt: 1, manifestSha256: challenge(), digest: 'sha256:' + challenge() };
  const result = { schema: 'mask-result/v1', runId: 'mask', groupId: 'windows', bddAttempt: 1, grantsProof: false,
    ciIdentity: 'VERIFIED', revision: req.scope.data.revision, permitSha256, approvedPlanSha256, scopeSha256,
    scopeReceiptSha256, ci: { ...selection, finished: new Date(Date.now() - 1000).toISOString() } };
  /** 模擬有簽章的回執，刻意更換輪次和審核主體。 */
  function proof(attempt, subject = result, verdict = 'PASS') {
    const packet = service.proofReviewer({ op: 'sign', name: 'proof-' + attempt + '.json', data: {
      reviewer: 'code-review', runId: result.runId, gate: 'pdd-proof', revision: subject.revision, attempt,
      subjectSha256: digest(subject), verdict,
    } });
    return { op: 'record', packet, result: subject };
  }
  const first = proof(1);
  const change = { op: 'select', packet: service.owner({ op: 'sign', name: 'selection.json',
    data: { permitSha256, selection } }) };
  assert.throws(() => call(first));
  call(change);
  assert.throws(() => call(change));
  assert.throws(() => call(proof(2)));
  assert.throws(() => call(proof(1, { ...result, grantsProof: true })));
  assert.throws(() => call(proof(1, { ...result, revision: { head: 'b'.repeat(40), dirtySha256: null } })));
  assert.throws(() => call(proof(1, { ...result, ci: { ...result.ci, artifactId: 99 } })));
  call(first);
  assert.throws(() => call(proof(2, { ...result, extra: true })));
  const second = proof(2, result, 'FAIL');
  call(second);
  assert.throws(() => call(first));
  const latest = call({ op: 'read', nonce: challenge() }).data;
  assert.equal(latest.version, 4);
  assert.equal(latest.state.proof.sha256, digest(second.packet.data));
});

test('簽收已成功但回應遺失、缺少簽章或許可過期，操作端必須停止並重建部署', t => {
  const ctx = setup();
  const dir = mkdtempSync(join(tmpdir(), 'mask-session-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const req = assignment(ctx);
  const permit = ctx.call(req);
  assert.throws(() => ctx.call(req));
  assert.throws(() => readPermit(dir, ctx.principals), /重建部署/);
  writeFileSync(join(dir, 'authorization.json'), encode(req.authorization.data));
  writeFileSync(join(dir, 'permit.json'), encode(permit.data));
  assert.throws(() => readPermit(dir, ctx.principals), /重建部署/);
  writeFileSync(join(dir, 'permit.json.sig'), Buffer.from(permit.signature, 'base64'));
  assert.equal(readPermit(dir, ctx.principals), digest(permit.data));
  assert.throws(() => readPermit(dir, setup().principals), /重建部署/);
  t.mock.method(Date, 'now', () => Date.parse(req.authorization.data.expiresAt));
  assert.throws(() => readPermit(dir, ctx.principals), /重建部署/);
  assert.throws(() => ctx.call(assignment(ctx, 2)));
});

test('操作端只在上一張許可已撤銷且即時狀態可驗證時才允許重新簽署', t => {
  const ctx = setup();
  const { service, principals, call } = ctx;
  const permitSha256 = digest(call(assignment(ctx)).data);
  const nonce = challenge();
  const current = call({ op: 'read', nonce });
  assert.throws(() => requireRevocation(current, nonce, principals, permitSha256));
  call({ op: 'revoke', packet: service.owner({ op: 'sign', name: 'revoke.json', data: { permitSha256 } }) });
  const stopped = call({ op: 'read', nonce });
  assert.throws(() => requireRevocation(stopped, challenge(), principals, permitSha256));
  assert.throws(() => requireRevocation(stopped, nonce, principals, challenge()));
  requireRevocation(stopped, nonce, principals, permitSha256);
  t.mock.method(Date, 'now', () => Date.parse(stopped.data.state.expiresAt));
  assert.throws(() => requireRevocation(stopped, nonce, principals, permitSha256));
});
