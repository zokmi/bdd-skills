import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { digest, encode, validate } from './registry.mjs';

/** 許可一旦簽收，遺失回應、缺件或過期都不能當作尚未簽收。 */
export function readPermit(dir, principals) {
  try {
    const bytes = readFileSync(join(dir, 'permit.json'), 'utf8');
    const data = JSON.parse(bytes);
    assert.equal(encode(data), bytes);
    const signature = readFileSync(join(dir, 'permit.json.sig')).toString('base64');
    validate({ name: 'permit.json', data, signature }, 'permit.json', principals.registrar);
    const auth = JSON.parse(readFileSync(join(dir, 'authorization.json'), 'utf8'));
    assert.equal(digest(auth), data.authorizationSha256);
    assert.equal(auth.principalsSha256, digest(principals));
    assert(Date.now() < Date.parse(auth.expiresAt));
    return digest(data);
  } catch {
    throw new Error('許可不完整、無效或到期。停止操作，保存證據並重建部署，重新獨審與核准。');
  }
}

/** 重新簽署前必須現查前一張許可的撤銷狀態。 */
export function requireRevocation(packet, nonce, principals, previous) {
  const body = validate(packet, 'current.json', principals.registrar);
  assert.equal(body.nonce, nonce);
  assert.deepEqual(body.state.principals, principals);
  assert.equal(body.state.permitSha256, previous);
  assert.equal(body.state.active, false);
  assert(Date.parse(body.state.asOf) <= Date.now() && Date.now() < Date.parse(body.state.expiresAt));
}
