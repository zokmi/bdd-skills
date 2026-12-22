// 本機試點信任受控的 Podman 操作帳號。四個程序分持不落盤的工作階段金鑰。
import assert from 'node:assert/strict';
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto';

/** 使用核對器要求的原始 UTF-8 格式。 */
export const encode = data => JSON.stringify(data, null, 2) + '\n';
/** 取得待簽文件的 SHA-256。 */
export const digest = data => createHash('sha256').update(encode(data)).digest('hex');
/** 每次讀取使用不同的質詢，舊回應不能重播。 */
export const challenge = () => randomBytes(32).toString('hex');
/** 限定小寫 SHA-256。 */
const validHash = s => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
/** 輪次與識別碼只能是正整數。 */
const positive = n => Number.isSafeInteger(n) && n > 0;
const roles = { owner: 'pilot-owner', scopeReviewer: 'case-review', proofReviewer: 'code-review', registrar: 'pilot-registry' };
/** 文件名稱區隔不同用途的簽章。 */
const payload = (name, data) => Buffer.from('bdd-mask/v1\0' + name + '\0' + encode(data));

/** 固定角色到部署時取得的四把不同公鑰，禁止由原件傳入名冊。 */
export function principalsFor(keys) {
  const result = { author: 'codex-implementation', worker: 'github-actions' };
  const seen = new Set();
  for (const [role, id] of Object.entries(roles)) {
    assert(validHash(keys[role]) && !seen.has(keys[role]));
    seen.add(keys[role]);
    result[role] = { id, publicKey: keys[role], active: true };
  }
  return result;
}

/** 核對限定用途的文件和簽署身分。 */
export function validate(packet, name, person) {
  assert.equal(packet.name, name);
  const key = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519',
    x: Buffer.from(person.publicKey, 'hex').toString('base64url') } });
  const sig = Buffer.from(packet.signature, 'base64');
  assert(sig.length === 64 && sig.toString('base64') === packet.signature);
  assert(verify(null, payload(name, packet.data), key, sig));
  return packet.data;
}

/** 核對即時性、部署身分、輪次和許可。呼叫端還須在輸出前再查一次。 */
export function checkSnapshot(packet, nonce, principals, permitSha256) {
  const body = validate(packet, 'current.json', principals.registrar);
  assert.equal(body.nonce, nonce);
  assert.deepEqual(body.state.principals, principals);
  assert.equal(body.state.permitSha256, permitSha256);
  assert(body.state.active && positive(body.version));
  assert(Date.parse(body.state.asOf) <= Date.now() && Date.now() < Date.parse(body.state.expiresAt));
  return body;
}

/** 啟動單一角色。金鑰、目前授權與不可逆的撤銷紀錄只在程序存活期間有效。 */
export function boot(role) {
  assert(Object.hasOwn(roles, role));
  const pair = generateKeyPairSync('ed25519');
  const publicKey = Buffer.from(pair.publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex');
  /** 只有本角色可存取私鑰。 */
  const seal = (name, data) => ({ name, data, signature: sign(null, payload(name, data), pair.privateKey).toString('base64') });
  let principals, current, version = 0, lastTime = 0;
  const used = new Set();
  return request => {
    const { op, name, data } = request;
    if (op === 'public') return publicKey;
    const now = Date.now();
    assert(now >= lastTime);
    lastTime = now;
    const stamp = new Date(now).toISOString();
    if (role !== 'registrar') {
      assert.equal(op, 'sign');
      if (role === 'owner') {
        if (name === 'authorization.json') {
          assert(data.schema === 'mask-authorization/v1' && data.owner === roles.owner &&
            data.assumptionsAccepted === true && data.independenceChecked === true && data.grantsProof === false);
          assert([data.scopeSha256, data.approvedPlanSha256, data.scopeReceiptSha256, data.principalsSha256].every(validHash));
          assert([data.bddAttempt, data.scopeAttempt, data.ciAttempt].every(positive));
          assert(Date.parse(data.expiresAt) - Date.parse(data.approvedAt) <= 86400000);
          assert(Date.parse(data.approvedAt) <= now && now < Date.parse(data.expiresAt));
        } else {
          assert(['revoke.json', 'selection.json'].includes(name) && validHash(data.permitSha256));
        }
      } else {
        const scope = role === 'scopeReviewer';
        assert.equal(data.reviewer, roles[role]);
        assert.equal(data.gate, scope ? 'execution-scope' : 'pdd-proof');
        assert(positive(data.attempt) && validHash(data.subjectSha256));
        assert.equal(name, scope ? 'scope-review.json' : 'proof-' + data.attempt + '.json');
      }
      return seal(name, data);
    }
    if (op === 'enroll') {
      assert(!principals);
      const roster = request.principals;
      assert.deepEqual(roster, principalsFor(Object.fromEntries(Object.keys(roles).map(k => [k, roster[k].publicKey]))));
      assert.equal(roster.registrar.publicKey, publicKey);
      principals = structuredClone(roster);
      return digest(principals);
    }
    assert(principals);
    if (op === 'issue') {
      const auth = validate(request.authorization, 'authorization.json', principals.owner);
      const scope = validate(request.scope, 'scope-review.json', principals.scopeReviewer);
      assert.equal(scope.revision.dirtySha256, null);
      assert(/^[a-f0-9]{40}$/.test(scope.revision.head));
      assert.equal(auth.principalsSha256, digest(principals));
      assert.equal(auth.scopeReceiptSha256, digest(scope));
      assert.equal(auth.approvedPlanSha256, scope.subjectSha256);
      assert(scope.runId === auth.runId && scope.attempt === auth.scopeAttempt && scope.verdict === 'PASS');
      assert(Date.parse(auth.approvedAt) <= now && now < Date.parse(auth.expiresAt));
      const authorizationSha256 = digest(auth);
      assert(!used.has(authorizationSha256) && positive(auth.bddAttempt));
      if (current) {
        assert(!current.active && auth.runId === current.auth.runId && auth.groupId === current.auth.groupId);
        assert(auth.bddAttempt === current.auth.bddAttempt + 1 && auth.scopeAttempt > current.auth.scopeAttempt);
      } else assert.equal(auth.bddAttempt, 1);
      const permit = seal('permit.json', { schema: 'mask-permit/v1', registeredAt: stamp, authorizationSha256 });
      current = { auth, revision: structuredClone(scope.revision), active: true, permitSha256: digest(permit.data), selection: null, proof: null, subject: null };
      used.add(authorizationSha256);
      version++;
      return permit;
    }
    assert(current);
    const { auth, active, permitSha256, selection, proof } = current;
    if (op === 'read') {
      assert(validHash(request.nonce));
      const expiresAt = new Date(Math.min(now + 90000, Date.parse(auth.expiresAt))).toISOString();
      return seal('current.json', { version, nonce: request.nonce, state: {
        schema: 'mask-registry/v1', principals, permitSha256, active, asOf: stamp, expiresAt, selection, proof,
      } });
    }
    assert(active);
    if (op === 'revoke') {
      assert.equal(validate(request.packet, 'revoke.json', principals.owner).permitSha256, permitSha256);
      current.active = false;
    } else {
      assert(now < Date.parse(auth.expiresAt));
      if (op === 'select') {
        const s = validate(request.packet, 'selection.json', principals.owner);
        assert.equal(s.permitSha256, permitSha256);
        assert(!selection && s.selection.attempt === auth.ciAttempt);
        assert(positive(s.selection.runId) && positive(s.selection.artifactId) && validHash(s.selection.manifestSha256));
        assert(/^sha256:[0-9a-f]{64}$/.test(s.selection.digest));
        current.selection = structuredClone(s.selection);
      } else {
        assert.equal(op, 'record');
        const attempt = (proof?.attempt ?? 0) + 1;
        const r = validate(request.packet, 'proof-' + attempt + '.json', principals.proofReviewer);
        const result = request.result;
        assert(selection && result.permitSha256 === permitSha256 && result.grantsProof === false);
        assert(result.runId === auth.runId && result.bddAttempt === auth.bddAttempt && result.groupId === auth.groupId);
        assert.equal(result.approvedPlanSha256, auth.approvedPlanSha256);
        for (const [field, value] of Object.entries(selection)) assert.equal(result.ci[field], value);
        assert(r.runId === auth.runId && r.attempt === attempt && r.subjectSha256 === digest(result));
        assert(!current.subject || r.subjectSha256 === current.subject);
        assert.deepEqual(r.revision, result.revision);
        assert.deepEqual(result.revision, current.revision);
        assert(result.schema === 'mask-result/v1' && result.ciIdentity === 'VERIFIED');
        assert(result.scopeSha256 === auth.scopeSha256 && result.scopeReceiptSha256 === auth.scopeReceiptSha256);
        assert(Date.parse(result.ci.finished) < now);
        current.subject = r.subjectSha256;
        current.proof = { attempt, registeredAt: stamp, sha256: digest(r) };
      }
    }
    version++;
    return { version, permitSha256, registeredAt: stamp };
  };
}
