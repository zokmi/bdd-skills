import { check as inspect } from '../scripts/compose-config.mjs';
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
  const envVars = { ...process.env };
  for (const key of Object.keys(envVars)) {
    if (/^(BDD_IP|BDD_PORT|COMPOSE_.*)$/i.test(key)) delete envVars[key];
  }
  const override = path.join(dir, 'compose.bdd.yaml');
  const binding = '127.0.0.19:15200:8080';
  const flags = ['-f', base, '-f', override];
  function check(status, service, ...args) {
    const result = spawnSync(process.execPath, [script, ...(standalone ? ['--compose-bin', standalone] : []),
      '--service', service, ...args], { encoding: 'utf8', cwd: dir, env: envVars });
    assert.ok(![result.stdout, result.stderr].join('').includes(secret));
    assert.equal(result.status, status, result.stderr);
    return status ? result.stderr : JSON.parse(result.stdout);
  }
  assert.match(check(2, 'portal', '-f', base, '--publish', binding), /Published ports/);
  const local = ['-f', base];
  assert.throws(() => inspect([...local, '--service', 'portal', '--publish', '0.0.0.0:4200:8080']), /loopback/);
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
    const upstream = 'API_ORIGIN=http://catalog-shared-api:5000';
    assert.deepEqual(check(0, 'portal', ...options, '--publish', spec, '--upstream', upstream),
      { service: 'portal', bindings: [spec], check: 'compose-config' });
    // Reuse one real full-profile render for both positive and negative assertions.
    const full = [...options, '--profile', 'full'];
    const raw = spawnSync(standalone || 'docker', [...(standalone ? [] : ['compose']), ...full, 'config', '--format', 'json'],
      { encoding: 'utf8', cwd: dir, env: envVars });
    assert.equal(raw.status, 0);
    const result = inspect([...full, '--service', 'portal', '--publish', spec, '--upstream', upstream,
      '--service', 'api', '--internal', '--dependencies'], () => raw);
    assert.deepEqual(result.additional, ['db']);
    const reuse = inspect([...full, '--service', 'api', '--internal', '--startup-order',
      '--ready-service', 'db', '--wait-conditions'], () => raw);
    assert.deepEqual(reuse.pendingOrder, [['api']]);
    assert.deepEqual(inspect([...full, '--service', 'api', '--internal', '--startup-order',
      '--ready-service', 'db', '--wait-conditions', '--pending-only'], () => raw), { pendingOrder: [['api']], waitConditions: [] });
    assert.equal(reuse.waitConditions[0].dependency, 'db');
    const dbArgs = [...full, '--service', 'db', '--internal'];
    const storage = 'orders-data=/var/lib/postgresql/data';
    assert.ok(inspect([...dbArgs, '--volume-rw', storage], () => raw));
    assert.throws(() => inspect([...dbArgs, '--volume-ro', storage], () => raw), /access mode/);
    assert.deepEqual(inspect([...dbArgs, '--service', 'api', '--internal', '--startup-order'], () => raw).startupOrder, [['db'], ['api']]);
    const db = [...full, '--service', 'db', '--internal', '--volume'];
    assert.equal(inspect([...db, 'orders-data=/var/lib/postgresql/data'], () => raw).service, 'db');
    assert.throws(() => inspect([...db, 'other-data=/var/lib/postgresql/data'], () => raw), /volume differs/);
    assert.deepEqual(result.services[1].bindings, []);
    assert.throws(() => inspect([...full, '--service', 'portal', '--publish', spec,
      '--upstream', 'API_ORIGIN=http://localhost:5000'], () => raw), /upstream/);
    assert.throws(() => inspect([...full, '--service', 'missing', '--internal'], () => raw), /Service missing/);
    const effective = JSON.parse(raw.stdout);
    const pin = [...full, '--expect-project', effective.name, '--service', 'db', '--internal', '--image', 'postgres:16'];
    assert.equal(inspect(pin, () => raw).service, 'db');
    assert.throws(() => inspect([...pin.slice(0, -1), 'postgres:15'], () => raw), /Unexpected Compose image/);
    assert.equal(effective.services.portal.environment.API_ORIGIN, 'http://catalog-shared-api:5000');
    assert.equal(effective.volumes['orders-data'].name, 'orders-data');
  }
  fs.writeFileSync(override, [
    'services:', '  seed:', '    image: example.invalid/seed:1',
    '  query:', '    image: example.invalid/query:1',
    '    depends_on:', '      seed:', '        condition: service_completed_successfully',
  ].join('\n'));
  const args = ['-f', override, '--internal', '--startup-order', '--pending-only', '--wait-conditions'];
  assert.deepEqual(check(0, 'query', ...args, '--completed-service', 'seed'), {
    pendingOrder: [['query']], waitConditions: [],
  });
  assert.match(check(2, 'query', ...args, '--ready-service', 'seed'), /completion/);
  fs.writeFileSync(override, 'services: [' + secret);
  assert.match(check(2, 'portal', ...flags, '--publish', binding), /Compose config failed/);
});
