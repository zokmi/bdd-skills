import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { loadKitConfig } from '../scripts/lib/kit-config.mjs';
import { fileURLToPath } from 'node:url';

const schema = JSON.parse(fs.readFileSync(new URL('../schemas/config.schema.json', import.meta.url), 'utf8'));

function writeConfig(root, config) {
  fs.writeFileSync(path.join(root, '.bdd/config.json'), '\uFEFF' + JSON.stringify(config));
}

function fixture(t, config) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-config-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.bdd'));
  if (config !== undefined) writeConfig(root, config);
  return root;
}

test('loads schema examples and preserves unrelated legacy config', t => {
  const root = fixture(t);
  for (const config of [...schema.examples, {}, { archive: { custom: true } }, { kit: {} }]) {
    writeConfig(root, config);
    assert.deepEqual(loadKitConfig(root), config.kit ?? {});
  }
});

const invalid = [
  [null, ''], [[], ''], [{ kit: null }, '/kit'],
  [{ kit: { apii: {} } }, '/kit/apii'],
  [{ kit: { 'api~/old': {} } }, '/kit/api~0~1old'],
  [{ kit: { api: { timeoutMs: '30' } } }, '/kit/api/timeoutMs'],
  [{ kit: { api: { timeoutMs: 0 } } }, '/kit/api/timeoutMs'],
  [{ kit: { routing: {} } }, '/kit/routing'],
  [{ kit: { routing: { apiPorts: [81, 81] } } }, '/kit/routing/apiPorts'],
  [{ kit: { routing: { apiPorts: [65536] } } }, '/kit/routing/apiPorts/0'],
  [{ kit: { api: { ports: { app: { port: 81, protocol: 'ftp' } } } } }, '/kit/api/ports/app'],
  [{ kit: { api: { login: { main: { endpoint: 'app:/login' } } } } }, '/kit/api/login/main'],
  [{ kit: { database: { enabled: true } } }, '/kit/database'],
  [{ kit: { database: { enabled: true, connectionEnv: 'BAD-NAME' } } }, '/kit/database/connectionEnv'],
];
test('rejects invalid config', async t => {
  const root = path.join(os.tmpdir(), 'bdd-config-validation');
  const file = path.join(root, '.bdd', 'config.json');
  let json;
  t.mock.method(fs, 'readFileSync', (requested, encoding) => {
    assert.equal(requested, file);
    assert.equal(encoding, 'utf8');
    return json;
  });
  for (const [config, pointer] of invalid) {
    await t.test(JSON.stringify(config), () => {
      json = '\uFEFF' + JSON.stringify(config);
      assert.throws(() => loadKitConfig(root), error => {
        assert.match(error.message, /Invalid BDD config/);
        assert.ok(error.message.includes(path.join(root, '.bdd/config.json')));
        const issuePaths = error.message.split('\n').slice(1, -1).map(issue => issue.split(': ')[0]);
        assert.ok(issuePaths.some(actual => actual === (pointer || '/') || (pointer && actual.startsWith(pointer + '/'))),
          'Expected config error at ' + (pointer || '/') + ', received ' + issuePaths.join(', '));
        return true;
      });
    });
  }
});

test('invalid config stops CLI before emitting executable snippet and does not leak values', t => {
  const secret = 'fixture-secret-do-not-print';
  const root = fixture(t, { kit: { api: { password: secret } } });
  const cli = fileURLToPath(new URL('../scripts/route-snippet.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, '127.0.0.2'], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /Invalid BDD config/);
  assert.ok(!result.stderr.includes(secret));
  const file = path.join(root, '.bdd', 'config.json');
  fs.writeFileSync(file, '{"api":"' + secret + '"');
  assert.throws(() => loadKitConfig(root), error => error.message === 'Invalid JSON in ' + file);
});

test('validation reports independent invalid fields together', t => {
  const root = fixture(t, { kit: { unknownField: true, api: { timeoutMs: 0 } } });
  assert.throws(() => loadKitConfig(root), error => {
    assert.match(error.message, /^\/kit\/unknownField: /m);
    assert.match(error.message, /^\/kit\/api\/timeoutMs: /m);
    return true;
  });
});

test('disabled database does not require connection settings', t => {
  assert.deepEqual(loadKitConfig(fixture(t, { kit: { database: { enabled: false } } })),
    { database: { enabled: false } });
});
