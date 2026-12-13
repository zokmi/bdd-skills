import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/check-compose.mjs', import.meta.url));
const base = fileURLToPath(new URL('fixtures/repair/compose.yaml', import.meta.url));
const standalone = process.env.BDD_TEST_COMPOSE_BIN;
const secret = 'fixture-value-do-not-print';

test('resolve actual Compose overlays and reject stale or extra publications without starting services', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compose check-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const override = path.join(dir, 'compose.bdd.yaml');
  const binding = '127.0.0.19:15200:8080';
  const flags = ['-f', base, '-f', override];
  function check(status, service, ...args) {
    const result = spawnSync(process.execPath, [script, ...(standalone ? ['--compose-bin', standalone] : []),
      '--service', service, ...args], { encoding: 'utf8', cwd: dir });
    assert.ok(![result.stdout, result.stderr].join('').includes(secret));
    assert.equal(result.status, status, result.stderr);
    return status ? result.stderr : JSON.parse(result.stdout);
  }
  assert.match(check(2, 'portal', '-f', base, '--publish', binding), /Published ports/);
  assert.match(check(2, 'portal', '-f', base, '--publish', '0.0.0.0:4200:8080'), /loopback/);
  assert.match(check(2, 'missing', '-f', base, '--internal'), /Service missing/);
  assert.deepEqual(check(0, 'api', '-f', base, '--profile', 'full', '--internal').bindings, []);
  const write = mode => fs.writeFileSync(override, [
    'services:', '  portal:', '    ports: ' + mode, '      - "${BDD_IP:?}:${BDD_PORT:?}:8080"',
    '    environment:', '      API_ORIGIN: http://catalog-shared-api:5000', '      TOKEN: ' + secret, '',
  ].join('\n'));
  write('');
  for (const [ip, port] of [['127.0.0.19', 15200], ['127.0.0.20', 15201]]) {
    const env = path.join(dir, port + '.env');
    fs.writeFileSync(env, 'BDD_IP=' + ip + '\nBDD_PORT=' + port + '\n');
    const spec = ip + ':' + port + ':8080';
    const options = [...flags, '--env-file', env];
    if (port === 15200) {
      assert.match(check(2, 'portal', ...options, '--publish', spec), /Published ports/);
      write('!override');
    }
    assert.match(check(2, 'portal', ...options, '--publish', spec, '--upstream', 'API_ORIGIN=http://localhost:5000'), /upstream/);
    assert.deepEqual(check(0, 'portal', ...options, '--publish', spec, '--upstream', 'API_ORIGIN=http://catalog-shared-api:5000'),
      { service: 'portal', bindings: [spec], check: 'compose-config' });
    // The default profile prunes unused DB volumes. Verify their identity with the DB enabled.
    const raw = spawnSync(standalone || 'docker', [...(standalone ? [] : ['compose']), ...options, '--profile', 'full', 'config', '--format', 'json'],
      { encoding: 'utf8', cwd: dir });
    const effective = JSON.parse(raw.stdout);
    assert.equal(effective.services.portal.environment.API_ORIGIN, 'http://catalog-shared-api:5000');
    assert.equal(effective.volumes['orders-data'].name, 'orders-data');
  }
  fs.writeFileSync(override, 'services: [' + secret);
  assert.match(check(2, 'portal', ...flags, '--publish', binding), /Compose config failed/);
});
