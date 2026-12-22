import assert from 'node:assert/strict';
import { readPermit, requireRevocation } from './session.mjs';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { reviewMask } from '../../../skills/bdd-local-test/scripts/lib/pdd-authorization.mjs';
import { proofItems, review } from '../../../skills/bdd-local-test/scripts/lib/pdd-review.mjs';
import { challenge, checkSnapshot, digest, encode, validate } from './registry.mjs';
import { assignment } from './plan.mjs';
import { deploy, rpc } from './podman.mjs';

const [root, pin, action, number, ...args] = process.argv.slice(2);
if (action === 'deploy') {
  deploy(root, pin);
  process.exit(0);
}
const control = join(root, 'control');
const dir = join(root, 'attempt' + number);
assert(/^[1-9]\d*$/.test(number));

/** 僅讀取可逐位元組重建的原件。 */
function read(name, parent = dir) {
  const bytes = readFileSync(join(parent, name), 'utf8');
  const data = JSON.parse(bytes);
  assert.equal(encode(data), bytes);
  return data;
}

/** 記錄不得覆寫，重試只接受相同位元組。 */
function save(name, data, parent = dir) {
  const path = join(parent, name);
  const raw = Buffer.isBuffer(data) ? data : Buffer.from(encode(data));
  try {
    writeFileSync(path, raw, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    assert(raw.equals(readFileSync(path)), '回執衝突');
  }
}

const deployment = read('deployment.json', control);
assert.equal(digest(deployment), pin);
const { ids, principals } = deployment;
const scope = read('scope.json');
const plan = read('approved-plan.json');
const { revision, groupId } = plan.groups[0];
assert.deepEqual({ plan, scope }, assignment(scope.commit, number));
assert.equal(plan.selections[0].sha256, digest(scope));

/** 收件後先驗署名與原文，再分別保存文件及二進位簽章。 */
function keep(packet, role, name, data) {
  assert.deepEqual(validate(packet, name, principals[role]), data);
  save(name, data);
  save(name + '.sig', Buffer.from(packet.signature, 'base64'));
  return packet;
}

/** 限受控操作者依實際核准與獨審結果呼叫。 */
function sign(role, name, data) {
  return keep(rpc(ids[role], { op: 'sign', name, data }), role, name, data);
}

/** 只轉錄本機試點針對指定摘要的逐項通過決定，沒有核准就停止。 */
function decision(role, attempt, subject, items) {
  const isScope = role === 'scopeReviewer';
  const gate = isScope ? 'execution-scope' : 'pdd-proof';
  const reviewer = principals[role].id;
  const subjectSha256 = digest(subject);
  assert.deepEqual(args, [reviewer, String(attempt), subjectSha256, 'PASS']);
  const receipt = { contractVersion: 1, runId: plan.runId, attempt, gate, reviewer, revision, subjectSha256,
    verdict: 'PASS', checks: items.map(item => ({ item, status: 'PASS', findingIds: [] })), reviewFailures: [] };
  review(dir, receipt, reviewer, { runId: plan.runId, revision, gate, attempt, subjectSha256, items });
  return sign(role, isScope ? 'scope-review.json' : 'proof-' + attempt + '.json', receipt);
}

/** 將本輪計畫、角色、範圍及簽章綁到同一張短期許可。 */
function issue() {
  assert(!existsSync(join(dir, 'authorization.json')), '禁止重送簽收。狀態不明時須停止並重建部署。');
  if (scope.bddAttempt > 1) {
    const previous = readPermit(join(root, 'attempt' + (scope.bddAttempt - 1)), principals);
    const nonce = challenge();
    const packet = rpc(ids.registrar, { op: 'read', nonce });
    requireRevocation(packet, nonce, principals, previous);
    save(nonce + '.signed.json', packet, control);
    save(nonce + '.json', packet.data.state, control);
  }

  const receipt = decision('scopeReviewer', scope.scopeAttempt, plan, [scope.engineeringId]);
  const authorization = sign('owner', 'authorization.json', {
    schema: 'mask-authorization/v1', runId: plan.runId, groupId, bddAttempt: scope.bddAttempt,
    scopeAttempt: scope.scopeAttempt, ciAttempt: scope.ciAttempt, approvedPlanSha256: digest(plan),
    scopeSha256: digest(scope), scopeReceiptSha256: digest(receipt.data),
    approvedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 4 * 3600000).toISOString(),
    owner: principals.owner.id, principalsSha256: digest(principals),
    assumptionsAccepted: true, independenceChecked: true, grantsProof: false,
  });
  try {
    const permit = rpc(ids.registrar, { op: 'issue', scope: receipt, authorization });
    keep(permit, 'registrar', 'permit.json', { schema: 'mask-permit/v1',
      registeredAt: permit.data.registeredAt, authorizationSha256: digest(authorization.data) });
  } catch {
    throw new Error('簽收狀態不明。停止操作並重建部署，禁止重送或推送。');
  }
}

if (action === 'issue') issue();
const permitSha256 = readPermit(dir, principals);

/** 每次現查，由受信任控制端驗證並保存簽章與原始狀態。 */
function snapshot(negative = false) {
  const nonce = challenge();
  const packet = rpc(ids.registrar, { op: 'read', nonce });
  const body = validate(packet, 'current.json', principals.registrar);
  assert.equal(body.nonce, nonce);
  assert.deepEqual(body.state.principals, principals);
  if (negative) {
    assert(!body.state.active || body.state.permitSha256 !== permitSha256);
  } else {
    checkSnapshot(packet, nonce, principals, permitSha256);
  }
  save(nonce + '.signed.json', packet, control);
  save(nonce + '.json', body.state, control);
  return body;
}

/** 核對前後分別查詢。登錄若變更或逾時，禁止輸出通過結果。 */
async function check(stage, negative = false) {
  const before = snapshot(negative);
  const report = await reviewMask({ stage, reviewDir: dir, registry: join(control, before.nonce + '.json'),
    registrySha256: digest(before.state), ledgerDir: stage === 'verify' ? join(root, 'ledger') : undefined });
  const after = snapshot(negative);
  assert.equal(after.version, before.version);
  assert(Date.now() < Date.parse(before.state.expiresAt));
  assert(report.grantsProof === false && report.productApproved === false);
  const { result, ...summary } = report;
  const event = { action, number, stage, version: after.version, before: before.nonce, after: after.nonce, ...summary };
  save(before.nonce + '.event.json', event, control);
  console.log(JSON.stringify(event));
  if (negative) {
    assert.equal(report.verdict, 'REJECTED');
    assert.equal(report.reason, before.state.active ? 'digest-permit.json' : 'revoked');
  } else {
    assert.equal(report.verdict, { authorize: 'AUTHORIZED', prepare: 'PENDING', verify: 'PASS' }[stage]);
    if (stage === 'prepare') save('result.json', result);
  }
}

switch (action) {
  case 'issue':
  case 'authorize':
    await check('authorize');
    break;
  case 'revoke': {
    snapshot();
    const packet = sign('owner', 'revoke.json', { permitSha256 });
    rpc(ids.registrar, { op: 'revoke', packet });
    await check('authorize', true);
    break;
  }
  case 'reject':
    await check('authorize', true);
    break;
  case 'select': {
    snapshot();
    const [run, artifact, hash, manifestSha256] = args;
    const selection = { runId: Number(run), attempt: scope.ciAttempt, artifactId: Number(artifact),
      digest: hash, manifestSha256 };
    const packet = sign('owner', 'selection.json', { permitSha256, selection });
    rpc(ids.registrar, { op: 'select', packet });
    await check('prepare');
    break;
  }
  case 'record': {
    const { state } = snapshot();
    const result = read('result.json');
    assert.equal(result.permitSha256, permitSha256);
    const packet = decision('proofReviewer', (state.proof?.attempt ?? 0) + 1, result, proofItems);
    rpc(ids.registrar, { op: 'record', packet, result });
    await check('verify');
    break;
  }
  case 'verify':
  case 'prepare':
    await check(action);
    break;
  default:
    throw new Error('未指定試點指令');
}
