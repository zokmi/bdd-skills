import assert from 'node:assert/strict';
import { test } from 'node:test';
import { check } from '../scripts/compose-config.mjs';

const flags = ['-f', 'compose.yml', '--service', 'ui'];
const base = [...flags, '--internal'];
const ok = services => ({ status: 0, stdout: JSON.stringify({ services }) });

test('reject invalid and conflicting parameters without starting Docker', () => {
  let calls = 0;
  const run = () => { calls++; return ok({ ui: {} }); };
  for (const args of [
    [...base, '--project-name', 'a', '-p', 'b'], [...base, '--compose-bin', '  '],
    [...flags, '--publish', '127.0.0.1:80:80', '--publish', '127.0.0.1:80:90'],
    [...base, '--upstream', 'API=http://a', '--upstream', 'API=http://b'],
    ...['http://bad:99999', 'http://user:pass@api', 'http://api?a', 'http://api#frag'].map(url => [...base, '--upstream', 'API=' + url]),
  ]) assert.throws(() => check(args, run), /Repeated|Missing|Conflicting|Invalid/);
  assert.equal(calls, 0);
});

test('one config per batch with independent bindings, atomic failures and ordered receipts', () => {
  let calls = 0;
  const run = (cmd, args) => {
    calls++;
    assert.deepEqual(args, ['compose', '--file=compose.yml', '--file=add.yml', 'config', '--format', 'json']);
    return ok({ api: {}, ui: { ports: [{ host_ip: '127.0.0.2', published: '80', target: 8080 }] } });
  };
  const bind = ['--publish', '127.0.0.2:80:8080'];
  const ui = [...flags, '-f', 'add.yml', ...bind];
  const batch = [...ui, '--service', 'api', '--internal'];
  assert.deepEqual(check(batch, run).map(row => row.service), ['ui', 'api']);
  assert.equal(calls, 1);
  assert.throws(() => check([...batch, '--service', 'unknown', '--internal'], run), /unknown: Service missing/);
  assert.throws(() => check([...batch, '--service', 'api'], run), /Repeated service/);
  assert.throws(() => check([...ui, '--service', 'api', ...bind], run), /Repeated host/);
  assert.throws(() => check(['--internal', ...batch], run), /before/);
  assert.equal(calls, 2);
  assert.equal(check(['--internal', ...flags, '-f', 'add.yml'].map(arg => arg === 'ui' ? 'api' : arg), run).service, 'api');
});

test('malformed Compose output never certifies an internal service or leaks diagnostics', () => {
  const sentinel = 'hidden-fixture';
  for (const run of [
    { status: 1, stderr: sentinel }, { status: 0, stdout: sentinel },
    { status: 0, stdout: Buffer.from([255]) }, ok([]), ok({ ui: sentinel }), ok({ ui: [] }),
    ok({ ui: { ports: null } }), ok({ ui: { network_mode: [sentinel] } }), ok({ ui: { ports: [null] } }),
  ]) assert.throws(() => check(base, () => run), e => !(e instanceof TypeError) && !e.message.includes(sentinel));
  const args = [...flags, '--publish', '127.0.0.1:80:80'];
  assert.throws(() => check(args, () => ok({ ui: { network_mode: 'none' } })), /disconnected/);
  const p = { host_ip: '127.0.0.1', published: ['80'], target: 80 };
  assert.throws(() => check(args, () => ok({ ui: { ports: [p] } })), /Published ports/);
});

test('dependency review lists only additional active services once without printing their config', () => {
  const args = [...base, '--dependencies'];
  const graph = { ui: { depends_on: { api: {}, cache: {}, metrics: { required: false } } },
    api: { depends_on: { db: {}, cache: {} } }, db: { environment: { SECRET: 'hidden' } }, cache: {} };
  const run = () => ok(graph);
  const receipt = check(args, run);
  assert.deepEqual(receipt.additional, ['api', 'cache', 'db']);
  assert.ok(!JSON.stringify(receipt).includes('hidden'));
  assert.deepEqual(check([...args, '--service', 'api', '--internal'], run).additional, ['cache', 'db']);
  delete graph.db;
  assert.throws(() => check(args, run), /Missing required/);
  assert.throws(() => check(args, () => ok({ ui: { depends_on: [] } })), /Invalid depends_on/);
});

test('bind expected physical volume names to exact container paths before accepting a batch', () => {
  const args = [...base, '--volume', 'existing=/data'];
  const spec = { type: 'volume', source: 'alias', target: '/data' };
  const render = (volumes, name = 'existing') => () => ({ status: 0, stdout: JSON.stringify({
    services: { ui: { volumes } }, volumes: { alias: { name } },
  }) });
  assert.equal(check(args, render([spec])).service, 'ui');
  const mode = flag => [...base, flag, 'existing=/data'];
  assert.ok(check(mode('--volume-rw'), render([spec])));
  assert.ok(check(mode('--volume-ro'), render([{ ...spec, read_only: true }])));
  assert.throws(() => check(mode('--volume-ro'), render([spec])), /access mode/);
  for (const read_only of [true, 'false', null]) {
    assert.throws(() => check(mode('--volume-rw'), render([{ ...spec, read_only }])), /access mode/);
  }
  assert.throws(() => check([...args, '--volume-ro', 'existing=/data'], render([spec])), /Repeated/);
  assert.throws(() => check(args, render([spec], 'newproject_alias')), /volume differs/);
  for (const volumes of [[], [spec, spec], [{ ...spec, target: '/other' }], [{ ...spec, type: 'bind' }], [{ ...spec, source: 'missing' }]]) {
    assert.throws(() => check(args, render(volumes)), /volume/);
  }
  let calls = 0;
  const run = () => { calls++; };
  assert.throws(() => check([...args, '--volume', 'other=/data'], run), /Repeated/);
  assert.throws(() => check([...base, '--volume', 'bad'], run), /Expected/);
  assert.equal(calls, 0);
});

test('dependency review catches indirect port collisions and exposed listeners', () => {
  const port = { host_ip: '127.0.0.3', published: 80, target: 8080 };
  const args = [...flags, '--publish', '127.0.0.3:80:8080', '--dependencies'];
  const run = db => () => ok({ ui: { ports: [port], depends_on: { api: {} } },
    api: { depends_on: { db: {} }, ports: [{ ...port, published: 81 }] }, db });
  for (const p of [port, { ...port, published: 81 }]) {
    assert.throws(() => check(args, run({ ports: [p] })), /conflicting dependency/);
  }
  assert.throws(() => check(args, run({ network_mode: 'host' })), /host networking/);
  for (const host_ip of ['0.0.0.0', undefined]) assert.throws(() => check(args, run({ ports: [{ ...port, host_ip }] })), /loopback/);
  assert.deepEqual(check(args, run({ ports: [{ ...port, host_ip: '127.0.0.4' }] })).additional, ['api', 'db']);
});

test('resolve implicit project dependencies and ignore external container references', () => {
  const args = [...base, '--dependencies'];
  const graph = { ui: { ipc: 'service:worker', pid: 'service:worker', links: ['cache:alias'],
    volumes_from: ['storage:ro', 'container:external:ro'] }, worker: { network_mode: 'service:gateway' },
    cache: { pid: 'service:metrics' }, storage: {}, gateway: {}, metrics: {} };
  assert.deepEqual(check(args, () => ok(graph)).additional, ['worker', 'cache', 'storage', 'gateway', 'metrics']);
  delete graph.metrics;
  assert.throws(() => check(args, () => ok(graph)), /Missing required dependency of cache/);
  for (const ui of [{ links: 'bad' }, { volumes_from: [null] }, { pid: 3 }, { depends_on: { worker: { required: 'false' } } }]) {
    assert.throws(() => check(args, () => ok({ ui })), /Invalid/);
  }
});

test('verify effective project and image identity without changing the project or disclosing image details', () => {
  const args = [...base, '--image', 'local:v1', '--expect-project', 'bdd-a', '--service', 'api', '--internal', '--image', 'api:v2'];
  const run = (cmd, argv) => {
    assert.ok(!argv.some(arg => arg.includes('project') || arg.includes('image')));
    return { status: 0, stdout: JSON.stringify({ name: 'bdd-a', services: { ui: { image: 'local:v1' }, api: { image: 'api:v2' } } }) };
  };
  assert.equal(check(args, run).length, 2);
  assert.throws(() => check(args.map(v => v === 'bdd-a' ? 'other' : v), run), /Unexpected Compose project/);
  assert.throws(() => check([...args.slice(0, -1), 'private/image:wrong'], run), /^Error: api: Unexpected Compose image$/);
  for (const extra of [['--image', 'again'], ['-p', 'other']]) {
    assert.throws(() => check([...args, ...extra], () => assert.fail('spawned')), /Invalid/);
  }
});

test('validate health gates per edge even when a dependency was visited earlier', () => {
  const probe = (healthcheck, condition = 'service_healthy') => check([...base, '--dependencies'], () => ok({
    ui: { depends_on: { db: {}, api: {} } }, api: { depends_on: { db: { condition } } }, db: { healthcheck },
  }));
  for (const h of [null, { disable: true }, { test: ['NONE'] }, { test: ['CMD'] }, { test: ['CMD-SHELL', ' '] }]) {
    assert.throws(() => probe(h), /api: .*healthcheck on db/);
  }
  assert.throws(() => probe({}, 'typo'), /condition/);
  for (const h of [undefined, { test: ['CMD', 'ready'] }]) assert.deepEqual(probe(h).additional, ['db','api']);
  assert.ok(probe({ disable: true }, 'service_started'));
});

test('reject inactive services and duplicate bindings before local scaling', () => {
  const ports = [{ host_ip: '127.0.0.1', published: 80, target: 80 }];
  const dep = db => check([...base, '--dependencies'], () => ok({ ui: { depends_on: { db: {} } }, db }));
  for (const service of [{ scale: 0 }, { deploy: { replicas: 0 } }, { scale: null }, { scale: 2, deploy: { replicas: 1 } },
    { scale: 2, ports }, { deploy: { replicas: 2 }, container_name: 'one' }]) {
    assert.throws(() => dep(service), /db: .*replica/);
    assert.throws(() => check(base, () => ok({ ui: service })), /replica/);
  }
  for (const network_mode of ['none','container:other']) assert.throws(() => dep({ network_mode, ports }), /cannot publish/);
  assert.deepEqual(dep({ scale: 2 }).additional, ['db']);
});

test('layer shared services once and fail closed on cycles without changing ordinary receipts', () => {
  const graph = { ui: { depends_on: { api: {}, cache: {}, opt: { required: false } }, links: ['api'] },
    api: { depends_on: { db: {}, cache: {} } }, db: {}, cache: {} };
  const run = () => ok(graph);
  const order = () => check([...base, '--startup-order'], run).startupOrder;
  assert.deepEqual(order(), [['cache','db'], ['api'], ['ui']]);
  assert.ok(!('startupOrder' in check([...base, '--dependencies'], run)));
  graph.db.ipc = 'service:api';
  assert.throws(order, /cycle/);
  graph.db.ipc = 'service:db';
  assert.throws(order, /cycle/);
});

test('catch fixed container collisions within the active service graph only', () => {
  const fixed = { container_name: 'private-name' };
  const run = () => ok({ ui: { ...fixed, depends_on: { api: {} } }, api: { links: ['db'] }, db: fixed });
  assert.ok(check(base, run));
  for (const extra of [['--service','db','--internal'],['--dependencies'],['--startup-order']]) {
    assert.throws(() => check([...base,...extra], run), e => /ui and db/.test(e.message) && !e.message.includes('private-name'));
  }
  assert.throws(() => check(base, () => ok({ ui: { container_name: '' } })), /Invalid container/);
});

test('report each active wait once with its effective condition', () => {
  const run = () => ok({ ui: { depends_on: { db: { condition: 'service_healthy' },
    seed: { condition: 'service_completed_successfully' }, metrics: { required: false }, absent: { required: false } },
    links: ['db:alias'] }, seed: { ipc: 'service:db' }, db: {}, metrics: {} });
  const result = check([...base, '--wait-conditions','--startup-order'], run);
  assert.deepEqual(result.waitConditions.map(e => [e.service,e.dependency,e.condition,e.optional]), [
    ['ui','db','service_healthy',false], ['ui','seed','service_completed_successfully',false],
    ['ui','metrics','service_started',true], ['seed','db','service_started',false]]);
  assert.equal(check([...base, '--startup-order'], run).waitConditions, undefined);
});

test('reuse cuts only exclusive subtrees without bypassing full validation', () => {
  const db = {};
  const run = () => ok({ ui: { links: ['api','other'] }, api: { links: ['db','cache'] },
    other: { links: ['cache'] }, cache: {}, db });
  const args = [...base,'--startup-order','--ready-service','api'];
  const result = check([...args,'--ready-service','api'], run);
  assert.deepEqual(result.pendingOrder, [['cache'],['other'],['ui']]);
  assert.deepEqual(result.reused, ['api']);
  assert.deepEqual(check([...args,'--ready-service','ui'], run).pendingOrder, []);
  assert.throws(() => check([...args,'--ready-service','typo'], run), /outside/);
  assert.throws(() => check(args, () => ok({ ui: { depends_on: { api: { condition: 'service_completed_successfully' } } }, api: {} })), /completion/);
  db.network_mode = 'host';
  assert.throws(() => check(args, run), /host networking/);
});

test('implicit requirements strengthen optional health edges without losing the condition', () => {
  const run = test => check([...base,'--wait-conditions'], () => ok({
    ui: { depends_on: { cache: { required: false, condition:'service_healthy' } }, ipc:'service:cache', links:['cache:c'] },
    cache: { healthcheck:{ test } },
  }));
  assert.deepEqual(run(['CMD','probe','--ready']).waitConditions,
    [{service:'ui',dependency:'cache',condition:'service_healthy',optional:false}]);
  for (const bad of [['CMD',42],['CMD','probe',null],['CMD-SHELL','probe','extra']]) {
    assert.throws(()=>run(bad), /healthcheck/);
  }
});

test('only verified completion edges can skip one-shot work', () => {
  const args = [...base,'--startup-order','--completed-service','seed'];
  const run = () => ok({ ui:{ depends_on:{seed:{condition:'service_completed_successfully'}} }, seed:{links:['db']}, db:{} });
  const result = check([...args,'--completed-service','seed'],run);
  assert.deepEqual(result.pendingOrder,[['ui']]);
  assert.deepEqual(result.completed,['seed']);
  assert.deepEqual(result.startupOrder,[['db'],['seed'],['ui']]);
  assert.throws(()=>check([...args,'--ready-service','seed'],run),/separate/);
  assert.throws(()=>check([...args,'--completed-service','missing'],run),/outside/);
  assert.throws(()=>check(args,()=>ok({ui:{links:['seed']},seed:{}})),/running/);
  assert.throws(()=>check([...args,'--service','seed','--internal'],run),/separate/);
});

test('pending view retains full validation but emits only actionable waits', () => {
  const args = [...base,'--startup-order','--wait-conditions','--pending-only'];
  const graph = {ui:{links:['api','db']},api:{links:['db']},db:{}};
  const run = () => ok(graph);
  assert.deepEqual(check(args,run).pendingOrder,[['db'],['api'],['ui']]);
  assert.deepEqual(check([...args,'--ready-service','db'],run), {pendingOrder:[['api'],['ui']],
    waitConditions:[{service:'ui',dependency:'api',condition:'service_started',optional:false}]});
  assert.deepEqual(check([...args,'--ready-service','ui'],run),{pendingOrder:[],waitConditions:[]});
  graph.db.links=['api'];
  assert.throws(()=>check([...args,'--ready-service','ui'],run),/cycle/);
  assert.throws(()=>check([...base,'--pending-only'],run),/startup-order/);
});
