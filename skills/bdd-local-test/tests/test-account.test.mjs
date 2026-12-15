import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { text } from 'node:stream/consumers';
import { randomBytes } from 'node:crypto';
import { transform } from '../scripts/lib/test-account-cipher.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { saveState, readState, loadState, transfer, pruneStates } from '../scripts/lib/auth-state.mjs';

const fakeState = {
  cookies: [{ name: 'sid', value: 'fake-cookie' }],
  origins: [{ origin: 'https://example.test', localStorage: [{ name: 'token', value: 'fake-token' }] }],
};

test('session exchange keeps state out of arguments and results', async () => {
  let loaded;
  const context = { storageState: () => fakeState, setStorageState: state => { loaded = state; } };
  const run = async (command, code) => {
    assert.equal(command, 'run-code');
    assert.doesNotMatch(code, /fake-cookie|fake-token/);
    const result = await eval(code)({ context: () => context });
    assert.deepEqual(result, { status: 'ok' });
    return { result: JSON.stringify(result) };
  };
  await transfer(run, await transfer(run));
  assert.deepEqual(loaded, fakeState);
});

test('Windows state cache binds scope and prunes only authenticated expired files', { skip: process.platform !== 'win32' }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-state-'));
  const original = process.env.LOCALAPPDATA;
  t.after(() => {
    if (original === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = original;
    fs.rmSync(root, { recursive: true, force: true });
  });
  process.env.LOCALAPPDATA = root;
  const dir = path.join(root, 'bdd-skills', 'auth');
  const file = char => path.join(dir, char.repeat(64) + '.bddstate');
  const now = Date.now();
  saveState(file('a'), fakeState, now);
  const encrypted = fs.readFileSync(file('a'), 'utf8');
  assert.doesNotMatch(encrypted, /fake-cookie|fake-token/);
  assert.deepEqual(readState(file('a'), now + 86400000 - 1), fakeState);
  fs.copyFileSync(file('a'), file('b'));
  assert.throws(() => readState(file('b')));
  fs.writeFileSync(path.join(dir, 'legacy.json'), '{}');
  saveState(file('c'), fakeState, 1);
  assert.deepEqual(pruneStates(), { removed: 1, skipped: 1 });
  assert.deepEqual(fs.readdirSync(dir).sort(), [path.basename(file('a')), path.basename(file('b')), 'legacy.json']);
  saveState(file('a'), fakeState, 1);
  await assert.rejects(loadState(file('a'), () => assert.fail()), /expired/);
  assert.equal(fs.existsSync(file('a')), false);
});
import { credentialTarget, loginCode, withCredential } from '../scripts/lib/test-account.mjs';

test('AES-256-GCM authenticates nonce, tag, ciphertext, key and account scope', () => {
  const key = randomBytes(32);
  const plain = Buffer.from('測試帳號🔑');
  const sealed = transform('seal', 'one', key, plain);
  assert.deepEqual(transform('open', 'one', key, sealed), plain);
  assert.notDeepEqual(transform('seal', 'one', key, plain), sealed);
  assert.throws(() => transform('seal', 'one', randomBytes(16), plain));
  assert.throws(() => transform('open', 'two', key, sealed));
  assert.throws(() => transform('open', 'one', randomBytes(32), sealed));
  assert.throws(() => transform('open', 'one', key, sealed.subarray(0, 28)));
  for (const offset of [0, 12, 28]) {
    const damaged = Buffer.from(sealed);
    damaged[offset] ^= 1;
    assert.throws(() => transform('open', 'one', key, damaged));
  }
});

test('cipher helper waits for a split request and writes only its encrypted result', async t => {
  const helper = fileURLToPath(new URL('../scripts/lib/test-account-cipher.mjs', import.meta.url));
  const child = spawn(process.execPath, [helper], { windowsHide: true });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const done = Promise.all([once(child, 'close'), text(child.stdout), text(child.stderr)]);
  const key = randomBytes(32);
  const plain = Buffer.from('fixture only');
  child.stdin.write('seal:scope:');
  await new Promise(resolve => setTimeout(resolve, 150));
  child.stdin.end(key.toString('base64') + ':' + plain.toString('base64') + '\r\n');
  const [[code], output, errors] = await done;
  assert.equal(code, 0);
  assert.equal(errors, '');
  assert.deepEqual(transform('open', 'scope', key, Buffer.from(output, 'base64')), plain);
});

test('Windows DPAPI envelope round-trips without accessing saved accounts', { skip: process.platform !== 'win32' }, () => {
  const script = `
    $ErrorActionPreference = 'Stop'
    . ./test-account-envelope.ps1
    $node = $env:TEST_NODE_PATH
    $plain = '{"username":"fake","password":"dummy"}'
    $sealed = Convert-AccountEnvelope $node scope $plain -Seal
    if ($sealed.Length -gt 1280 -or $sealed.Contains('dummy')) { throw 'Invalid storage' }
    if ((Convert-AccountEnvelope $node scope $sealed) -cne $plain) { throw 'Round trip failed' }
    foreach ($invalid in @($plain, 'gcm1:AAAA:AAAA', $sealed.Substring(0, $sealed.Length - 4))) {
      try { Convert-AccountEnvelope $node scope $invalid } catch { continue }
      throw 'Invalid credential accepted'
    }
    # The final rejected ciphertext leaves the native helper's exit code at 1.
    exit 0
  `;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    cwd: new URL('../scripts/lib/', import.meta.url),
    env: { ...process.env, TEST_NODE_PATH: process.execPath },
  });
});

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

test('login resolves form controls together and releases available handles if a selector fails', async () => {
  const options = { url: 'https://localhost/login', usernameSelector: '#user', passwordSelector: '#pass', submitSelector: '#send' };
  const login = eval(loginCode(options, 'unused'));
  const pending = new Map(), disposed = [];
  const page = {
    url: () => options.url,
    locator: selector => ({
      elementHandle: () => new Promise(resolve => pending.set(selector, resolve)),
    }),
  };
  const result = login(page);
  assert.deepEqual([...pending.keys()], ['#user', '#pass', '#send']);
  for (const [selector, resolve] of pending) {
    resolve(selector === '#pass' ? null : { dispose: async () => disposed.push(selector) });
  }
  assert.deepEqual(await result, { status: 'login-error' });
  assert.deepEqual(disposed.sort(), ['#send', '#user']);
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
