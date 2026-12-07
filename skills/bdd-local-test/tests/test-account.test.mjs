import assert from 'node:assert/strict';
import test from 'node:test';
import { credentialTarget, loginCode, withCredential } from '../scripts/lib/test-account.mjs';

test('credential target separates workspaces, environments, tenants, roles and accounts', () => {
  const scope = ['repo', 'https://localhost:3000', 'test-db', 'tenant', 'editor', 'primary'];
  for (const index of scope.keys()) {
    const changed = [...scope];
    changed[index] += '-other';
    assert.notEqual(credentialTarget(scope), credentialTarget(changed));
  }
  assert.match(credentialTarget(scope), /^bdd-skills\/test-account\/v1\/[a-f0-9]{64}$/);
});

test('login snippet rejects the wrong page before retrieving credentials', async () => {
  const url = 'https://localhost:3000/login';
  const login = eval(loginCode({ url }, 'http://127.0.0.1:1234/token'));
  assert.deepEqual(await login({ url: () => 'https://localhost:3001/login' }), { status: 'wrong-page' });
});

test('credential handoff is private, lazy and single-use', async () => {
  const secret = { username: 'fake-user', password: 'fake-password' };
  let reads = 0;
  await withCredential(() => { reads++; return secret; }, async endpoint => {
    assert.equal(new URL(endpoint).hostname, '127.0.0.1');
    assert.equal((await fetch(new URL('/invalid', endpoint), { method: 'POST' })).status, 404);
    assert.equal((await fetch(endpoint)).status, 404);
    assert.equal((await fetch(endpoint, { method: 'POST', headers: { Origin: 'https://example.test' } })).status, 404);
    assert.equal(reads, 0);
    const response = await fetch(endpoint, { method: 'POST' });
    assert.deepEqual(await response.json(), secret);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal((await fetch(endpoint, { method: 'POST' })).status, 404);
    assert.equal(reads, 1);
  });
});
