import { snapshotFixture } from './fixture-snapshot.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import { fork, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { initRegistry, readRegistry } from '../scripts/lib/run-registry.mjs';
import { inspectRun, runQuery } from '../scripts/lib/run-query.mjs';
import { contractExample } from './contract-example.mjs';
import { Readable } from 'node:stream';

const cli = fileURLToPath(new URL('../scripts/cli.mjs', import.meta.url));
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const json = JSON.stringify(value);
  fs.writeFileSync(file, json);
  return createHash('sha256').update(json).digest('hex');
}

// Snapshot the tiny, freshly committed fixture once per test process.
// Restore independent files (including index and refs) without hard links.
let seed;
/** 固定情境與工程來源，供各自獨立的工作樹查證。 */
function seedCheckout(repo, feature) {
  if (seed) {
    seed.restore(repo);
    return seed.head;
  }
  fs.mkdirSync(path.dirname(path.join(repo, feature)), { recursive: true });
  /** 測試倉庫的 Git 指令不另開 Windows 主控台。 */
  const git = (...args) => execFileSync('git', args, { cwd: repo, windowsHide: true, encoding: 'utf8' }).trim();
  git('init', '-q', '--template=');
  // Keep Git from creating a transient maintenance.lock during the seed snapshot.
  fs.appendFileSync(path.join(repo, '.git', 'config'), '[core]\n\tautocrlf = false\n[maintenance]\n\tauto = false\n');
  fs.writeFileSync(path.join(repo, feature), '@OR-01\nScenario: Product\n@OR-02\nScenario: Create order\n@OR-03\nScenario: Read order\n');
  fs.writeFileSync(path.join(repo, 'source.ts'), 'export const value = 1;\n');
  git('add', '-f', feature, 'source.ts');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'seed');
  const head = git('rev-parse', 'HEAD');
  seed = { head, restore: snapshotFixture(repo) };
  return head;
}

/** 建立核准原件，允許依案例指定首組的實際組名。 */
function fixture(t, firstGroup = 'product') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-read-run-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const repo = path.join(root, 'checkout');
  const feature = '.bdd/modules/store/orders/list.feature';
  const head = seedCheckout(repo, feature);
  const plan = contractExample('approved-plan');
  delete plan.selections;
  plan.scope = 'non-batch';
  const groupIds = [firstGroup, 'create', 'read'];
  const revision = { head, dirtySha256: null };
  plan.groups = groupIds.map((groupId, i) => ({
    groupId, revision, repo, scenarios: [{
      ...plan.groups[0].scenarios[0], feature, id: 'OR-0' + (i + 1),
    }],
  }));
  const file = path.join(root, 'approved-plan.json');
  const approvedPlan = { path: file, sha256: write(file, plan) };
  const state = { contractVersion: 1, runId: plan.runId, approvedPlanSha256: approvedPlan.sha256, review: 'PASS',
    observedAt: new Date(Date.now() - 10000).toISOString(), validUntil: new Date(Date.now() + 600000).toISOString(), groups: [] };
  const assignments = plan.groups.map(({ groupId, scenarios }, i) => {
    const a = contractExample('assignment');
    Object.assign(a, { approvedPlan, groupId, scenarios, outputDir: path.join(root, 'groups', groupId),
      dependsOn: i === 2 ? ['create'] : [], dataScope: ['product-P'] });
    Object.assign(a.target, { head, repo, workDir: repo });
    a.browser.isolationId = groupId;
    a.resources[1] = { id: 'product-P', type: 'data', owner: 'main', access: 'shared-read' };
    state.groups.push({ groupId, attempt: 1, activity: i === 1 ? 'running' : 'idle', stageReady: true,
      authorized: true, role: a.account.role, serviceVersion: a.target.serviceVersion,
      readyResources: a.resources.map(r => r.id), preconditionsVerified: true });
    return a;
  });
  const snapshot = path.join(root, 'run-state.json');
  const folder = a => path.join(a.outputDir, 'coordination', 'attempt-' + a.attempt);
  function save() {
    assignments.forEach((a, i) => {
      state.groups[i].assignmentSha256 = write(path.join(folder(a), 'assignment.json'), a);
    });
    write(snapshot, state);
  }
  /** 沿用測試指定的輪次產生提交原件，支援同程序接續不同計畫。 */
  function complete(i = 1, description = 'Order created') {
    const a = assignments[i], s = a.scenarios[0];
    const result = contractExample('result');
    Object.assign(result, { runId: plan.runId, groupId: a.groupId, approvedPlanSha256: approvedPlan.sha256,
      resourceStates: a.resources.map(({ id }) => ({ id, released: true })) });
    result.execution.uiUrl = a.environment.uiUrl;
    result.execution.apiUrl = a.environment.apiUrl;
    result.scenarios[0].expected = ['Product visible', 'One order created', 'Buyer can read the order'][i];
    result.scenarios[0].actual = description;
    result.artifacts.masking = null;
    Object.assign(result.scenarios[0], { id: s.id, feature, evidence: ['REPORT.md#' + s.id.toLowerCase()] });
    fs.writeFileSync(path.join(a.outputDir, 'REPORT.md'), '## ' + s.id + '\n' + description + '\n');
    write(path.join(a.outputDir, 'verification.json'), { rounds: [{
      repo: { name: path.basename(repo), url: '' }, head, revision, dirtyPaths: [],
      scenarios: [{ path: feature, ids: [s.id], role: s.kind }],
      result: { passed: 1, failed: 0, blocked: 0, notRun: 0 },
    }] });
    const resultSha256 = write(path.join(folder(a), 'result.json'), result);
    Object.assign(state.groups[i], { resultSha256, activity: 'completed', released: true });
    save();
  }
  save();
  const inspect = () => inspectRun(root, plan.runId);
  /** 反覆測試 CLI 時只擷取回執，避免跳出主控台視窗。 */
  const run = (action, ...args) => spawnSync(process.execPath, [cli, 'run', action, '--dir', root, '--run-id', plan.runId, ...args],
    { windowsHide: true, encoding: 'utf8' });
  function query(action, ...args) {
    const output = [];
    const log = t.mock.method(console, 'log', line => output.push(line));
    try {
      const code = runQuery([action, '--dir', root, '--run-id', plan.runId, ...args]);
      if (code !== 0) {
        const receipt = JSON.parse(output[0]);
        assert.fail(action + ' exited ' + code + ': ' + (receipt.firstIssue ?? receipt.issue ?? 'unknown'));
      }
      assert.equal(output.length, 1);
      return action === 'report' ? output[0] : JSON.parse(output[0]);
    } finally { log.mock.restore(); }
  }
  return { root, repo, plan, state, assignments, save, snapshot, inspect, run, query, complete, folder };
}

test('run CLI reports independent product before order creation and never writes', t => {
  const { root, run, query } = fixture(t);
  const tree = () => fs.readdirSync(root, { recursive: true }).sort().map(name => {
    const file = path.join(root, name), stat = fs.statSync(file);
    return [name, stat.mtimeMs, stat.isFile() && hash(file)];
  });
  const before = tree();
  const status = run('status', '--brief');
  assert.equal(status.status, 0, status.stderr);
  assert.deepEqual(JSON.parse(status.stdout).counts, { ready: 1, running: 1, waiting: 1 });
  const next = JSON.parse(run('next').stdout);
  assert.equal(next.next.item.id, 'OR-01');
  const waiting = query('next', '--group', 'read');
  assert.equal(waiting.next, null);
  assert.equal(waiting.group.owner, 'create');
  assert.equal(waiting.reason, 'dependency');
  assert.throws(() => query('status', '--group', 'missing'), /Unknown group/);
  assert.throws(() => query('status', '--run-id', 'other'), /run-id/);
  const invalid = run('status', '--apply');
  assert.equal(invalid.status, 2);
  assert.equal(invalid.stdout, '');
  assert.deepEqual(tree(), before);
});

test('run rejects invalid dependencies and conflicting use of product data', t => {
  const f = fixture(t);
  f.assignments[1].resources[1].access = 'exclusive-write';
  f.save();
  assert.equal(f.inspect().groups[0].reason, 'resource-conflict');
  f.assignments[1].dependsOn = ['read'];
  f.save();
  assert.match(f.inspect().firstIssue, /cycle/);
  f.assignments[1].dependsOn = ['unknown'];
  f.save();
  assert.match(f.inspect().firstIssue, /Unknown dependency/);
});

test('run cannot infer idle, authorization, current versions or fixture availability', t => {
  const f = fixture(t);
  fs.unlinkSync(f.snapshot);
  assert.equal(f.inspect().counts.unknown, 3);
  for (const [field, value, reason] of [['authorized', false, 'authorization'], ['stageReady', false, 'stage'],
    ['serviceVersion', 'older', 'service-version'], ['role', 'other', 'role'], ['readyResources', [], 'resource'],
    ['preconditionsVerified', false, 'preconditions'], ['attempt', 2, 'assignment-changed']]) {
    const row = f.state.groups[0], original = row[field];
    row[field] = value;
    f.save();
    assert.equal(f.inspect().groups[0].reason, reason);
    row[field] = original;
  }
  f.state.validUntil = f.state.observedAt;
  f.save();
  assert.equal(f.inspect().groups[0].reason, 'stale-observation');
  fs.writeFileSync(path.join(f.repo, 'dirty'), 'changed');
  assert.equal(f.inspect().issue, 'review-required');
});

test('only an adopted current attempt unlocks the dependent buyer', t => {
  const f = fixture(t);
  f.complete();
  const result = f.inspect();
  assert.equal(result.groups[1].status, 'completed', JSON.stringify(result));
  assert.equal(result.groups[2].status, 'ready');
  fs.unlinkSync(path.join(f.assignments[1].outputDir, 'REPORT.md'));
  assert.equal(f.inspect().groups[1].status, 'unverified');
  f.assignments[1].attempt++;
  f.save();
  assert.equal(f.inspect().groups[1].status, 'unknown');
  assert.equal(f.inspect().groups[2].reason, 'dependency');
});

test('run scopes observations to the reviewed plan and latest assignment', t => {
  const f = fixture(t);
  const row = f.state.groups[0];
  const planHash = f.state.approvedPlanSha256;
  f.state.approvedPlanSha256 = '0'.repeat(64);
  f.save();
  assert.equal(f.inspect().issue, 'plan-changed');
  f.state.approvedPlanSha256 = planHash;
  f.state.review = 'PENDING';
  f.save();
  assert.equal(f.inspect().issue, 'review-required');
  f.state.review = 'PASS';
  f.save();
  const a = f.assignments[0];
  a.environment.apiUrl = 'http://localhost:5252';
  write(path.join(f.folder(a), 'assignment.json'), a);
  assert.equal(f.inspect().groups[0].reason, 'assignment-changed');
  f.state.groups.push(row);
  f.save();
  assert.throws(f.inspect, /duplicate/);
  f.state.groups.pop();
  f.state.runId = 'wrong';
  f.save();
  assert.throws(f.inspect, /runId/);
});

test('run serializes shared browser sessions and exclusive access in approved order', t => {
  const f = fixture(t);
  f.assignments[1].browser.isolationId = 'product';
  f.save();
  assert.equal(f.inspect().groups[0].reason, 'browser-conflict');
  f.assignments[1].browser.isolationId = 'create';
  f.assignments[0].resources[1].access = 'exclusive-write';
  f.state.groups[1].activity = 'idle';
  f.save();
  assert.deepEqual(f.inspect().groups.map(g => g.reason), ['confirmed', 'resource-conflict', 'dependency']);
  f.assignments[0].environment.writeAuthorized = false;
  f.save();
  assert.equal(f.inspect().groups[0].reason, 'authorization');
});

test('run never dispatches from a partial plan, missing attempt, or malformed observation', t => {
  const f = fixture(t);
  f.state.groups[0].readyResources = 'product-P';
  f.save();
  assert.throws(f.inspect, /readyResources/);
  fs.unlinkSync(f.snapshot);
  fs.renameSync(path.join(f.root, 'groups', 'product'), path.join(f.root, 'hidden'));
  const partial = f.inspect();
  assert.equal(partial.issue, 'invalid-dispatch');
  assert.equal(partial.groups[0].reason, 'missing-assignment');
  assert.equal(partial.counts.unknown, 3);
  fs.mkdirSync(path.join(f.assignments[1].outputDir, 'coordination', 'attempt-2'));
  assert.throws(f.inspect, /assignment.json/);
});

test('run preserves existing approval and observation files on identity and expiry errors', t => {
  const f = fixture(t);
  const plan = path.join(f.root, 'approved-plan.json');
  const prior = hash(plan);
  assert.throws(() => inspectRun(f.root, 'other-run'), /identity/);
  f.state.validUntil = '2099-02-30T00:00:00Z';
  f.save();
  const observation = hash(f.snapshot);
  assert.equal(f.inspect().counts.unknown, 3);
  assert.equal(hash(f.snapshot), observation);
  assert.equal(hash(plan), prior);
});

test('run never releases a shared writer from a reported pass alone', t => {
  const f = fixture(t);
  f.assignments[1].resources[1].access = 'exclusive-write';
  f.complete();
  f.state.groups[1].released = false;
  f.save();
  assert.equal(f.inspect().groups[0].reason, 'resource-conflict');
  f.state.groups[1].released = true;
  f.save();
  assert.equal(f.inspect().groups[0].status, 'ready');
  f.state.groups[1].resultSha256 = '0'.repeat(64);
  f.save();
  const rows = f.inspect().groups;
  assert.equal(rows[1].status, 'unverified');
  assert.equal(rows[2].reason, 'dependency');
});


/** 建立共用登記、獨占資料與隔離的實測群組。 */
function coordinated(t, firstGroup) {
  const f = fixture(t, firstGroup);
  const previous = process.env.BDD_RUN_REGISTRY_DIR;
  t.after(() => {
    if (previous === undefined) delete process.env.BDD_RUN_REGISTRY_DIR;
    else process.env.BDD_RUN_REGISTRY_DIR = previous;
  });
  const writer = f.assignments[1];
  const data = { id: 'order', type: 'data', owner: 'create', access: 'exclusive-write' };
  writer.resources.push(data);
  writer.dataScope.push(data.id);
  f.state.groups[1].readyResources.push(data.id);
  f.state.groups[1].activity = 'idle';
  function initialize(dir) {
    process.env.BDD_RUN_REGISTRY_DIR = dir;
    f.state.coordination = { ...initRegistry(), version: 1, allParticipants: true,
      targets: { 'api-5410': 'api:localhost:5000', 'product-P': 'catalog:tenant:product-p', order: 'orders:tenant:business-key' } };
    f.save();
  }
  initialize(path.join(f.root, 'registry'));
  function args(action, i, ...extra) {
    return [action, '--dir', f.root, '--run-id', f.plan.runId, '--group', f.assignments[i].groupId,
      ...(action === 'claim' ? ['--assignment-sha256', f.state.groups[i].assignmentSha256] : []), ...extra];
  }
  function call(action, i, ...extra) {
    return capture(args(action, i, ...extra));
  }
  const query = f.query;
  function capture(argv) {
    let output;
    const log = t.mock.method(console, 'log', v => { output = JSON.parse(v); });
    try {
      assert.equal(runQuery(argv), 0);
      return output;
    } finally { log.mock.restore(); }
  }
  return { ...f, query, call, args, initialize, writer, registry: () => readRegistry(f.state.coordination.registryId) };
}

test('v6 寫入必須綁定已啟動的獨占組、服務、測試者、租戶及資料庫，查證後方可繼續', async t => {
  const { bindApiClaim } = await import('../scripts/lib/api-write-claim.mjs');
  const f = coordinated(t);
  const target = 'http://127.0.0.4:5410';
  Object.assign(f.writer.environment, { apiUrl: target, databaseTarget: 'shop' });
  f.state.coordination.targets.order = 'data:shop:tenant:order';
  f.save();
  const options = { dir: f.root, allowWrite: true, runId: f.plan.runId };
  const { claimId } = f.call('claim', 1);
  const write = { group: 'create', claimId, resource: 'order', databaseTarget: 'shop', tenant: 'tenant', subject: 'pilot' };
  const spec = { target, role: f.writer.account.role, write };
  assert.throws(() => bindApiClaim(options, spec));
  f.call('start', 1, '--claim-id', claimId);
  f.state.groups[1].activity = 'running';
  f.save();
  assert.doesNotThrow(() => bindApiClaim({ ...options, reuseVersion: f.writer.target.serviceVersion }, spec));
  assert.throws(() => bindApiClaim({ ...options, reuseVersion: 'unapproved' }, spec), /版本/);
  const workflow = path.join(f.root, 'api-only.json');
  const requests = [{ method: 'POST', path: '/tasks', key: 'one', status: 201, body: { key: 'one' },
    verify: { path: '/tasks/one', status: 200, json: [{ path: ['key'], equals: 'one' }] } }];
  fs.writeFileSync(workflow, JSON.stringify({
    version: 1, runId: f.plan.runId, kind: 'workflow', spec: { api: { ...spec, requests } },
  }));
  const sequence = f.registry().sequence;
  const preview = version => f.run('execute', '--preview', '--file', workflow, '--allow-write',
    '--', '--url', target + '/health', '--verified', 'native', '--expect', 'ready', '--reuse', JSON.stringify({
      runId: f.plan.runId, version, databaseTarget: 'shop', instance: 'fe2e6683-ad12-417d-9a77-d373d59a4222',
    }));
  const valid = preview(f.writer.target.serviceVersion);
  assert.equal(valid.status, 0, valid.stderr);
  const invalid = preview('unapproved');
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /借用服務版本/);
  assert.equal(f.registry().sequence, sequence);
  for (const changed of [{ group: 'read' }, { claimId: 'wrong' }, { tenant: 'other' },
    { resource: 'product-P' }, { databaseTarget: 'other' }]) {
    assert.throws(() => bindApiClaim(options, { ...spec, write: { ...write, ...changed } }));
  }
  for (const changed of [{ target: target + '1' }, { role: 'other' }]) {
    assert.throws(() => bindApiClaim(options, { ...spec, ...changed }));
  }
  assert.throws(() => bindApiClaim({ ...options, allowWrite: false }, spec));
  const before = f.registry().sequence;
  for (const field of ['databaseTarget', 'tenant']) {
    const scope = { databaseTarget: write.databaseTarget, tenant: write.tenant, [field]: 'elsewhere' };
    assert.throws(() => bindApiClaim({ ...options, spec: { fixture: { scope } } }, spec));
  }
  f.state.groups[1].tenant = 'other';
  f.save();
  assert.throws(() => bindApiClaim(options, spec));
  f.state.groups[1].tenant = write.tenant;
  f.save();
  const grant = bindApiClaim(options, spec);
  assert.equal(f.registry().sequence, before);
  const op = 'a'.repeat(64), another = 'b'.repeat(64);
  const proof = { requestHash: '1'.repeat(64), verificationHash: '2'.repeat(64) };
  /** 綁定後或兩筆之間撤回執行中觀察，新的 begin 一律拒絕。 */
  function checkIdle(operation) {
    f.state.groups[1].activity = 'idle';
    f.save();
    assert.throws(() => grant.begin(operation));
    assert.equal(f.registry().claims.get(claimId).pending, null);
    f.state.groups[1].activity = 'running';
    f.save();
  }
  checkIdle(op);
  assert.throws(() => grant.commit(op, proof));
  grant.begin(op);
  assert.equal(f.registry().claims.get(claimId).pending, op);
  assert.throws(() => grant.begin(another));
  assert.throws(() => grant.commit(another, proof));
  assert.throws(() => grant.commit(op, {}));
  grant.commit(op, proof);
  assert.equal(f.registry().claims.get(claimId).pending, null);
  assert.throws(() => grant.begin(op));
  checkIdle(another);
  f.state.groups[1].tenant = 'other';
  f.save();
  assert.throws(() => grant.begin(another));
  assert.equal(f.registry().claims.get(claimId).pending, null);
  f.state.groups[1].tenant = write.tenant;
  f.save();
  grant.begin(another);
  assert.throws(() => bindApiClaim(options, spec));
  assert.equal(f.registry().claims.get(claimId).pending, another);
});

test('v6 結構化觀察與測資回執的租戶均須符合實際寫入租戶', async () => {
  const { checkWriteObservation } = await import('../scripts/lib/run-coordination.mjs');
  const row = { activity: 'running', tenant: 'actual', fixtureResult: { tenant: 'actual' } };
  checkWriteObservation(row, true, 'actual');
  for (const changed of [{ tenant: 'wrong' }, { fixtureResult: { tenant: 'wrong' } },
    { tenant: 'wrong', fixtureResult: { tenant: 'wrong' } }, { fixtureResult: undefined }]) {
    assert.throws(() => checkWriteObservation({ ...row, ...changed }, true, 'actual'));
  }
});

test('v6 查證歷史 blob 與保存工作樹時，真實 Git 呼叫不帶批次權杖', async t => {
  const { default: cp } = await import('node:child_process');
  const { syncBuiltinESMExports } = await import('node:module');
  const { readGitBlob } = await import('../scripts/lib/git-blobs.mjs');
  const { captureWorktreeSnapshot } = await import('../scripts/lib/worktree-snapshot.mjs');
  const f = fixture(t);
  const head = f.plan.groups[0].revision.head;
  const keys = ['BDD_UI_TOKEN', 'BDD_API_TOKEN', 'BDD_FIXTURE_TOKEN'];
  const before = keys.map(key => process.env[key]);
  const operations = new Set();
  const leaks = [];
  const probes = ['execFileSync', 'spawnSync'].map(method => {
    const invoke = cp[method];
    return t.mock.method(cp, method, (command, args, options) => {
      if (command === 'git') {
        const operation = args.find(s => ['cat-file', 'write-tree'].includes(s));
        if (operation) operations.add(operation);
        if (keys.some(key => (options?.env ?? process.env)[key])) leaks.push(operation || 'git');
      }
      return invoke(command, args, options);
    });
  });
  try {
    syncBuiltinESMExports();
    for (const key of keys) process.env[key] = 'test-only';
    assert.ok(readGitBlob(f.repo, head + ':' + f.plan.groups[0].scenarios[0].feature).length);
    fs.writeFileSync(path.join(f.repo, 'pending.txt'), 'change');
    captureWorktreeSnapshot(f.repo, head, path.join(f.repo, 'verification.json'));
    assert.deepEqual([...operations], ['cat-file', 'write-tree']);
    assert.deepEqual(leaks, []);
  } finally {
    keys.forEach((key, i) => { if (before[i] === undefined) delete process.env[key]; else process.env[key] = before[i]; });
    probes.forEach(probe => probe.mock.restore());
    syncBuiltinESMExports();
  }
});

if (process.env.BDD_V6_PILOT === '1') {
  test('v6 pilot 透過安裝的 bdd 比對逐筆查詢、整批查詢及領取結果', { timeout: 300000 }, async t => {
    const { invoke } = await import('../../../tools/installed-cli.mjs');
    const f = coordinated(t);
    const file = path.join(f.root, 'queries.json');
    const operations = ['next', 'timing', 'status'].map(action => ({ id: action, action, args: ['--brief'] }));
    write(file, { version: 1, runId: f.plan.runId, operations });
    /** 僅使用本輪暫存 checkout 與登記簿，計時包含命令啟動。 */
    const run = (action, ...args) => invoke(['run', action, '--dir', f.root, '--run-id', f.plan.runId, ...args]);
    const samples = [];
    for (let i = 0; i < 3; i++) {
      const sample = {};
      const outputs = {};
      for (const mode of i % 2 ? ['batch', 'single'] : ['single', 'batch']) {
        const start = performance.now();
        outputs[mode] = mode === 'single' ? operations.map(op => run(op.action, ...op.args))
          : run('batch', '--file', file).results.map(item => item.output);
        sample[mode] = Math.round(performance.now() - start);
      }
      assert.deepEqual(outputs.single, outputs.batch);
      samples.push(sample);
    }
    assert.equal(f.registry().sequence, 1);
    const preview = run('schedule', '--slots', '2');
    const receipt = run('schedule', '--slots', '2', '--apply', preview.token);
    assert.deepEqual(receipt.claims.map(item => item.groupId), ['product', 'create']);
    assert.equal(run('explain').blockers[0].dependsOn, 'create');
    t.diagnostic(JSON.stringify({ samplesMs: samples }));
  });
}

test('v6 schedule 預覽不占用，核准順序批次領取，滿額與重送均不重派，完成後解鎖下游', t => {
  const f = coordinated(t);
  const schedule = (...args) => f.query('schedule', '--slots', '2', ...args);
  const preview = schedule('--preview');
  assert.equal(preview.stage, 'dispatch');
  assert.deepEqual(preview.selected.map(x => x.groupId), ['product', 'create']);
  assert.equal(preview.firstGap.reason, 'dependency');
  assert.equal(f.registry().sequence, 1);
  assert.match(preview.token, /^[a-f0-9]{64}$/);
  const applied = schedule('--apply', preview.token);
  assert.equal(applied.status, 'claimed');
  assert.deepEqual(applied.claims.map(x => x.sequence), [1, 2]);
  assert.equal(new Set(applied.claims.map(x => x.claimId)).size, 2);
  assert.throws(() => schedule('--apply', preview.token), /預覽/);
  const full = schedule();
  assert.equal(full.available, 0);
  assert.equal(full.token, null);
  assert.equal(full.stage, 'wait');
  assert.doesNotMatch(JSON.stringify(full), /claimId|outputDir|apiUrl|\.feature/);
  assert.equal(f.registry().sequence, 3);
  const flags = ['--claim-id', applied.claims[1].claimId];
  f.call('start', 1, ...flags);
  f.complete();
  assert.equal(schedule().selected.length, 0);
  f.call('finish', 1, ...flags);
  assert.deepEqual(schedule().selected.map(x => x.groupId), ['read']);
});

/** 建立工程核准原件和同輪登記，模擬宿主收到 start 回執才送出工程結果。 */
async function recordSession(t, { allow = true, edit = () => {}, change = () => {}, repeat = false, peer = false } = {}) {
  const { sessionCommand } = await import('../scripts/lib/run-session.mjs');
  const f = coordinated(t);
  const { root, repo, plan, state, assignments } = f;
  const a = assignments[0], g = plan.groups[0], source = 'source.ts';
  const checks = ['one', 'two'].map(id => ({ id, path: source, action: '測試', expected: '通過', evidence: '報告' }));
  const count = peer ? 2 : 1;
  for (const item of assignments.slice(count)) fs.rmSync(item.outputDir, { recursive: true });
  assignments.length = state.groups.length = plan.groups.length = count;
  for (const obj of [a, g]) Object.assign(obj, { scenarios: [], engineeringChecks: checks });
  if (peer) {
    const engineeringChecks = [{ ...checks[0], id: 'three' }];
    for (const obj of [assignments[1], plan.groups[1]]) Object.assign(obj, { scenarios: [], engineeringChecks });
  }
  const selection = path.join(root, 'selection.json');
  plan.scope = 'batch';
  plan.selections = [{ path: selection, sha256: write(selection, {
    issueScope: 'batch', issue: '0', runId: plan.runId, repo, base: g.revision.head, head: g.revision.head,
    revision: g.revision, level: 'TARGETED', bddStatus: 'PENDING', staticPassed: true, basis: '測試',
    selected: [], paths: [source], engineeringChecks: plan.groups.flatMap(item => item.engineeringChecks),
  }) }];
  state.approvedPlanSha256 = write(a.approvedPlan.path, plan);
  for (const item of assignments) item.approvedPlan.sha256 = state.approvedPlanSha256;
  f.save();
  const original = process.cwd();
  process.chdir(repo);
  const file = path.join(a.outputDir, 'verification.json'), rows = [];
  const line = data => Buffer.from(JSON.stringify(data) + '\n');
  /** 逐筆等待回執以便核對失效及重送。 */
  async function* host() {
    yield line({ seq: 1, action: 'schedule', slots: 1 });
    yield line({ seq: 2, action: 'schedule', slots: 1, apply: rows[0].result.token });
    const { groupId: group, claimId } = rows[1].result.claims[0];
    yield line({ seq: 3, action: 'start', group, claimId });
    state.groups[0].activity = 'running';
    f.save();
    const record = { action: 'record', group, claimId, checks: [{ id: 'two', status: 'blocked' }, { id: 'one', status: 'passed' }] };
    edit(record);
    change(f);
    yield line({ seq: 4, ...record });
    if (repeat) yield line({ seq: 5, ...record });
  }
  try {
    const args = ['--dir', root, '--run-id', plan.runId, ...(allow ? ['--allow-record'] : [])];
    const code = await sessionCommand(args, host(), row => rows.push(row));
    assert.deepEqual(rows.slice(0, 3).map(row => row.code), [0, 0, 0], JSON.stringify(rows));
    return { code, rows, doc: fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : null };
  } finally { process.chdir(original); }
}

test('v6 管線存證綁定完整工程清單，發布一次並保留原始結果', async t => {
  const { code, rows, doc } = await recordSession(t, { repeat: true });
  assert.equal(rows[3].code, 0);
  assert.equal(rows[3].result.roundIndex, 0);
  assert.deepEqual(rows[3].result.result, { passed: 1, failed: 0, blocked: 1, notRun: 0 });
  assert.deepEqual(doc.rounds[0].engineeringChecks, ['one', 'two']);
  assert.equal(doc.rounds[0].revision.dirtySha256, null);
  assert.equal(doc.rounds.length, 1);
  assert.equal(code, 2);
  assert.equal(rows[4].error, 'session-stopped');
});

test('v6 管線存證遇到其他寫入者的鎖立即停止，不在等待後發布舊快照', async t => {
  let lock, attempted = false;
  const open = fs.openSync;
  const hook = t.mock.method(fs, 'openSync', (name, flags, ...args) => {
    if (lock && name === lock && flags === 'wx') {
      if (attempted) fs.unlinkSync(lock);
      attempted = true;
    }
    return open(name, flags, ...args);
  });
  try {
    const { code, doc } = await recordSession(t, { change(f) {
      lock = path.join(f.assignments[0].outputDir, 'verification.json.lock');
      fs.writeFileSync(lock, 'owner');
    } });
    assert.equal(attempted, true);
    assert.equal(code, 2);
    assert.equal(doc, null);
    assert.equal(fs.readFileSync(lock, 'utf8'), 'owner');
  } finally { hook.mock.restore(); }
});

test('v6 管線存證重新核對未登記的其他執行者及相同實體的獨占權', async t => {
  for (const alias of [false, true]) {
    const { code, doc, rows } = await recordSession(t, { peer: true, change(f) {
      if (alias) {
        const targets = f.state.coordination.targets;
        targets.order = targets['product-P'];
        f.state.groups[1].assignmentSha256 = '0'.repeat(64);
      } else {
        f.state.groups[1].activity = 'running';
      }
      write(f.snapshot, f.state);
    } });
    assert.equal(rows[3].error, 'session-stopped');
    assert.equal(code, 2);
    assert.equal(doc, null);
  }
});

test('v6 管線存證拒絕未授權、錯配、越權欄位、缺漏、重複、未知狀態及版本漂移', async t => {
  for (const options of [
    { allow: false }, { edit: p => { p.claimId = 'wrong'; } }, { edit: p => { p.dir = '..'; } },
    { edit: p => p.checks.pop() }, { edit: p => { p.checks[0].id = 'one'; } },
    { edit: p => { p.checks[1].status = 'skip'; } }, { edit: p => { p.checks[0].note = 'private'; } },
    { change: f => fs.writeFileSync(path.join(f.repo, 'drift'), 'changed') },
  ]) {
    const { code, rows, doc } = await recordSession(t, options);
    assert.equal(code, 2);
    assert.deepEqual(rows[3], { seq: 4, code: 2, error: 'session-stopped' });
    assert.equal(doc, null);
  }
});

test('v6 調度管線在同一程序預覽、領取、開始，逐次重讀原件並阻止失效預覽', async t => {
  const { sessionCommand } = await import('../scripts/lib/run-session.mjs');
  const f = coordinated(t, '報表');
  const args = ['--dir', f.root, '--run-id', f.plan.runId];
  const rows = [];
  const sequence = f.registry().sequence;
  /** 模擬宿主確認回執後才送出下一行。 */
  async function* host() {
    yield Buffer.from('{"seq":1,"action":"schedule","slots":1}\r\n');
    const apply = rows[0].result.token;
    yield Buffer.from(JSON.stringify({ seq: 2, action: 'schedule', slots: 1, apply }) + '\n');
    const { groupId, claimId } = rows[1].result.claims[0];
    yield Buffer.from(JSON.stringify({ seq: 3, action: 'start', group: groupId, claimId }) + '\n');
    yield Buffer.from(JSON.stringify({ seq: 4, action: 'schedule', slots: 1, apply }) + '\n');
  }
  assert.equal(await sessionCommand(args, host(), row => rows.push(row)), 2);
  assert.deepEqual(rows.map(row => row.code), [0, 0, 0, 2]);
  assert.equal(rows[2].result.groupId, '報表');
  assert.equal(rows[2].result.action, 'start');
  assert.equal(f.registry().sequence, sequence + 2);
  assert.equal(rows[3].result, undefined);
});

test('v6 調度管線拒絕不完整、過長、混輪、重複與工作端輸入，不回顯內容或擅自重試', async t => {
  const { sessionCommand } = await import('../scripts/lib/run-session.mjs');
  const f = coordinated(t);
  const args = ['--dir', f.root, '--run-id', f.plan.runId];
  const sequence = f.registry().sequence;
  const bad = [
    '{"seq":1,"action":"schedule","slots":1}',
    '{"seq":1,"action":"init","secret":"private-value"}\n',
    '{"seq":1,"seq":1,"action":"init"}\n',
    '{"seq":1,"action":"schedule","slots":1,"runId":"not-here"}\n',
    '{"seq":1,"action":"execute"}\n',
    '{"seq":2,"action":"schedule","slots":1}\n',
    ' '.repeat(16385) + '{"seq":1,"action":"schedule","slots":1}\n',
  ];
  for (const input of bad) {
    const rows = [];
    assert.equal(await sessionCommand(args, Readable.from([Buffer.from(input)]), row => rows.push(row)), 2);
    assert.deepEqual(rows, [{ seq: 1, code: 2, error: 'session-stopped' }]);
  }
  const rows = [];
  const line = Buffer.from('{"seq":1,"action":"schedule","slots":1}\n');
  const split = [line.subarray(0, 5), line.subarray(5), line, line];
  assert.equal(await sessionCommand(args, Readable.from(split), row => rows.push(row)), 2);
  assert.deepEqual(rows.map(row => row.code), [0, 2]);
  assert.equal(f.registry().sequence, sequence);
  const previous = process.env.BDD_HANDOFF_DIR;
  try {
    process.env.BDD_HANDOFF_DIR = f.root;
    await assert.rejects(sessionCommand(args, Readable.from([line])), /工作端/);
  } finally {
    if (previous === undefined) delete process.env.BDD_HANDOFF_DIR;
    else process.env.BDD_HANDOFF_DIR = previous;
  }
});

test('v6 schedule 依剩餘容量與共用資源選組，候選、觀察及名額變更使預覽失效', t => {
  const f = coordinated(t);
  const preview = f.query('schedule', '--slots', '1');
  assert.equal(preview.omitted, 1);
  assert.throws(() => f.query('schedule', '--slots', '2', '--apply', preview.token), /預覽/);
  f.state.groups[1].readyResources = [];
  f.save();
  const next = f.query('schedule', '--slots', '1');
  assert.ok(next.needs.length);
  assert.throws(() => f.query('schedule', '--slots', '1', '--apply', preview.token), /預覽/);
  f.assignments[0].agent = 'new-owner';
  f.save();
  assert.throws(() => f.query('schedule', '--slots', '1', '--apply', next.token), /預覽/);
  assert.equal(f.registry().sequence, 1);
  f.state.groups[1].readyResources = f.writer.resources.map(r => r.id);
  f.writer.browser.isolationId = 'product';
  f.save();
  const shared = f.query('schedule', '--slots', '3');
  assert.deepEqual(shared.selected.map(x => x.groupId), ['product']);
  assert.equal(shared.firstGap.reason, 'target-busy');
});

test('v6 schedule 未接入調度不領取，拒絕不明確參數、未授權與錯誤輪次', t => {
  const f = fixture(t);
  const manual = f.query('schedule', '--slots', '2');
  assert.equal(manual.stage, 'manual');
  assert.equal(manual.token, null);
  for (const flags of [[], ['--slots', '0'], ['--slots', '1', '--slots', '1'],
    ['--slots', '1', '--preview', '--apply', 'a'.repeat(64)], ['--slots', '1', '--apply', 'x']]) {
    assert.throws(() => f.query('schedule', ...flags));
  }
  assert.throws(() => runQuery(['schedule', '--dir', f.root, '--run-id', 'R-wrong', '--slots', '1']), /identity/);
  const c = coordinated(t);
  c.state.groups.forEach(g => { g.authorized = false; });
  c.save();
  const blocked = c.query('schedule', '--slots', '2');
  assert.equal(blocked.stage, 'blocked');
  assert.deepEqual(blocked.selected, []);
  assert.equal(blocked.firstGap.reason, 'authorization');
  assert.equal(blocked.token, null);
});

test('v6 schedule 途中快照改變，保留已發布的領取，停止後續操作', t => {
  const f = coordinated(t);
  const preview = f.query('schedule', '--slots', '2');
  const link = fs.linkSync;
  const intercepted = t.mock.method(fs, 'linkSync', (src, dest) => {
    link(src, dest);
    fs.appendFileSync(f.snapshot, ' ');
  });
  let output;
  const log = t.mock.method(console, 'log', line => { output = JSON.parse(line); });
  try {
    assert.equal(runQuery(['schedule', '--dir', f.root, '--run-id', f.plan.runId,
      '--slots', '2', '--apply', preview.token]), 1);
  } finally { log.mock.restore(); intercepted.mock.restore(); }
  assert.equal(output.status, 'partial');
  assert.equal(output.claims.length, 1);
  assert.equal(output.stoppedAt, 'create');
  assert.equal(f.registry().claims.get(output.claims[0].claimId).phase, 'claim');
  assert.equal(f.registry().sequence, 2);
});

test('v6 schedule 保留待查寫入與中斷占用，只讓獨立工作使用剩餘名額', t => {
  const f = coordinated(t);
  const { claimId } = f.call('claim', 1);
  const flags = ['--claim-id', claimId];
  f.call('start', 1, ...flags);
  f.call('begin-write', 1, ...flags, '--operation', 'f'.repeat(64), '--resource', 'order');
  f.call('interrupt', 1, ...flags);
  const preview = f.query('schedule', '--slots', '2');
  assert.equal(preview.available, 1);
  assert.equal(preview.firstGap.action, 'verify-write');
  assert.deepEqual(preview.selected.map(x => x.groupId), ['product']);
  const previous = process.env.BDD_HANDOFF_DIR;
  try {
    process.env.BDD_HANDOFF_DIR = f.root;
    assert.throws(() => f.query('schedule', '--slots', '2', '--apply', preview.token), /工作端/);
  } finally {
    if (previous === undefined) delete process.env.BDD_HANDOFF_DIR;
    else process.env.BDD_HANDOFF_DIR = previous;
  }
  assert.equal(f.registry().claims.size, 1);
  const result = f.query('schedule', '--slots', '2', '--apply', preview.token);
  assert.equal(result.claims[0].groupId, 'product');
  assert.equal(f.registry().claims.get(claimId).pending, 'f'.repeat(64));
});

test('v6 schedule 全組核對完畢只送審，預覽不簽核也不發布事件', t => {
  const f = coordinated(t);
  for (const i of [0, 1, 2]) {
    const { claimId } = f.call('claim', i);
    f.call('start', i, '--claim-id', claimId);
    f.complete(i);
    f.call('finish', i, '--claim-id', claimId);
  }
  const sequence = f.registry().sequence;
  const preview = f.query('schedule', '--slots', '2');
  assert.equal(preview.stage, 'review-results');
  assert.equal(preview.token, null);
  assert.equal(f.registry().sequence, sequence);
});

test('v6 batch 單一快照查多項，保留既有 JSON 和報告格式且不占用', t => {
  const f = coordinated(t);
  const file = path.join(f.root, 'queries.json');
  const operations = [
    { id: 'queue', action: 'next', args: ['--brief'] },
    { id: 'summary', action: 'summary', args: ['--role', 'worker', '--group', 'create'] },
    { id: 'report', action: 'report', args: [] },
  ];
  write(file, { version: 1, runId: f.plan.runId, operations });
  const expected = operations.map(({ action, args }) => f.query(action, ...args));
  const output = f.query('batch', '--file', file);
  assert.deepEqual(output.results.map(r => r.output), expected);
  assert.equal(f.registry().claims.size, 0);
});

test('v6 explain 同輪整合 profile、派工與等待，缺交接不補零', t => {
  const f = coordinated(t);
  const start = new Date(Date.now() - 30000).toISOString();
  f.state.approvedAt = new Date(Date.now() - 20000).toISOString();
  f.save();
  const { claimId } = f.call('claim', 0);
  f.call('start', 0, '--claim-id', claimId);
  f.call('first-operation', 0, '--claim-id', claimId, '--at', new Date().toISOString());
  write(path.join(f.root, 'profile.json'), { version: 1, runId: f.plan.runId, startedAt: start,
    endedAt: new Date().toISOString(), spans: [] });
  const data = f.query('explain');
  assert.equal(data.timing.firstMs, f.query('timing', '--brief').firstMs);
  assert.equal(data.profile.wallClockMs, data.profile.unmeasuredMs);
  assert.equal(data.intervals.lastToDeliveryMs, null);
  assert.doesNotMatch(JSON.stringify(data), /claimId|outputDir|apiUrl/);
});

/** 以舊契約逐組完成，保留每組的授權、證據及獨立結案事件。 */
function closedRun(t, f = coordinated(t), started = () => {}) {
  for (const i of [0, 1, 2]) {
    const { claimId } = f.call('claim', i);
    f.call('start', i, '--claim-id', claimId);
    started(i, claimId);
    f.complete(i);
    f.call('finish', i, '--claim-id', claimId);
  }
  return f;
}

/** 直接檢查整輪入口的退出碼與 JSON 回執。 */
function reviewRun(f, ...args) {
  let output;
  const code = runQuery(['finish', '--dir', f.root, '--run-id', f.plan.runId, ...args], row => { output = row; });
  return { code, ...output };
}

/** 用兩個實體工作樹、獨立計畫與同一登記簿測試跨輪交接。 */
async function closeoutPipeline(t, fault = '') {
  const { pipelineCommand } = await import('../scripts/lib/run-session.mjs');
  const runs = [fixture(t), fixture(t)];
  const queue = runs.map((f, index) => {
    const { plan, assignments, state } = f;
    for (const other of assignments.slice(1)) fs.rmSync(other.outputDir, { recursive: true });
    assignments.length = state.groups.length = plan.groups.length = 1;
    const runId = plan.runId = state.runId = assignments[0].runId = 'close-' + index;
    const approvedPlanSha256 = state.approvedPlanSha256 = assignments[0].approvedPlan.sha256 =
      write(assignments[0].approvedPlan.path, plan);
    f.save();
    return { runId, dir: f.root, approvedPlanSha256 };
  });
  const before = process.env.BDD_RUN_REGISTRY_DIR;
  process.env.BDD_RUN_REGISTRY_DIR = path.join(runs[0].root, 'registry');
  t.after(() => {
    if (before === undefined) delete process.env.BDD_RUN_REGISTRY_DIR;
    else process.env.BDD_RUN_REGISTRY_DIR = before;
  });
  const rows = [];
  const last = () => rows.at(-1).result;
  const report = f => path.join(f.root, 'RUN-REPORT.md');
  /** 按實際回執才交付下一個封包，每次失敗均不得進入下一輪。 */
  async function* host() {
    for (const f of runs) {
      const { runId } = f.plan;
      let seq = 0;
      const line = (action, fields = {}) => Buffer.from(JSON.stringify({ seq: ++seq, runId, action, ...fields }) + '\n');
      yield line('init');
      f.state.coordination = { ...last(), version: 1, allParticipants: true,
        targets: { 'api-5410': 'api:localhost:5000', 'product-P': 'catalog:tenant:product-p' } };
      f.save();
      if (fault === 'skip-plan') yield line('schedule', { slots: 1 });
      yield line('plan', fault === 'inject' ? { dir: 'secret' } : {});
      assert.equal(last().status, 'planned');
      assert.equal(last().approvedPlanSha256, f.state.approvedPlanSha256);
      if (fault === 'withdraw') { f.state.groups[0].authorized = false; f.save(); }
      yield line('schedule', { slots: 1 });
      const group = f.assignments[0].groupId;
      yield line('dispatch', { slots: 1, group, apply: last().token });
      const claimId = last().start.claimId;
      if (fault === 'early') yield line('closeout');
      f.complete(0, 'Product visible');
      yield line('finish', { group, claimId });
      assert.equal(last().action, 'finish');
      assert.equal(rows.at(-1).explain.runId, runId);
      assert.equal(rows.at(-1).explain.profile.counts.cliCalls, f === runs[0] ? 1 : 0);
      if (fault === 'skip-preview') yield line('closeout', { apply: reviewRun(f).token });
      if (fault === 'next') yield Buffer.from(JSON.stringify({ seq: 1, runId: runs[1].plan.runId, action: 'init' }) + '\n');
      yield line('closeout');
      const preview = last();
      assert.equal(preview.eligibleForReview, true);
      assert.equal(preview.token, reviewRun(f).token);
      assert.equal(fs.existsSync(report(f)), false);
      if (fault === 'eof') return;
      if (fault === 'evidence') fs.appendFileSync(path.join(f.assignments[0].outputDir, 'REPORT.md'), 'changed');
      if (fault === 'revision') fs.appendFileSync(path.join(f.repo, 'source.ts'), 'changed');
      if (fault === 'plan') fs.appendFileSync(f.assignments[0].approvedPlan.path, ' ');
      if (fault === 'occupied') fs.writeFileSync(report(f), 'prior');
      if (fault === 'repeat-preview') yield line('closeout');
      if (fault === 'registry') {
        const file = path.join(process.env.BDD_RUN_REGISTRY_DIR,
          String(rows.at(-2).result.sequence).padStart(12, '0') + '.json');
        fs.appendFileSync(file, ' ');
      }
      yield line('closeout', { apply: fault === 'wrong-token' ? '0'.repeat(64) : preview.token });
    }
  }
  if (fault === 'wrong-plan') queue[0].approvedPlanSha256 = '0'.repeat(64);
  if (fault === 'missing-hash') delete queue[1].approvedPlanSha256;
  if (fault === 'invalid-hash') queue[1].approvedPlanSha256 = [queue[1].approvedPlanSha256];
  const args = ['--rounds', '2', '--queue', JSON.stringify(queue), '--closeout'];
  if (fault === 'unexpected-hash') args.pop();
  const code = await pipelineCommand(args, host(), row => rows.push(row));
  return { code, rows, files: runs.map(f => fs.existsSync(report(f)) && fs.readFileSync(report(f), 'utf8')) };
}

test('M4 closeout 單一管線重驗、結案預覽與確認保存兩輪，沿用單步權杖契約', async t => {
  const { code, rows, files } = await closeoutPipeline(t);
  assert.equal(code, 0, JSON.stringify(rows.map(r => [r.seq, r.code, r.error, r.result?.issue])));
  assert.deepEqual(rows.map(r => r.seq), [1,2,3,4,5,6,7,1,2,3,4,5,6,7]);
  for (const i of [0, 1]) {
    assert.equal(rows[i * 7 + 6].result.status, 'draft-saved');
    assert.equal(files[i], rows[i * 7 + 5].result.draft);
    assert.equal(rows[i * 7 + 6].result.reportSha256, createHash('sha256').update(files[i]).digest('hex'));
    assert.match(files[i], new RegExp('close-' + i));
  }
});

test('M4 closeout 佇列須完整指定每輪核准摘要，原模式禁止附帶', async t => {
  for (const fault of ['missing-hash', 'invalid-hash', 'unexpected-hash']) {
    await assert.rejects(closeoutPipeline(t, fault), /多輪參數/);
  }
});

for (const fault of ['skip-plan', 'wrong-plan', 'inject', 'withdraw', 'early', 'skip-preview', 'next',
  'eof', 'evidence', 'revision', 'plan', 'occupied', 'registry', 'repeat-preview', 'wrong-token']) {
  test('M4 closeout 拒絕錯序、跨輪或失效的核准和證據：' + fault, async t => {
    const { code, rows, files } = await closeoutPipeline(t, fault);
    assert.notEqual(code, 0);
    const stop = { 'skip-plan': 2, 'wrong-plan': 2, inject: 2, withdraw: 3, early: 5, 'skip-preview': 6, next: 6 };
    assert.equal(rows.at(-1).seq, stop[fault] ?? 7);
    assert.ok(rows.every(row => row.runId === 'close-0'));
    assert.deepEqual(files, [fault === 'occupied' ? 'prior' : false, false]);
    assert.ok(!JSON.stringify(rows.at(-1)).includes('secret'));
  });
}

test('M3 多組預覽合併三案但仍須獨立審查，套用只發布一次報告草稿', t => {
  const f = closedRun(t);
  const before = f.registry().sequence;
  const file = path.join(f.root, 'RUN-REPORT.md');
  const preview = reviewRun(f, '--preview');
  assert.equal(preview.code, 0);
  assert.equal(preview.eligibleForReview, true);
  assert.equal(preview.next, 'review-report');
  assert.equal(preview.counts.passed, 3);
  assert.equal(preview.groups.length, 3);
  assert.equal(preview.groups[2].items[0].id, 'OR-03');
  assert.match(preview.draft, /OR-01/);
  assert.match(preview.token, /^[0-9a-f]{64}$/);
  assert.equal(fs.existsSync(file), false);
  assert.equal(reviewRun(f, '--preview').token, preview.token);
  const published = reviewRun(f, '--apply', preview.token);
  assert.equal(published.code, 0);
  assert.equal(published.status, 'draft-saved');
  assert.equal(published.reportSha256, hash(file));
  assert.equal(fs.readFileSync(file, 'utf8'), preview.draft);
  assert.throws(() => reviewRun(f, '--apply', preview.token));
  assert.equal(f.registry().sequence, before);
});

test('M3 同一候選的連結工作樹可合併，仍需各自核對版本', t => {
  const f = coordinated(t);
  const other = path.join(f.root, 'linked', path.basename(f.repo));
  execFileSync('git', ['worktree', 'add', '--detach', '--quiet', other, 'HEAD'],
    { cwd: f.repo, windowsHide: true, stdio: 'pipe' });
  f.plan.groups[0].repo = other;
  Object.assign(f.assignments[0].target, { repo: other, workDir: other });
  f.state.approvedPlanSha256 = write(path.join(f.root, 'approved-plan.json'), f.plan);
  for (const a of f.assignments) a.approvedPlan.sha256 = f.state.approvedPlanSha256;
  f.save();
  const complete = f.complete;
  f.complete = i => {
    complete(i);
    if (i !== 0) return;
    const file = path.join(f.folder(f.assignments[i]), 'result.json');
    const result = JSON.parse(fs.readFileSync(file));
    result.scenarios[0].id = 'or-01';
    f.state.groups[i].resultSha256 = write(file, result);
    f.save();
  };
  const preview = reviewRun(closedRun(t, f));
  assert.equal(preview.eligibleForReview, true, preview.issue);
  assert.equal(preview.counts.passed, 3);
  assert.equal(preview.groups[0].items[0].evidencePointer, '/scenarios/0/evidence');
});

test('M3 整輪逐筆確認已寫入的回查原件與登記，附件和原件變動都拒絕', t => {
  const f = coordinated(t);
  const folder = f.folder(f.writer);
  const records = ['a', 'b'].map(key => ({ operation: key.repeat(64), evidence: 'lookup-' + key + '.json' }));
  closedRun(t, f, (i, claimId) => {
    if (i !== 1) return;
    for (const { operation, evidence } of records) {
      f.call('begin-write', i, '--claim-id', claimId, '--resource', 'order', '--operation', operation);
      const evidenceSha256 = write(path.join(folder, evidence), { matches: 1 });
      write(path.join(folder, 'write-' + operation + '.json'),
        { operation, claimId, checked: true, evidence, evidenceSha256, outcome: 'committed' });
      f.call('resolve-write', i, '--claim-id', claimId);
    }
  });
  const preview = reviewRun(f);
  assert.equal(preview.code, 0);
  assert.ok(!JSON.stringify(preview).includes(records[0].operation));
  const attachment = path.join(folder, records[0].evidence);
  fs.appendFileSync(attachment, ' ');
  assert.equal(reviewRun(f).code, 1);
  assert.throws(() => reviewRun(f, '--apply', preview.token));
  write(attachment, { matches: 1 });
  fs.unlinkSync(path.join(folder, 'write-' + records[1].operation + '.json'));
  assert.equal(reviewRun(f).token, undefined);
});

test('M3 整輪缺證、中斷、待查寫入和未完成均不得放行或改動登記', t => {
  const f = coordinated(t);
  const { claimId } = f.call('claim', 1);
  f.call('start', 1, '--claim-id', claimId);
  f.call('begin-write', 1, '--claim-id', claimId, '--resource', 'order', '--operation', 'c'.repeat(64));
  f.call('interrupt', 1, '--claim-id', claimId);
  const before = f.registry().sequence;
  const preview = reviewRun(f, '--preview');
  assert.equal(preview.code, 1);
  assert.equal(preview.eligibleForReview, false);
  assert.equal(preview.next, 'verify-write');
  assert.equal(preview.token, undefined);
  assert.equal(preview.counts['not-run'], 3);
  assert.ok(preview.cleanup.some(g => g.groupId === 'create'));
  assert.equal(f.registry().sequence, before);
  assert.equal(JSON.stringify(preview).includes('c'.repeat(64)), false);
});

test('M3 更換報告內容、移除證據、變更候選後舊預覽一律失效', t => {
  const f = closedRun(t);
  const receipt = reviewRun(f, '--preview');
  const report = path.join(f.assignments[0].outputDir, 'REPORT.md');
  fs.appendFileSync(report, '補記');
  assert.throws(() => reviewRun(f, '--apply', receipt.token));
  const verification = path.join(f.assignments[0].outputDir, 'verification.json');
  const bytes = fs.readFileSync(verification);
  fs.unlinkSync(verification);
  const missing = reviewRun(f, '--preview');
  assert.equal(missing.code, 1);
  assert.ok(missing.counts.passed < 3);
  assert.equal(missing.token, undefined);
  fs.writeFileSync(verification, bytes);
  fs.appendFileSync(path.join(f.repo, f.plan.groups[0].scenarios[0].feature), '\n');
  assert.equal(reviewRun(f, '--preview').code, 1);
  assert.throws(() => reviewRun(f, '--apply', receipt.token));
  assert.equal(fs.existsSync(path.join(f.root, 'RUN-REPORT.md')), false);
});

test('M3 整輪不接受冒充主控、重複旗標或單組混用', t => {
  const f = fixture(t);
  for (const args of [['--preview','--preview'],['--preview','--group','product'],['--apply','bad'],
    ['--apply','d'.repeat(64),'--preview'],['--preview','--run-id',f.plan.runId]]) {
    assert.throws(() => reviewRun(f, ...args));
  }
  const old = process.env.BDD_HANDOFF_DIR;
  process.env.BDD_HANDOFF_DIR = f.root;
  try { assert.throws(() => reviewRun(f, '--preview')); }
  finally { if (old === undefined) delete process.env.BDD_HANDOFF_DIR; else process.env.BDD_HANDOFF_DIR = old; }
});

test('M3 部分失敗保留失敗計數，缺少登記也不能冒充整輪已完成', t => {
  const f = fixture(t);
  f.complete(0);
  const a = f.assignments[0];
  const result = path.join(f.folder(a), 'result.json');
  const verification = path.join(a.outputDir, 'verification.json');
  const submission = JSON.parse(fs.readFileSync(result));
  const record = JSON.parse(fs.readFileSync(verification));
  assert.equal(reviewRun(f).token, undefined);
  submission.scenarios[0].status = 'failed';
  submission.scenarios[0].reason = '內容不符';
  Object.assign(record.rounds[0].result, { passed: 0, failed: 1 });
  write(verification, record);
  f.state.groups[0].resultSha256 = write(result, submission);
  f.save();
  const preview = reviewRun(f);
  assert.equal(preview.code, 1);
  assert.equal(preview.counts.failed, 1);
  assert.equal(preview.counts['not-run'], 2);
  assert.equal(preview.token, undefined);
});

test('M3 不合併不同服務版本，未改變案例也須重新送審', t => {
  const f = coordinated(t);
  f.assignments[0].target.serviceVersion = 'other';
  f.assignments[0].resources.find(r => r.id === 'api-5410').id = 'api-other';
  f.state.groups[0].readyResources = f.assignments[0].resources.map(r => r.id);
  f.state.coordination.targets['api-other'] = 'api:localhost:5001';
  f.state.groups[0].serviceVersion = 'other';
  f.save();
  for (const i of [0, 1, 2]) {
    const { claimId } = f.call('claim', i);
    f.call('start', i, '--claim-id', claimId);
    f.complete(i);
    if (i === 0) {
      const file = path.join(f.folder(f.assignments[i]), 'result.json');
      const result = JSON.parse(fs.readFileSync(file));
      result.execution.serviceVersion = 'other';
      f.state.groups[i].resultSha256 = write(file, result);
      f.save();
    }
    f.call('finish', i, '--claim-id', claimId);
  }
  const preview = reviewRun(f);
  assert.equal(preview.issue, 'mixed-versions');
  assert.equal(preview.code, 1);
  assert.equal(preview.token, undefined);
});

test('M2 independent shared readers coexist, replay never grants again and finish verifies the submitted attempt', t => {
  const f = coordinated(t);
  const writer = f.call('claim', 1);
  const flags = ['--claim-id', writer.claimId];
  assert.throws(() => f.call('claim', 1), /claimed/);
  const first = f.call('claim', 0);
  assert.notEqual(first.claimId, writer.claimId);
  assert.throws(() => f.call('start', 0, ...flags), /does not belong/);
  f.call('start', 1, ...flags);
  assert.throws(() => f.call('start', 1, ...flags), /transition/);
  assert.throws(() => f.call('finish', 1, ...flags), /completion/);
  f.complete();
  assert.notEqual(f.inspect().groups[2].status, 'ready');
  f.call('finish', 1, ...flags);
  assert.equal(f.inspect().groups[2].status, 'ready');
  assert.throws(() => f.call('finish', 1, ...flags), /closed/);
  assert.equal(f.registry().sequence, 5);
});

test('M2 interrupted create requires business-key reconciliation and a full stop receipt before handoff', t => {
  const f = coordinated(t);
  const { claimId } = f.call('claim', 1);
  const flags = ['--claim-id', claimId];
  f.call('start', 1, ...flags);
  const operation = 'c'.repeat(64);
  const begin = () => f.call('begin-write', 1, ...flags, '--resource', 'order', '--operation', operation);
  f.state.groups[1].activity = 'running';
  f.save();
  let orders = 0;
  begin();
  orders++;
  assert.throws(() => { begin(); orders++; }, /already recorded/);
  const before = f.registry().sequence;
  const preview = f.query('resume', '--preview', '--group', 'create');
  assert.equal(preview.preview[0].action, 'verify-write');
  assert.equal(f.registry().sequence, before);
  f.call('interrupt', 1, ...flags);
  const folder = f.folder(f.writer);
  f.complete();
  const proof = { contractVersion: 1, requestId: claimId, groupId: 'create', attempt: 1, runId: f.plan.runId,
    resources: f.writer.resources.map(({ id }) => ({ id, released: true })), testProcessesStopped: true,
    savedResult: 'coordination/attempt-1/result.json', reason: 'checked processes and resources' };
  const release = () => f.call('release', 1, ...flags);
  const stop = path.join(folder, 'resource-release.json');
  write(stop, proof);
  assert.throws(release, /unresolved/);
  const evidence = 'lookup.json';
  const evidenceSha256 = write(path.join(folder, evidence), { matches: orders });
  const reply = { operation, claimId, checked: true, evidence, evidenceSha256, outcome: 'committed' };
  const record = path.join(folder, 'write-' + operation + '.json');
  write(record, { ...reply, evidenceSha256: '0'.repeat(64) });
  assert.throws(() => f.call('resolve-write', 1, ...flags), /evidence/);
  write(record, reply);
  f.call('resolve-write', 1, ...flags);
  write(stop, { ...proof, requestId: 'another' });
  assert.throws(release, /confirmation/);
  write(stop, { ...proof, resources: [] });
  assert.throws(release, /resource release/);
  write(stop, proof);
  release();
  assert.throws(() => f.call('claim', 1), /new-attempt/);
  f.writer.attempt = f.state.groups[1].attempt = 2;
  f.state.groups[1].activity = 'idle';
  f.save();
  const next = f.call('claim', 1);
  const newFlags = ['--claim-id', next.claimId];
  f.call('start', 1, ...newFlags);
  assert.throws(() => {
    f.call('begin-write', 1, ...newFlags, '--resource', 'order', '--operation', operation);
    orders++;
  }, /already recorded/);
  assert.equal(orders, 1);
});

test('M2 refuses stale versions, mixed coordination, missing targets and inactive snapshots', t => {
  const f = coordinated(t);
  f.state.coordination.allParticipants = false;
  f.save();
  assert.throws(() => f.call('claim', 0), /participation/);
  f.state.coordination.allParticipants = true;
  const target = f.state.coordination.targets.order;
  delete f.state.coordination.targets.order;
  f.save();
  assert.throws(() => f.call('claim', 1), /Missing shared target/);
  f.state.coordination.targets.order = target;
  f.save();
  const { claimId } = f.call('claim', 1);
  f.writer.target.serviceVersion = 'v2';
  f.state.groups[1].serviceVersion = 'v2';
  for (const a of f.assignments) a.target.serviceVersion = 'v2';
  f.save();
  assert.throws(() => f.call('start', 1, '--claim-id', claimId), /binding changed/);
  assert.equal(f.inspect().groups[1].reason, 'claim-drift');
  f.state.validUntil = f.state.observedAt;
  f.save();
  assert.throws(() => f.call('claim', 0), /Not ready/);
  assert.equal(f.registry().sequence, 2);
});

test('M2 separate runs with different local IDs cannot take the same physical writer', t => {
  const f = coordinated(t);
  f.call('claim', 1);
  const second = fixture(t);
  second.plan.runId += '-second';
  second.state.runId = second.plan.runId;
  const sha = write(path.join(second.root, 'approved-plan.json'), second.plan);
  second.state.approvedPlanSha256 = sha;
  for (const a of second.assignments) {
    a.runId = second.plan.runId;
    a.approvedPlan.sha256 = sha;
    a.browser.isolationId += '-second';
  }
  second.state.coordination = structuredClone(f.state.coordination);
  second.state.coordination.targets['product-P'] = second.state.coordination.targets.order;
  second.state.groups[1].activity = 'idle';
  second.save();
  assert.equal(second.inspect().groups[0].reason, 'target-busy');
});

function workerReply(worker, message) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      worker.off('message', received);
      worker.off('error', failed);
      worker.off('exit', exited);
      clearTimeout(timer);
    };
    const received = value => { cleanup(); resolve(value); };
    const failed = error => { cleanup(); reject(error); };
    const exited = code => failed(Error('Claim worker exited before replying: ' + code));
    const timer = setTimeout(() => failed(Error('Claim worker timed out')), 30000);
    worker.once('message', received);
    worker.once('error', failed);
    worker.once('exit', exited);
    if (message) worker.send(message, error => { if (error) failed(error); });
  });
}

test('M2 two-process claim race grants exactly one reservation per round', { timeout: 180000 }, async t => {
  const f = coordinated(t);
  const workers = await Promise.all([0, 1].map(async () => {
    const worker = fork(fileURLToPath(new URL('./run-claim-worker.mjs', import.meta.url)), [], {
      execArgv: [], windowsHide: true,
    });
    t.after(async () => {
      if (worker.exitCode !== null || worker.signalCode !== null) return;
      const exit = once(worker, 'exit');
      worker.kill();
      await exit;
    });
    assert.equal(await workerReply(worker), 'ready');
    return worker;
  }));
  const rounds = process.env.BDD_CLAIM_STRESS === '1' ? 100 : 2;
  for (let i = 0; i < rounds; i++) {
    if (i) {
      process.env.BDD_RUN_REGISTRY_DIR = path.join(f.root, 'round-' + i);
      Object.assign(f.state.coordination, initRegistry());
      write(f.snapshot, f.state);
    }
    const message = { dir: process.env.BDD_RUN_REGISTRY_DIR, args: f.args('claim', 1) };
    const results = await Promise.all(workers.map(worker => workerReply(worker, message)));
    assert.equal(results.filter(r => r.won).length, 1, JSON.stringify(results));
    assert.match(results.find(r => !r.won).error, /Registry changed|claimed/);
    const winner = results.find(r => r.won);
    const registry = f.registry();
    assert.equal(registry.sequence, 2);
    assert.equal(winner.sequence, 1);
    assert.equal(registry.claims.get(winner.claimId).assignmentHash, f.state.groups[1].assignmentSha256);
  }
});

test('M2 a negative lookup cannot reopen a write while the original process might still be running', t => {
  const f = coordinated(t);
  const { claimId } = f.call('claim', 1);
  const flags = ['--claim-id', claimId];
  f.call('start', 1, ...flags);
  const operation = 'a'.repeat(64);
  f.call('begin-write', 1, ...flags, '--resource', 'order', '--operation', operation);
  const folder = f.folder(f.writer);
  const evidence = 'lookup.json';
  const evidenceSha256 = write(path.join(folder, evidence), { matches: 0 });
  write(path.join(folder, 'write-' + operation + '.json'),
    { operation, claimId, evidence, evidenceSha256, checked: true, outcome: 'absent' });
  const resolve = () => f.call('resolve-write', 1, ...flags);
  assert.throws(resolve, /Confirm stop/);
  f.call('interrupt', 1, ...flags);
  assert.throws(resolve, /resource-release/);
  assert.equal(f.registry().writes.get(operation), 'pending');
  f.complete();
  write(path.join(folder, 'resource-release.json'), {
    contractVersion: 1, requestId: claimId, groupId: 'create', attempt: 1, runId: f.plan.runId,
    resources: f.writer.resources.map(({ id }) => ({ id, released: true })), testProcessesStopped: true,
    savedResult: 'coordination/attempt-1/result.json', reason: 'stopped and checked',
  });
  resolve();
  assert.equal(f.registry().writes.has(operation), false);
  assert.equal(f.inspect().groups[1].reason, 'confirm-stop');
});

test('M2 changes to shared targets and damage to the latest event stop handoff', t => {
  const f = coordinated(t);
  const { claimId } = f.call('claim', 1);
  f.state.coordination.targets.order = 'another-tenant:order';
  f.save();
  assert.equal(f.inspect().groups[1].reason, 'claim-drift');
  assert.throws(() => f.call('start', 1, '--claim-id', claimId), /binding changed/);
  const latest = path.join(f.registry().dir, '000000000001.json');
  const envelope = JSON.parse(fs.readFileSync(latest));
  envelope.event.locks = [];
  write(latest, envelope);
  assert.throws(f.inspect, /checksum/);
});

test('handoff 自動沿用成功的 claim、start 與首次操作，拒絕的操作不入帳', t => {
  const f = coordinated(t);
  f.state.groups[0].prerequisites = [{ id: 'api', at: f.state.observedAt }];
  f.save();
  const sent = f.query('handoff', '--dispatch', '--group', 'product', '--attempt', '1');
  const previous = process.env.BDD_HANDOFF_DIR;
  process.env.BDD_HANDOFF_DIR = sent.workerDir;
  t.after(() => {
    if (previous === undefined) delete process.env.BDD_HANDOFF_DIR;
    else process.env.BDD_HANDOFF_DIR = previous;
  });
  const { claimId } = f.call('claim', 0);
  const flags = ['--claim-id', claimId];
  f.call('start', 0, ...flags);
  assert.throws(() => f.call('first-operation', 0, ...flags, '--at', 'invalid'));
  assert.equal(f.query('handoff').groups[0].startToFirstMs, null);
  f.call('first-operation', 0, ...flags, '--at', new Date().toISOString());
  const row = f.query('handoff').groups[0];
  assert.equal(row.firstSource, 'registry');
  for (const ms of [row.readyToClaimMs, row.claimToStartMs, row.startToFirstMs]) assert.ok(Number.isFinite(ms));
  assert.equal(row.readyToClaimMs + row.claimToStartMs + row.startToFirstMs, f.query('timing').first.waitMs);
});

test('M3 measures actual operations, independent waits, frozen observations and report output', t => {
  const f = coordinated(t);
  const base = Date.parse(f.state.observedAt);
  f.state.approvedAt = new Date(base - 6000).toISOString();
  f.state.groups[0].prerequisites = [{ id: 'api', at: new Date(base - 1000).toISOString() }, { id: 'product', at: f.state.observedAt }];
  f.state.groups[1].prerequisites = [{ id: 'order', at: new Date(base - 5000).toISOString() }];
  f.save();
  const begin = i => {
    const { claimId } = f.call('claim', i);
    f.call('start', i, '--claim-id', claimId);
    return at => f.call('first-operation', i, '--claim-id', claimId, '--at', at);
  };
  const product = begin(0);
  assert.throws(() => product(f.state.observedAt), /unique first/);
  assert.throws(() => product('not-a-date'), /timestamp/);
  const first = new Date().toISOString();
  product(first);
  assert.throws(() => product(first), /unique first/);
  const create = begin(1);
  const second = new Date().toISOString();
  create(second);
  delete f.state.groups[1].prerequisites;
  f.save();
  const sequence = f.registry().sequence;
  const timing = f.query('timing', '--brief');
  assert.equal(timing.attempts, undefined);
  assert.equal(timing.firstMs, Date.parse(first) - base + 6000);
  assert.equal(timing.first.scenarioId, 'OR-01');
  assert.equal(timing.first.lastPrerequisite, 'product');
  assert.equal(timing.longest.groupId, 'create');
  assert.equal(timing.longest.waitMs, Date.parse(second) - base + 5000);
  assert.equal(timing.pending, 1);
  assert.match(f.run('report').stdout, /OR-01.*OR-02.*待定 1/);
  assert.equal(f.registry().sequence, sequence);
});

test('M3 limits summary scope, rejects ambiguous roles and never estimates missing time', t => {
  const f = coordinated(t);
  const worker = f.run('summary', '--role', 'worker', '--group', 'product');
  const parsed = JSON.parse(worker.stdout);
  assert.equal(parsed.action, 'check-and-claim');
  assert.deepEqual(parsed.items, ['OR-01']);
  assert.doesNotMatch(worker.stdout, /OR-02|credentialRef|apiUrl|outputDir|claimId|registryId/);
  const main = f.query('summary', '--role', 'coordinator');
  assert.equal(main.firstReady, 'product');
  assert.equal(main.gaps[0].reason, 'dependency');
  assert.throws(() => f.query('summary', '--role', 'worker'), /worker/);
  assert.throws(() => f.query('summary', '--role', 'coordinator', '--group', 'create'), /coordinator/);
  f.state.groups[0].prerequisites = [{ id: 'future', at: f.state.validUntil }];
  f.save();
  assert.throws(() => f.call('claim', 0), /prerequisite/);
  const { claimId } = f.call('claim', 1);
  f.call('start', 1, '--claim-id', claimId);
  assert.equal(f.query('timing').first, null);
  f.call('first-operation', 1, '--claim-id', claimId, '--at', new Date().toISOString());
  const timing = f.query('timing');
  assert.equal(timing.firstMs, null);
  assert.equal(timing.longest, null);
  assert.equal(timing.missing, 1);
  assert.match(f.query('report'), /未量測/);
});

test('M3 isolates timing history by plan and revision and distinguishes engineering-only runs', async () => {
  const { timings, reportLine } = await import('../scripts/lib/run-insights.mjs');
  const groupId = 'product';
  const assignment = { scenarios: [{ id: 'OR-01' }] };
  const context = {
    root: '/run', snapshot: {}, entries: new Map([[groupId, { assignment }]]),
    report: { runId: 'run', approvedPlanSha256: 'plan', groups: [{ groupId, attempt: 2, assignmentSha256: 'new', status: 'ready' }] },
    registry: { claims: new Map() },
  };
  const claim = { root: '/run', runId: 'run', planHash: 'plan', groupId, attempt: 1, scenarioId: 'OR-01',
    approvedAt: '2026-12-13T08:00:00Z', readyAt: '2026-12-13T08:00:03Z', firstAt: '2026-12-13T08:00:08Z',
    lastPrerequisite: 'product-P', phase: 'finish' };
  context.registry.claims.set('previous', claim);
  context.registry.claims.set('drift', { ...claim, attempt: 2, assignmentHash: 'old' });
  context.registry.claims.set('unrelated', { ...claim, planHash: 'other' });
  const data = timings(context);
  assert.equal(data.firstMs, 8000);
  assert.equal(data.measured, 1);
  assert.equal(data.attempts.length, 2);
  assert.equal(data.attempts[1].state, 'pending');
  context.report.issue = 'review-required';
  assert.match(reportLine(timings(context)), /需重審/);
  delete context.report.issue;
  context.registry.claims.clear();
  assignment.scenarios = [];
  assert.match(reportLine(timings(context)), /純工程/);
});

if (process.env.BDD_M3_LIVE === '1') {
  const { liveRun } = await import('./run-live.mjs');
  test('M3 live API, named browser and Claude Code handoff', { timeout: 180000 }, t => liveRun(t, coordinated(t), cli, write));
}


test('R1 a finished dependency still needs matching targets, release and participation', t => {
  const f = coordinated(t);
  const { claimId } = f.call('claim', 1);
  f.call('start', 1, '--claim-id', claimId);
  f.complete();
  f.call('finish', 1, '--claim-id', claimId);
  const config = f.state.coordination;
  for (const [obj, key, change] of [[config.targets, 'order', 'other'], [config, 'allParticipants', false],
    [f.state.groups[1], 'released', false]]) {
    const old = obj[key];
    obj[key] = change;
    f.save();
    assert.notEqual(f.inspect().groups[2].status, 'ready');
    obj[key] = old;
  }
  f.save();
  assert.equal(f.inspect().groups[2].status, 'ready');
});


test('R2 the first conflicting physical target retains priority over later reservations', t => {
  const f = coordinated(t);
  f.state.coordination.targets.order = f.state.coordination.targets['product-P'];
  f.save();
  assert.equal(f.inspect().groups[1].owner, 'product');
  f.call('claim', 0);
  assert.equal(f.inspect().groups[1].reason, 'target-busy');
  assert.throws(() => f.call('claim', 1), /target-busy/);
});


test('R3 hash and parse share one read before the final consistency check', t => {
  const f = fixture(t);
  const file = path.join(f.folder(f.assignments[0]), 'assignment.json');
  const read = fs.readFileSync;
  const counts = new Map([[file, 0], [f.snapshot, 0]]);
  t.mock.method(fs, 'readFileSync', (name, ...args) => {
    if (counts.has(name)) counts.set(name, counts.get(name) + 1);
    return read(name, ...args);
  });
  assert.equal(f.inspect().groups[0].status, 'ready');
  assert.deepEqual([...counts.values()], [2, 2]);
});


test('R4 large timing summaries preserve order, ties and counts without retaining attempt rows', async () => {
  const { timings } = await import('../scripts/lib/run-insights.mjs');
  const claims = new Map(), entries = new Map(), groups = [];
  const base = { root: 'root', runId: 'run', planHash: 'p', assignmentHash: 'a',
    approvedAt: '2026-01-01T00:00:00Z', readyAt: '2026-01-01T00:00:01Z', firstAt: '2026-01-01T00:00:02Z' };
  for (let k = 0; k < 1000; k++) {
    const groupId = 'g' + k;
    groups.push({ groupId, attempt: 3, assignmentSha256: 'a' });
    entries.set(groupId, { assignment: { scenarios: [{ id: groupId }] } });
    for (const attempt of [1, 2, 3]) claims.set(claims.size, { ...base, groupId, attempt });
  }
  const ctx = { root: base.root, report: { runId: base.runId, approvedPlanSha256: 'p', groups },
    registry: { claims }, entries, snapshot: {} };
  const { attempts, ...summary } = timings(ctx);
  assert.equal(attempts.length, 3000);
  assert.equal(summary.first.groupId, 'g0');
  assert.equal(summary.longest.attempt, 1);
  assert.equal(summary.measured, 3000);
  assert.deepEqual(timings(ctx, true), summary);
});


test('R5 pending operations cannot certify first time and inverted waits stay unmeasured', async () => {
  const { timings, claimTiming } = await import('../scripts/lib/run-insights.mjs');
  const approvedAt = '2026-01-01T00:00:00Z', readyAt = '2026-01-01T00:00:01Z', firstAt = '2026-01-01T00:00:02Z';
  const a = { groupId: 'a', scenarios: [{ id: 's' }] };
  const snapshot = { approvedAt, observed: Date.parse(firstAt), groups: new Map([['a',
    { prerequisites: [{ id: 'api', at: readyAt }, { id: ' api ', at: readyAt }] }]]) };
  assert.throws(() => claimTiming(snapshot, a), /prerequisite/);
  const base = { runId: 'r', root: 'x', planHash: 'p', attempt: 1, approvedAt: new Date(approvedAt).toISOString(), readyAt };
  const pending = { ...base, groupId: 'b', phase: 'start' };
  const ctx = { ...base, report: { runId: 'r', approvedPlanSha256: 'p', groups: [{ groupId: 'a', attempt: 1 }, pending] },
    snapshot, entries: new Map(), registry: { claims: new Map([[1, { ...base, groupId: 'a', firstAt }], [2, pending]]) } };
  assert.equal(timings(ctx).firstMs, null);
  pending.firstAt = approvedAt;
  assert.equal(timings(ctx).missing, 1);
  assert.equal(timings(ctx).measured, 1);
  assert.equal(timings(ctx).longest.waitMs, 1000);
});


test('R6 registry reads legacy envelopes and rejects non-file entries and sequence gaps', t => {
  const f = coordinated(t);
  const { dir } = f.registry();
  const header = path.join(dir, '000000000000.json');
  write(header, JSON.parse(fs.readFileSync(header)));
  fs.writeFileSync(path.join(dir, '.abc-def.tmp'), 'staging');
  const claim = f.call('claim', 0);
  assert.equal(f.registry().claims.get(claim.claimId).operations, null);
  const gap = path.join(dir, '000000000003.json');
  write(gap, {});
  assert.throws(f.registry, /sequence/);
  fs.unlinkSync(gap);
  fs.mkdirSync(path.join(dir, '000000000002.json'));
  assert.throws(f.registry, /sequence/);
});


test('R7 unknown writers reserve aliases and active target drift suspends further claims', t => {
  const f = coordinated(t);
  const config = f.state.coordination;
  const target = config.targets.order;
  config.targets.order = config.targets['product-P'];
  const [saved] = f.state.groups.splice(1, 1);
  write(f.snapshot, f.state);
  assert.equal(f.inspect().groups[0].reason, 'target-busy');
  f.state.groups.splice(1, 0, saved);
  config.targets.order = config.targets['api-5410'];
  f.save();
  assert.throws(f.inspect, /Conflicting target versions/);
  config.targets.order = target;
  f.save();
  f.call('claim', 1);
  config.targets.order += '-changed';
  f.save();
  assert.equal(f.inspect().groups[0].reason, 'mixed-participants');
});


test('R8 brief receipts restrict details and prioritize unresolved writes', t => {
  const f = coordinated(t);
  const flags = ['--role', 'worker', '--group', 'product'];
  const full = f.query('summary', ...flags);
  const brief = f.query('summary', ...flags, '--brief');
  assert.ok(JSON.stringify(brief).length < JSON.stringify(full).length);
  const worker = brief;
  assert.equal(worker.item.id, 'OR-01');
  assert.equal(worker.resources, undefined);
  assert.equal(worker.items, undefined);
  const { claimId } = f.call('claim', 1);
  f.call('start', 1, '--claim-id', claimId);
  f.call('begin-write', 1, '--claim-id', claimId, '--resource', 'order', '--operation', 'c'.repeat(64));
  f.state.groups[0].stageReady = false;
  f.save();
  const main = f.query('summary', '--role', 'coordinator', '--brief');
  assert.equal(main.firstGap.action, 'verify-write');
  assert.equal(main.gapCount, 3);
  const preview = f.query('resume', '--preview', '--brief');
  assert.equal(preview.actions['verify-write'], 1);
  assert.ok(!JSON.stringify(preview).includes(claimId));
});


test('R9 invalid role combinations fail before reading the worktree', () => {
  const args = ['summary', '--dir', 'missing-run', '--run-id', 'x'];
  for (const extra of [[], ['--role', 'worker'], ['--role', 'coordinator', '--group', 'x'], ['--role', 'bad']]) {
    assert.throws(() => runQuery([...args, ...extra]), /Expected coordinator/);
  }
});


test('R10 scan selects numeric latest and refuses malformed or incomplete retries', t => {
  const f = fixture(t);
  const a = f.assignments[0];
  fs.writeFileSync(path.join(f.root, 'groups', 'notes.txt'), '');
  for (const attempt of [2, 10, 9]) {
    a.attempt = f.state.groups[0].attempt = attempt;
    f.save();
  }
  assert.equal(f.inspect().groups[0].attempt, 10);
  const dir = path.join(a.outputDir, 'coordination');
  fs.mkdirSync(path.join(dir, 'attempt-11'));
  assert.throws(f.inspect, /assignment/i);
  fs.mkdirSync(path.join(dir, 'attempt-01'));
  assert.throws(f.inspect, /Invalid attempt/);
});


test('B1 malformed receipts and repeated transitions skip checkout and proof reads', t => {
  const f = coordinated(t);
  const { claimId } = f.call('claim', 1);
  const flags = ['--claim-id', claimId];
  f.call('start', 1, ...flags);
  f.call('begin-write', 1, ...flags, '--resource', 'order', '--operation', 'a'.repeat(64));
  const sequence = f.registry().sequence;
  fs.unlinkSync(path.join(f.folder(f.writer), 'assignment.json'));
  assert.throws(() => f.call('start', 1, ...flags), /transition/);
  assert.throws(() => f.call('release', 1, ...flags), /unresolved/);
  assert.throws(() => f.call('finish', 1, ...flags), /unresolved/);
  for (const operation of ['bad', 'a'.repeat(64)]) {
    assert.throws(() => f.call('begin-write', 1, ...flags, '--resource', 'order', '--operation', operation),
      /operation SHA|already recorded/);
  }
  assert.equal(f.registry().sequence, sequence);
});


test('B2 absence binds the original stop and result bytes through release', t => {
  const f = coordinated(t);
  const { claimId } = f.call('claim', 1);
  const flags = ['--claim-id', claimId], operation = '1'.repeat(64);
  f.call('start', 1, ...flags);
  f.call('begin-write', 1, ...flags, '--resource', 'order', '--operation', operation);
  f.call('interrupt', 1, ...flags);
  f.complete();
  const dir = f.folder(f.writer), evidence = 'lookup.json';
  write(path.join(dir, 'write-' + operation + '.json'), { operation, claimId, evidence, checked: true,
    outcome: 'absent', evidenceSha256: write(path.join(dir, evidence), { matches: 0 }) });
  const stop = path.join(dir, 'resource-release.json');
  const proof = { contractVersion: 1, requestId: claimId, groupId: 'create', attempt: 1, runId: f.plan.runId,
    resources: f.writer.resources.map(({ id }) => ({ id, released: true })), testProcessesStopped: true,
    savedResult: 'coordination/attempt-1/result.json', reason: 'stopped' };
  const resolve = () => f.call('resolve-write', 1, ...flags);
  write(stop, { ...proof, other: true });
  assert.throws(resolve, /confirmation/);
  for (const entry of [{ id: 1 }, { extra: true }, { id: ' api-5410' }]) {
    const bad = structuredClone(proof);
    Object.assign(bad.resources[0], entry);
    write(stop, bad);
    assert.throws(resolve, /resource release/);
  }
  write(stop, proof);
  resolve();
  const release = () => f.call('release', 1, ...flags);
  write(stop, { ...proof, reason: 'changed' });
  assert.throws(release, /evidence changed/);
  write(stop, proof);
  const result = path.join(dir, 'result.json');
  const original = fs.readFileSync(result);
  fs.appendFileSync(result, ' ');
  assert.throws(release, /evidence changed/);
  fs.writeFileSync(result, original);
  release();
});


test('B3 explicit completion conflicts block dependants while older minimal receipts remain valid', t => {
  const f = fixture(t);
  f.complete();
  const row = f.state.groups[1];
  for (const [field, value] of [['role', 'different'], ['serviceVersion', 'other'],
    ['authorized', false], ['stageReady', false], ['preconditionsVerified', 'yes']]) {
    row[field] = value;
    f.save();
    const groups = f.inspect().groups;
    assert.equal(groups[1].status, 'unverified');
    assert.equal(groups[2].reason, 'dependency');
    delete row[field];
  }
  f.save();
  assert.equal(f.inspect().groups[2].status, 'ready');
});


test('B4 completed artifacts each have one validated read and one final digest check', t => {
  const f = fixture(t);
  f.complete();
  const folder = f.folder(f.assignments[1]);
  const files = new Map(['assignment.json', 'result.json'].map(name => [path.join(folder, name), 0]));
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (name, ...args) => {
    if (files.has(name)) files.set(name, files.get(name) + 1);
    return read(name, ...args);
  });
  assert.equal(f.inspect().groups[1].released, true);
  assert.deepEqual([...files.values()], [2, 2]);
  fs.writeFileSync(path.join(folder, 'result.json'), '{');
  assert.equal(f.inspect().groups[1].status, 'unverified');
});


test('B5 thousands of shared readers still block a writer and incompatible services', async () => {
  const { overlay } = await import('../scripts/lib/run-coordination.mjs');
  const coordination = { version: 1, allParticipants: true, targets: { api: 'shared' } };
  const entries = new Map(), groups = [];
  for (let k = 0; k < 2002; k++) {
    const groupId = 'group-' + k;
    groups.push({ groupId, status: 'ready' });
    entries.set(groupId, { assignment: { groupId, runId: 'r', dependsOn: [], browser: {},
      target: { serviceVersion: k === 2000 ? 'v2' : 'v1' },
      resources: [{ id: 'api', type: 'service', access: k === 2001 ? 'exclusive-write' : 'shared-read' }] } });
  }
  overlay({ report: { runId: 'r', groups }, entries, coordination }, { claims: new Map() });
  assert.equal(groups.filter(g => g.status === 'ready').length, 2000);
  for (const group of groups.slice(-2)) {
    assert.equal(group.owner, 'group-0');
    assert.equal(group.reason, 'target-busy');
  }
});


test('B6 status, next and summary prioritize pending writes and preserve group filters', t => {
  const f = coordinated(t);
  const { claimId } = f.call('claim', 1);
  f.call('start', 1, '--claim-id', claimId);
  f.call('begin-write', 1, '--claim-id', claimId, '--resource', 'order', '--operation', '2'.repeat(64));
  assert.equal(f.query('next').next.groupId, 'product');
  f.state.groups[0].stageReady = false;
  f.save();
  assert.equal(f.query('status', '--brief').firstGap.groupId, 'create');
  assert.equal(f.query('summary', '--brief', '--role', 'coordinator').firstGap.groupId, 'create');
  assert.equal(f.query('next').reason, 'verify-write');
  assert.equal(f.query('next', '--group', 'product').reason, 'stage');
  assert.equal(f.query('next', '--group', 'read').group.owner, 'create');
});


test('B7 equivalent timestamps agree and unusable first times carry diagnostic reasons', async () => {
  const { timings, reportLine } = await import('../scripts/lib/run-insights.mjs');
  const base = { root: 'dir', runId: 'r', planHash: 'p', attempt: 1, phase: 'start', readyAt: '2026-01-01T00:00:01Z' };
  const first = { ...base, groupId: 'east', approvedAt: '2026-01-01T08:00:00+08:00', firstAt: '2026-01-01T08:00:02+08:00' };
  const second = { ...base, groupId: 'west', approvedAt: '2026-01-01T00:00:00.000Z', firstAt: '2026-01-01T00:00:03Z' };
  const ctx = { root: 'dir', snapshot: {}, entries: new Map(), registry: { claims: new Map([[1, first], [2, second]]) },
    report: { runId: 'r', approvedPlanSha256: 'p', groups: [first, second] } };
  assert.equal(timings(ctx).firstMs, 2000);
  assert.equal(timings(ctx).first.groupId, 'east');
  assert.equal(timings(ctx).longest.groupId, 'west');
  second.approvedAt = '2026-01-01T00:00:01Z';
  assert.equal(timings(ctx).firstGap, 'approval-conflict');
  assert.match(reportLine(timings(ctx)), /核准時刻不一致/);
  second.approvedAt = first.approvedAt;
  first.firstAt = 'bad';
  assert.equal(timings(ctx).firstGap, 'operation-missing');
  assert.equal(timings(ctx).missing, 1);
});


test('B8 claim reads the snapshot twice and interruption rejects a concurrent snapshot replacement', t => {
  const f = coordinated(t);
  const read = fs.readFileSync;
  let calls = 0, change = false;
  const mock = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    const bytes = read(file, ...args);
    if (file === f.snapshot && ++calls === 1 && change) fs.appendFileSync(file, ' ');
    return bytes;
  });
  const { claimId } = f.call('claim', 1);
  assert.equal(calls, 2);
  calls = 0;
  change = true;
  assert.throws(() => f.call('interrupt', 1, '--claim-id', claimId), /Run changed/);
  mock.mock.restore();
  assert.equal(f.registry().sequence, 2);
  f.call('interrupt', 1, '--claim-id', claimId);
});


test('B9 next --brief retains claim binding, scopes waiting details and omits paths and identifiers', t => {
  const f = coordinated(t);
  const full = f.query('next');
  const compact = f.query('next', '--brief');
  assert.equal(compact.next.assignmentSha256, full.next.assignmentSha256);
  assert.equal(compact.approvedPlanSha256, full.approvedPlanSha256);
  assert.deepEqual(compact.next.item, { type: 'scenario', id: 'OR-01' });
  assert.equal(compact.action, 'check-and-claim');
  assert.ok(JSON.stringify(compact).length < JSON.stringify(full).length);
  const waiting = f.query('next', '--brief', '--group', 'read');
  assert.equal(waiting.group.owner, 'create');
  assert.equal(waiting.reason, 'dependency');
  const { claimId } = f.call('claim', 1);
  const active = f.query('next', '--brief', '--group', 'create');
  assert.equal(active.action, 'contact-owner');
  assert.equal(active.next, null);
  assert.ok(!JSON.stringify(active).includes(claimId));
  assert.doesNotMatch(JSON.stringify(active), /source|feature|counts/);
});


test('B10 restored checkouts isolate config, HEAD, index and tracked scenario content', t => {
  const original = fixture(t);
  const copy = fixture(t);
  const feature = original.assignments[0].scenarios[0].feature;
  const files = ['.git/HEAD', '.git/index', '.git/config', feature];
  const before = files.map(file => hash(path.join(original.repo, file)));
  for (const file of files) fs.writeFileSync(path.join(copy.repo, file), 'changed');
  const fresh = fixture(t);
  for (const f of [original, fresh]) {
    assert.deepEqual(files.map(file => hash(path.join(f.repo, file))), before);
    assert.equal(f.inspect().groups[0].status, 'ready');
    assert.equal(hash(path.join(f.folder(f.assignments[0]), 'assignment.json')), f.state.groups[0].assignmentSha256);
  }
});


test('C1 read-only output rechecks snapshots and registry changes during replay', t => {
  const f = coordinated(t);
  const read = fs.readFileSync;
  const { dir } = f.registry();
  let mutate = () => fs.appendFileSync(f.snapshot, ' ');
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    const data = read(file, ...args);
    if (file === path.join(dir, '000000000000.json')) mutate();
    return data;
  });
  assert.throws(f.inspect, /Run changed/);
  mutate = () => write(path.join(dir, '000000000001.json'), {});
  assert.throws(f.inspect, /Registry changed/);
});


test('C2 scoped replay drops foreign closed claims but retains operations, active locks and duplicate guards', t => {
  const f = coordinated(t);
  const { claimId } = f.call('claim', 1);
  const flags = ['--claim-id', claimId], operation = '3'.repeat(64);
  f.call('start', 1, ...flags);
  f.call('begin-write', 1, ...flags, '--resource', 'order', '--operation', operation);
  const dir = f.folder(f.writer), evidence = 'check.json';
  write(path.join(dir, 'write-' + operation + '.json'), { claimId, operation, evidence, checked: true,
    outcome: 'committed', evidenceSha256: write(path.join(dir, evidence), { matches: 1 }) });
  f.call('resolve-write', 1, ...flags);
  const reader = f.call('claim', 0);
  f.complete();
  f.call('finish', 1, ...flags);
  const other = readRegistry(f.state.coordination.registryId, 'another');
  assert.equal(other.claims.size, 1);
  assert.ok(other.claims.get(reader.claimId).locks.length);
  assert.ok(other.retired.has(claimId));
  assert.equal(other.writes.get(operation), 'committed');
  assert.equal(other.previous, f.registry().previous);
  assert.equal(f.registry().claims.size, 2);
});


test('C3 write reconciliation rejects stale or circular receipts without losing the pending operation', t => {
  const f = coordinated(t);
  const flags = ['--claim-id', f.call('claim', 1).claimId];
  const operation = '4'.repeat(64);
  f.call('start', 1, ...flags);
  f.call('begin-write', 1, ...flags, '--resource', 'order', '--operation', operation);
  const folder = f.folder(f.writer), file = path.join(folder, 'assignment.json');
  const proof = { claimId: flags[1], operation, checked: true, outcome: 'committed',
    evidence: 'lookup.json', evidenceSha256: write(path.join(folder, 'lookup.json'), { matches: 1 }) };
  const resolve = patch => {
    write(path.join(folder, 'write-' + operation + '.json'), { ...proof, ...patch });
    f.call('resolve-write', 1, ...flags);
  };
  for (const patch of [{ runId: 'other' }, { groupId: 'x' }, { attempt: 2 }, { evidenceSha256: 'bad' }]) {
    assert.throws(() => resolve(patch), /not verified/);
  }
  assert.throws(() => resolve({ evidence: 'assignment.json', evidenceSha256: hash(file) }), /independent/);
  fs.appendFileSync(file, ' ');
  assert.throws(() => resolve({}), /assignment changed/);
  assert.equal(f.registry().writes.get(operation), 'pending');
  f.save();
  resolve({});
});


test('C4 browser resources stay exclusive without a registry and malformed identities fail early', t => {
  const f = fixture(t);
  const [a, b] = f.assignments;
  b.browser.isolationId = ' PRODUCT ';
  f.save();
  assert.equal(f.inspect().groups[0].reason, 'browser-conflict');
  b.browser.isolationId = 'create';
  for (const item of [a, b]) {
    item.resources.push({ id: 'profile', type: 'browser', owner: 'main', access: 'shared-read' });
  }
  f.state.groups[0].readyResources.push('profile');
  f.save();
  assert.equal(f.inspect().groups[0].reason, 'resource-conflict');
  a.resources.at(-1).owner = ' ';
  f.save();
  assert.throws(f.inspect, /resource owner/);
  a.resources.at(-1).id = ' profile ';
  f.save();
  assert.throws(f.inspect, /resource ID/);
});


test('C5 unknown groups and stale assignment receipts skip result reads', t => {
  const f = coordinated(t);
  f.complete();
  const result = path.join(f.folder(f.writer), 'result.json');
  const read = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === result) reads++;
    return read(file, ...args);
  });
  for (const action of ['next', 'status']) assert.throws(() => f.query(action, '--group', 'absent'), /Unknown group/);
  assert.throws(() => f.query('summary', '--role', 'worker', '--group', 'absent'), /Unknown group/);
  assert.throws(() => f.query('claim', '--group', 'product', '--assignment-sha256', '0'.repeat(64)), /Stale assignment/);
  assert.equal(reads, 0);
});


test('C6 scoped timing includes only the selected group, also in brief mode', t => {
  const f = coordinated(t);
  f.state.approvedAt = f.state.observedAt;
  f.state.groups[0].prerequisites = [{ id: 'catalog', at: f.state.observedAt }];
  f.save();
  const { claimId } = f.call('claim', 0);
  f.call('start', 0, '--claim-id', claimId);
  f.call('first-operation', 0, '--claim-id', claimId, '--at', new Date().toISOString());
  const { attempts, ...metrics } = f.query('timing', '--group', 'product');
  assert.equal(attempts.length, 1);
  assert.equal(metrics.groupId, 'product');
  assert.equal(metrics.measured, 1);
  assert.equal(metrics.pending, 0);
  assert.deepEqual(f.query('timing', '--group', 'product', '--brief'), metrics);
  const waiting = f.query('timing', '--group', 'read');
  assert.equal(waiting.pending, 1);
  assert.equal(waiting.first, null);
  assert.doesNotMatch(JSON.stringify(waiting), /catalog|OR-01/);
  assert.equal(f.query('timing').attempts.length, 3);
  assert.throws(() => f.query('timing', '--group', 'unknown'), /Unknown group/);
  assert.throws(() => f.query('report', '--group', 'product'), /run report/);
});


test('C7 only an earlier or uncertain missing operation blocks a known first time', async () => {
  const { timings } = await import('../scripts/lib/run-insights.mjs');
  const base = { runId: 'r', root: 'x', planHash: 'p', attempt: 1, phase: 'start',
    approvedAt: '2026-01-01T00:00:00Z', readyAt: '2026-01-01T00:00:01Z' };
  const a = { ...base, groupId: 'a', firstAt: '2026-01-01T00:00:03Z' };
  const b = { ...base, groupId: 'b', startedAt: '2026-01-01T00:00:04Z' };
  const ctx = { ...base, report: { runId: 'r', approvedPlanSha256: 'p', groups: [b, a] },
    registry: { claims: new Map([[1, a], [2, b]]) }, snapshot: {}, entries: new Map() };
  assert.equal(timings(ctx).firstMs, 3000);
  b.phase = 'finish';
  assert.equal(timings(ctx).firstMs, 3000);
  assert.equal(timings(ctx).missing, 1);
  b.startedAt = a.firstAt;
  assert.equal(timings(ctx).firstGap, 'operation-missing');
  delete b.startedAt;
  assert.equal(timings(ctx).firstMs, null);
  b.phase = 'interrupt';
  assert.equal(timings(ctx).firstMs, 3000);
  a.startedAt = '2026-01-01T00:00:04Z';
  assert.equal(timings(ctx).firstMs, null);
});


test('C8 active groups omitted from replacement plans suspend claims and flag manual reconciliation', async () => {
  const { overlay, recovery } = await import('../scripts/lib/run-coordination.mjs');
  const coordination = { version: 1, allParticipants: true };
  const pending = { runId: 'r', groupId: 'old', root: '/original', phase: 'start', locks: [] };
  const registry = { claims: new Map([[1, pending]]) };
  const context = { root: '/original', report: { runId: 'r', groups: [{ groupId: 'new', status: 'ready' }] },
    coordination, entries: new Map() };
  overlay(context, registry);
  assert.equal(context.report.coordinationEnabled, false);
  assert.equal(recovery(context.report.groups[0], false).action, 'verify-participants');
  context.report.groups.push({ groupId: ' NEW ' });
  assert.throws(() => overlay(context, registry), /Ambiguous/);
  context.report.groups = [{ groupId: 'old', status: 'ready' }];
  context.root = '/other';
  overlay(context, registry);
  assert.equal(context.report.groups[0].reason, 'claim-drift');
  assert.equal(context.report.coordinationEnabled, false);
});


test('C9 competing appends and replaced tails cannot change the losing snapshot', async t => {
  const { appendEvent } = await import('../scripts/lib/run-registry.mjs');
  const f = coordinated(t);
  const { claimId } = f.call('claim', 1);
  f.call('start', 1, '--claim-id', claimId);
  const stale = f.registry();
  const operation = '5'.repeat(64);
  const event = { claimId, action: 'begin-write', operation };
  f.call('claim', 0);
  assert.throws(() => appendEvent(stale, event), /Registry changed/);
  assert.equal(stale.claims.get(claimId).pending, null);
  assert.equal(stale.writes.size, 0);
  const fresh = f.registry();
  for (const index of [0, fresh.sequence - 1]) {
    const file = path.join(fresh.dir, String(index).padStart(12, '0') + '.json');
    const original = fs.readFileSync(file);
    fs.appendFileSync(file, ' ');
    assert.throws(() => appendEvent(fresh, event), /Registry changed/);
    fs.writeFileSync(file, original);
  }
  assert.equal(f.registry().sequence, fresh.sequence);
});


test('C10 worker exits, IPC failures and normal replies remove every listener', async () => {
  const worker = new EventEmitter();
  const clean = () => assert.deepEqual(worker.eventNames(), []);
  const exited = workerReply(worker);
  worker.emit('exit', 3);
  await assert.rejects(exited, /exited before replying: 3/);
  clean();
  worker.send = (message, cb) => cb(Error('IPC closed'));
  await assert.rejects(workerReply(worker, {}), /IPC closed/);
  clean();
  const ready = workerReply(worker);
  worker.emit('message', 'ready');
  assert.equal(await ready, 'ready');
  clean();
});


test('D1 snapshot preserves binary data and empty folders without merging checkouts', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-copy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const dest = path.join(root, 'copy');
  fs.mkdirSync(path.join(root, 'empty'));
  fs.writeFileSync(path.join(root, 'data'), Buffer.from([0, 255]));
  const restore = snapshotFixture(root);
  fs.writeFileSync(path.join(root, 'data'), 'edited');
  restore(dest);
  assert.throws(() => restore(dest), { code: 'EEXIST' });
  assert.deepEqual(fs.readdirSync(path.join(dest, 'empty')), []);
  assert.deepEqual(fs.readFileSync(path.join(dest, 'data')), Buffer.from([0, 255]));
  fs.symlinkSync(dest, path.join(root, 'link'), 'junction');
  assert.throws(() => snapshotFixture(root), /Unexpected fixture entry/);
});


test('D6 unscoped data writers wait before claiming without delaying readers', t => {
  const f = coordinated(t);
  f.writer.dataScope = [];
  f.save();
  const row = f.query('next', '--group', 'create', '--brief');
  assert.equal(row.reason, 'data-scope');
  assert.equal(row.group.resource, 'order');
  assert.equal(f.query('next').next.groupId, 'product');
  assert.throws(() => f.call('claim', 1), /data-scope/);
  assert.equal(f.registry().claims.size, 0);
  f.writer.dataScope = ['ORDER'];
  f.save();
  assert.ok(f.call('claim', 1).claimId);
});


test('D7 invalid timing skips only the affected claimant and keeps earlier reservations stable', t => {
  const f = coordinated(t);
  const p = { id: 'api', at: f.state.observedAt };
  f.state.groups[0].prerequisites = [p, { ...p, id: ' api ' }];
  f.save();
  assert.equal(f.query('next').next.groupId, 'create');
  assert.equal(f.query('status').groups[0].reason, 'prerequisite-timing');
  assert.throws(() => f.call('claim', 0), /prerequisite-timing/);
  f.state.groups[0].prerequisites = [p];
  f.state.approvedAt = f.state.validUntil;
  f.save();
  assert.equal(f.query('next').next, null);
  f.state.approvedAt = p.at;
  f.save();
  const { claimId } = f.call('claim', 0);
  f.state.groups[0].prerequisites = [];
  f.save();
  f.call('start', 0, '--claim-id', claimId);
  assert.equal(f.registry().claims.get(claimId).readyAt, p.at);
});


test('D8 limited recovery preserves totals, urgent rows and default order', t => {
  const f = coordinated(t);
  const { claimId } = f.call('claim', 1);
  f.call('start', 1, '--claim-id', claimId);
  f.call('begin-write', 1, '--claim-id', claimId, '--resource', 'order', '--operation', 'e'.repeat(64));
  const args = ['resume', '--preview', '--brief'];
  const all = f.query(...args);
  const short = f.query(...args, '--limit', '1');
  assert.deepEqual(short.actions, all.actions);
  assert.equal(short.preview[0].action, 'verify-write');
  assert.equal(all.preview[0].groupId, 'product');
  assert.equal(short.omitted, all.preview.length - 1);
  assert.equal(all.omitted, undefined);
  assert.equal(f.query(...args, '--limit', '9').omitted, 0);
  assert.ok(JSON.stringify(short).length < JSON.stringify(all).length);
  for (const invalid of ['0', '-1', '2.2', '1e3', '9007199254740992']) {
    assert.throws(() => f.query(...args, '--limit=' + invalid), /limit/);
  }
  assert.throws(() => f.query('status', '--limit', '1'), /limit/);
  assert.throws(() => f.query(...args, '--limit=1', '--limit=2'), /limit/);
});


test('D9 report stays on one line with control characters and identifies retry counts', async () => {
  const { reportLine } = await import('../scripts/lib/run-insights.mjs');
  const first = { groupId: 'a\u2028b\u202ec|<x>', attempt: 2, scenarioId: 'A&NewLine;B',
    readyAt: '2026-01-01T00:00:00Z', firstAt: '2026-01-01T00:00:01Z', waitMs: 1000 };
  const data = { runId: 'id\u0000\u0085\n', firstMs: 1000, first, longest: first, measured: 2, pending: 0, missing: 1 };
  const line = reportLine(data);
  assert.doesNotMatch(line, /[\x00-\x1f\u0085\u2028\u202e|<>]|undefined/);
  assert.match(line, /A&amp;NewLine;B/);
  assert.match(line, /未提供.*1\.000 秒/);
  assert.match(line, /嘗試次數.*已量測 2，未量測 1/);
  assert.doesNotMatch(reportLine({ ...data, issue: 'review\u2029x' }), /\u2029|attempt/);
});


test('D10 canonical UTC costs one parse and conflicting approvals stay unresolved', async t => {
  const { timestamp, timings } = await import('../scripts/lib/run-insights.mjs');
  const at = '2024-02-29T00:00:00.000Z';
  const parse = t.mock.method(Date, 'parse');
  assert.ok(Number.isFinite(timestamp(at)));
  assert.equal(parse.mock.callCount(), 1);
  parse.mock.restore();
  assert.ok(Number.isNaN(timestamp('2025-02-29T00:00:00.000Z')));
  assert.equal(timestamp(at), timestamp('2024-02-29T08:00:00+08:00'));
  const row = { groupId: 'g', attempt: 3, assignmentSha256: 'a' };
  const claims = new Map([at, '2024-02-29T00:00:01Z', at].map((approvedAt, index) => [index,
    { ...row, attempt: index + 1, root: 'dir', runId: 'r', planHash: 'p', assignmentHash: 'a',
      approvedAt, readyAt: '2024-02-29T00:00:02Z', firstAt: '2024-02-29T00:00:03Z' }]));
  const ctx = { root: 'dir', snapshot: {}, entries: new Map(), registry: { claims },
    report: { runId: 'r', approvedPlanSha256: 'p', groups: [row] } };
  const { attempts, ...metrics } = timings(ctx);
  assert.deepEqual(timings(ctx, true), metrics);
  assert.equal(attempts.length, 3);
  assert.equal(metrics.firstGap, 'approval-conflict');
  assert.equal(metrics.approvedAt, null);
  assert.equal(metrics.measured, 3);
});

test('bounded coordinator summary selects independent groups without authorizing or reserving them', t => {
  const f = coordinated(t);
  const args = ['summary', '--role', 'coordinator', '--brief'];
  const plain = f.query(...args);
  assert.equal(plain.ready, undefined);
  const one = f.query(...args, '--limit', '1');
  assert.equal(one.omitted, 1);
  assert.equal(one.coordinationEnabled, true);
  assert.deepEqual(one.ready, [f.query('next', '--brief').next]);
  const both = f.query(...args, '--limit', '3');
  assert.deepEqual(both.ready.map(r => r.groupId), ['product', 'create']);
  assert.equal(both.omitted, 0);
  const cli = f.run(...args, '--limit', '3');
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout), both);
  assert.equal(both.firstGap.reason, 'dependency');
  assert.doesNotMatch(JSON.stringify(both), /claimId|outputDir|apiUrl|\.feature/);
  assert.equal(f.registry().claims.size, 0);
  f.call('claim', 0);
  assert.deepEqual(f.query(...args, '--limit=2').ready.map(r => r.groupId), ['create']);
  f.call('claim', 1);
  assert.deepEqual(f.query(...args, '--limit=2').ready, []);
});

test('bounded coordinator summary respects shared browser conflicts and manual mode', t => {
  const f = coordinated(t);
  const args = ['summary', '--role', 'coordinator', '--brief', '--limit=2'];
  f.writer.browser.isolationId = f.assignments[0].browser.isolationId;
  f.save();
  assert.deepEqual(f.query(...args).ready.map(r => r.groupId), ['product']);
  delete f.state.coordination;
  f.save();
  assert.equal(f.query(...args).coordinationEnabled, false);
  assert.throws(() => f.query('summary', '--role', 'worker', '--group', 'product', '--brief', '--limit=1'), /limit/);
  assert.throws(() => f.query('summary', '--role', 'coordinator', '--limit=1'), /limit/);
  assert.throws(() => f.query(...args, '--limit=2'), /limit/);
});

test('resource needs combine missing observations by owner without queueing dependent groups', t => {
  const f = coordinated(t);
  const args = ['summary', '--role', 'coordinator', '--brief'];
  for (const row of f.state.groups) row.readyResources = [];
  f.save();
  assert.equal(f.query(...args).needs, undefined);
  const result = f.query(...args, '--needs', '--limit=2');
  assert.deepEqual(result.needs.map(({ id, firstGroup, groups }) => [id, firstGroup, groups]),
    [['api-5410', 'product', 2], ['product-P', 'product', 2]]);
  assert.equal(result.needsOmitted, 1);
  assert.deepEqual(result.ready, []);
  const full = f.query(...args, '--needs');
  assert.deepEqual(full.needs[2], { id: 'order', type: 'data', owner: 'create', firstGroup: 'create', groups: 1 });
  assert.equal(full.needsOmitted, 0);
  assert.doesNotMatch(JSON.stringify(full), /localhost|credentialRef|orders:tenant|claimId|outputDir/);
  assert.equal(f.registry().claims.size, 0);
});

test('resource needs keep ready work visible and skip unauthorized, claimed or stale observations', t => {
  const f = coordinated(t);
  const args = ['summary', '--role', 'coordinator', '--brief', '--needs', '--limit=1'];
  f.state.groups[1].readyResources = ['api-5410', 'product-P'];
  f.save();
  const out = f.query(...args);
  assert.equal(out.ready[0].groupId, 'product');
  assert.equal(out.needs[0].id, 'order');
  f.state.groups[1].authorized = false;
  f.save();
  assert.deepEqual(f.query(...args).needs, []);
  f.call('claim', 0);
  f.state.groups[0].readyResources = [];
  f.save();
  assert.deepEqual(f.query(...args).needs, []);
  f.state.validUntil = f.state.observedAt;
  f.save();
  assert.deepEqual(f.query(...args).needs, []);
});

test('resource needs reject incompatible options before loading the run', () => {
  for (const flags of [['status'], ['resume', '--preview', '--brief'], ['summary', '--role', 'coordinator'],
    ['summary', '--role', 'worker', '--group', 'g', '--brief'], ['summary', '--role', 'coordinator', '--brief', '--needs']]) {
    assert.throws(() => runQuery([...flags, '--needs', '--dir', 'missing', '--run-id', 'r']), /needs/);
  }
});

test('focused resource needs show affected attempts in plan order without granting access', t => {
  const f = coordinated(t);
  const args = ['summary', '--role', 'coordinator', '--brief', '--needs'];
  for (const row of f.state.groups) row.readyResources = [];
  f.save();
  const broad = f.query(...args, '--limit=1');
  assert.equal(broad.needs[0].affected, undefined);
  assert.equal(broad.needsOmitted, 2);
  const focus = [...args, '--resource', 'PRODUCT-p'];
  const small = f.query(...focus, '--limit=1');
  assert.equal(small.needsOmitted, 0);
  assert.deepEqual(small.needs, [{ id: 'product-P', type: 'data', owner: 'main',
    firstGroup: 'product', groups: 2, affectedOmitted: 1,
    affected: [{ groupId: 'product', attempt: 1, access: 'shared-read' }] }]);
  const result = f.query(...focus);
  assert.deepEqual(result.needs[0].affected.map(g => g.groupId), ['product', 'create']);
  assert.equal(result.needs[0].affectedOmitted, 0);
  assert.doesNotMatch(JSON.stringify(result), /claimId|apiUrl|outputDir|credentialRef|localhost|orders:tenant/);
  assert.equal(f.registry().claims.size, 0);
  f.state.groups[0].readyResources = ['product-P'];
  f.save();
  assert.equal(f.query(...focus).needs[0].firstGroup, 'create');
  assert.equal(f.query(...args, '--resource=order').needs[0].affected[0].access, 'exclusive-write');
  f.state.groups[1].authorized = false;
  f.save();
  assert.deepEqual(f.query(...focus).needs, []);
  assert.deepEqual(f.query(...args, '--resource=unknown').needs, []);
});

test('focused resource needs validate filters before reading the run', () => {
  const args = ['summary', '--role', 'coordinator', '--brief', '--dir', 'missing', '--run-id', 'r'];
  for (const flags of [['--resource=x'], ['--needs', '--resource= '], ['--needs', '--resource=abc '],
    ['--needs', '--resource=x', '--resource=y']]) {
    assert.throws(() => runQuery([...args, ...flags]), /resource/);
  }
});

test('batch handoff matches focused queries and bounds resources separately from recipients', t => {
  const f = coordinated(t);
  const args = ['summary', '--role', 'coordinator', '--brief', '--needs'];
  for (const row of f.state.groups) row.readyResources = [];
  f.save();
  const cli = f.run(...args, '--limit=2', '--affected-limit=1');
  assert.equal(cli.status, 0, cli.stderr);
  const batch = JSON.parse(cli.stdout);
  assert.deepEqual(batch.needs.map(n => n.id), ['api-5410', 'product-P']);
  assert.equal(batch.needsOmitted, 1);
  for (const item of batch.needs) {
    const single = f.query(...args, '--resource', item.id, '--limit=1');
    assert.deepEqual(item, single.needs[0]);
    assert.equal(item.affectedOmitted, 1);
  }
  const all = f.query(...args, '--affected-limit=3');
  assert.deepEqual(all.needs.map(n => n.affected.map(r => r.groupId)),
    [['product', 'create'], ['product', 'create'], ['create']]);
  assert.equal(all.needs[2].affected[0].access, 'exclusive-write');
  assert.equal(f.query(...args, '--limit=1', '--resource=product-P', '--affected-limit=2').needs[0].affected.length, 2);
  assert.equal(f.query(...args).needs[0].affected, undefined);
  assert.equal(f.registry().claims.size, 0);
  assert.doesNotMatch(cli.stdout, /claimId|credentialRef|orders:tenant|localhost|outputDir/);
});

test('batch handoff skips unauthorized groups and keeps ready slots independent', t => {
  const f = coordinated(t);
  const args = ['summary', '--role', 'coordinator', '--brief', '--needs', '--limit=1', '--affected-limit=2'];
  f.state.groups[1].readyResources = [];
  f.save();
  const report = f.query(...args);
  assert.equal(report.ready[0].groupId, 'product');
  assert.equal(report.needsOmitted, 2);
  assert.deepEqual(report.needs[0].affected.map(a => a.groupId), ['create']);
  f.state.groups[1].authorized = false;
  f.save();
  assert.deepEqual(f.query(...args).needs, []);
});

test('batch handoff rejects invalid recipient limits before opening a run', () => {
  const args = ['summary', '--role', 'coordinator', '--brief', '--dir', 'missing', '--run-id', 'r'];
  for (const limit of ['0', '-1', '1.1', '1e3', '9007199254740992']) {
    assert.throws(() => runQuery([...args, '--needs', '--affected-limit=' + limit]), /affected-limit/);
  }
  assert.throws(() => runQuery([...args, '--affected-limit=1']), /needs/);
  assert.throws(() => runQuery([...args, '--needs', '--affected-limit=1', '--affected-limit=2']), /affected-limit/);
});

test('run discovery stats artifacts only at read and final verification and rejects directories', t => {
  const f = fixture(t);
  const file = path.join(f.folder(f.assignments[0]), 'result.json');
  const stat = fs.lstatSync;
  let calls = 0;
  fs.lstatSync = (p, ...args) => {
    if (p === file) calls++;
    return stat(p, ...args);
  };
  try { f.inspect(); } finally { fs.lstatSync = stat; }
  assert.equal(calls, 2);
  fs.mkdirSync(file);
  assert.throws(f.inspect, /regular file/);
});

import { summarize } from '../scripts/lib/run-insights.mjs';

function memoryRun(size = 4) {
  const groups = [], entries = new Map(), observations = new Map();
  for (let i = 0; i < size; i++) {
    const groupId = 'g' + i;
    groups.push({ groupId, attempt: i + 1, status: 'waiting', reason: 'resource' });
    const resources = [
      { id: 'api', type: 'service', owner: 'env', access: 'shared-read' },
      { id: 'p' + i, type: 'data', owner: 'fixtures', access: 'exclusive-write' },
    ];
    entries.set(groupId, { assignment: { resources, dependsOn: [], scenarios: [{ id: 'S' }] } });
    observations.set(groupId, { readyResources: [] });
  }
  const context = { report: { groups, counts: { waiting: size } }, entries, snapshot: { groups: observations } };
  const summary = options => summarize(context, () => ({ action: 'check' }),
    { role: 'coordinator', needs: true, brief: true, ...options });
  return { groups, entries, observations, summary, context };
}

test('memory needs keep exact distinct counts, plan order and dependency gates at scale', () => {
  const f = memoryRun(2000);
  const out = f.summary({ limit: 1, affectedLimit: 2 });
  assert.equal(out.needsOmitted, 2000);
  assert.equal(out.needs[0].groups, 2000);
  assert.equal(out.needs[0].affectedOmitted, 1998);
  assert.deepEqual(out.needs[0].affected.map(a => a.attempt), [1, 2]);
  f.entries.get('g1').assignment.dependsOn.push('g0');
  f.observations.get('g2').readyResources.push('api');
  assert.equal(f.summary({ resource: 'API' }).needs[0].groups, 1998);
  f.groups[0].status = 'completed';
  assert.equal(f.summary({ resource: 'API' }).needs[0].firstGroup, 'g1');
});

test('memory filters count matching recipients only, before bounding resources', () => {
  const f = memoryRun();
  f.entries.get('g1').assignment.resources[0].access = 'exclusive-write';
  assert.equal(f.summary({ owner: 'fixtures', limit: 1 }).needs[0].id, 'p0');
  assert.equal(f.summary({ resourceType: 'data', limit: 1 }).needsOmitted, 3);
  assert.deepEqual(f.summary({ owner: 'ENV' }).needs, []);
  const out = f.summary({ resource: 'API', owner: 'env', resourceType: 'service', access: 'exclusive-write' });
  assert.equal(out.needs[0].firstGroup, 'g1');
  assert.equal(out.needs[0].groups, 1);
  assert.equal(out.needs[0].affected[0].attempt, 2);
  assert.equal(f.summary({ access: 'shared-read' }).needs[0].groups, 3);
});

test('handoff filters reject missing needs, duplicates and invalid values before IO', t => {
  const args = ['summary', '--role=coordinator', '--brief'];
  for (const [flag, valid, bad] of [['owner', 'main', ' main'], ['resource-type', 'data', 'invalid'], ['access', 'shared-read', 'read']]) {
    const opt = '--' + flag + '=' + valid;
    for (const flags of [[opt], ['--needs', opt, opt], ['--needs', '--' + flag + '=' + bad]]) {
      assert.throws(() => runQuery([...args, '--dir=x', '--run-id=y', ...flags]), new RegExp(flag));
    }
  }
  const f = coordinated(t);
  f.state.groups[1].readyResources = [];
  f.save();
  const result = f.query(...args, '--needs', '--owner=create', '--resource-type=data', '--access=exclusive-write');
  assert.deepEqual(result.needs.map(r => r.id), ['order']);
});

test('memory resource pages skip unique matches and avoid repeating shared entries', () => {
  const f = memoryRun();
  const page = opts => f.summary({ limit: 1, needsLimit: 2, ...opts });
  assert.deepEqual(page().needs.map(r => r.id), ['api', 'p0']);
  assert.equal(page().needsOmitted, 3);
  assert.deepEqual(page({ needsOffset: 2 }).needs.map(r => r.id), ['p1', 'p2']);
  assert.equal(page({ needsOffset: 2 }).needsOmitted, 1);
  assert.equal(page({ owner: 'fixtures', needsOffset: 3 }).needs[0].id, 'p3');
  assert.equal(page({ needsOffset: 99 }).needsOmitted, 0);
  assert.deepEqual(page({ needsOffset: 5 }).needs, []);
});

test('resource paging preserves independent ready and affected limits', t => {
  const args = ['summary', '--role=coordinator', '--brief'];
  const f = coordinated(t);
  f.state.groups[1].readyResources = [];
  f.save();
  const out = f.query(...args, '--needs', '--limit=1', '--needs-limit=2', '--needs-offset=1', '--affected-limit=1');
  assert.equal(out.ready.length, 1);
  assert.deepEqual(out.needs.map(r => r.id), ['product-P', 'order']);
  assert.equal(out.needsOmitted, 0);
  for (const flags of [['--needs-limit=1'], ['--needs-offset=0'], ['--needs', '--needs-limit=0'],
    ['--needs', '--needs-offset=01'], ['--needs', '--needs-offset=9007199254740992'],
    ['--needs', '--needs-offset=-1'], ['--needs', '--resource=api', '--needs-limit=2']]) {
    assert.throws(() => runQuery([...args, '--dir=x', '--run-id=y', ...flags]), /needs/);
  }
});

test('memory gap limits prioritize pending writes then interrupted groups, without exposing receipts', () => {
  const f = memoryRun(8);
  Object.assign(f.groups[5], { status: 'interrupted', reason: 'stopped' });
  Object.assign(f.groups[7], { pendingOperation: 'private', claimId: 'private', reason: 'pending' });
  f.groups[3].status = 'running';
  f.groups[4].status = 'completed';
  const out = f.summary({ gapLimit: 3, needs: false });
  assert.deepEqual(out.gaps.map(g => g.groupId), ['g7', 'g5', 'g0']);
  assert.deepEqual(out.gaps[0], out.firstGap);
  assert.equal(out.gapsOmitted, 3);
  assert.equal(out.reasons.resource, 4);
  assert.equal(out.reasons.stopped, 1);
  assert.doesNotMatch(JSON.stringify(out), /private/);
  assert.equal(f.summary().gaps, undefined);
});

test('gap summary CLI rejects invalid modes and keeps independent ready capacity', t => {
  const f = coordinated(t);
  const out = f.query('summary', '--role=coordinator', '--brief', '--gap-limit=2', '--limit=1');
  assert.equal(out.ready.length, 1);
  assert.equal(out.reasons.dependency, 1);
  assert.equal(out.gapsOmitted, 0);
  assert.equal(out.gaps[0].action, 'restore-prerequisite');
  for (const args of [['next'], ['summary', '--role=worker', '--brief'], ['summary', '--role=coordinator']]) {
    assert.throws(() => runQuery([...args, '--gap-limit=1']), /gap-limit/);
  }
});

test('memory wait statistics use observed nearest ranks and exclude incomplete attempts', async () => {
  const { timings } = await import('../scripts/lib/run-insights.mjs');
  const f = memoryRun(22);
  const claims = new Map();
  f.context.registry = { claims };
  for (const [i, row] of f.groups.entries()) {
    claims.set(i, { ...row, phase: 'start', readyAt: new Date(0).toISOString(),
      ...(i < 20 && { firstAt: new Date((19 - i) * 100).toISOString() }) });
  }
  const result = timings(f.context, true, undefined, true);
  assert.deepEqual(result.waitStats, { minMs: 0, p50Ms: 900, p90Ms: 1700, p95Ms: 1800,
    maxMs: 1900, meanMs: 950, zeroWait: 1 });
  assert.equal(result.measured, 20);
  assert.equal(result.pending, 2);
  assert.equal(result.attempts, undefined);
  assert.equal(timings(f.context, false).waitStats, undefined);
  assert.equal(timings(f.context, true, 'g0', true).waitStats.p95Ms, 1900);
  assert.equal(timings(f.context, true, 'g21', true).waitStats, null);
});

test('timing stats CLI keeps report and other actions unchanged', t => {
  const f = coordinated(t);
  assert.equal(f.query('timing', '--brief', '--stats').waitStats, null);
  for (const args of [['report'], ['status'], ['timing', '--stats']]) {
    assert.throws(() => runQuery([...args, '--stats']), /stats/);
  }
});

test('registry indexes unordered events, rejects sparse or disguised entries and invalid keys', async t => {
  const { appendEvent } = await import('../scripts/lib/run-registry.mjs');
  const f = coordinated(t);
  const registry = f.registry();
  assert.throws(() => appendEvent(registry, { action: 'claim', claimId: {} }), /identity/);
  assert.throws(() => appendEvent(registry, { action: 'begin-write', claimId: 'c', operation: ' ' }), /SHA/);
  const { claimId } = f.call('claim', 0);
  const read = fs.readdirSync;
  fs.readdirSync = (...args) => read(...args).reverse();
  try { assert.ok(f.registry().claims.has(claimId)); } finally { fs.readdirSync = read; }
  for (const name of ['999999999999.json', '2.json', '000000000002.JSON']) {
    const file = path.join(registry.dir, name);
    write(file, {});
    assert.throws(f.registry, /sequence/);
    fs.unlinkSync(file);
  }
  fs.mkdirSync(path.join(registry.dir, '.abc.tmp'));
  assert.throws(f.registry, /sequence/);
});

test('memory malformed clocks and starts before readiness never contribute to wait percentiles', async () => {
  const { timings, claimTiming } = await import('../scripts/lib/run-insights.mjs');
  const f = memoryRun(1);
  const at = s => new Date(s * 1000).toISOString();
  const claim = { groupId: 'g0', attempt: 1, approvedAt: at(1), readyAt: at(2), startedAt: at(3), firstAt: at(4) };
  f.context.registry = { claims: new Map([[1, claim]]) };
  const stats = () => timings(f.context, true, undefined, true);
  assert.equal(stats().waitStats.meanMs, 2000);
  for (const [field, value] of [['startedAt', at(0)], ['startedAt', at(1)], ['startedAt', 'invalid'],
    ['approvedAt', 'bad'], ['readyAt', 'bad'], ['firstAt', at(2)]]) {
    const prev = claim[field];
    claim[field] = value;
    assert.equal(stats().waitStats, null);
    assert.equal(stats().missing, 1);
    claim[field] = prev;
  }
  f.context.snapshot.observed = Date.parse(at(4));
  f.observations.get('g0').prerequisites = [{ id: 'a', at: at(1) }, { id: ' b ', at: at(3) }, { id: 'c', at: at(3) }];
  const timing = claimTiming(f.context.snapshot, { groupId: 'g0', scenarios: [{ id: 'S' }] });
  assert.equal(timing.readyAt, at(3));
  assert.equal(timing.lastPrerequisite, 'b');
});

test('memory overlay shares identities only inside the current observation', async () => {
  const { overlay } = await import('../scripts/lib/run-coordination.mjs');
  const f = memoryRun(2);
  const targets = { api: 'api', p0: 'same', p1: 'same' };
  f.context.coordination = { version: 1, allParticipants: true, targets };
  for (const { assignment } of f.entries.values()) Object.assign(assignment,
    { runId: 'r', browser: {}, target: { serviceVersion: 'v1' } });
  const check = () => {
    for (const g of f.groups) g.status = 'ready';
    overlay(f.context, { claims: new Map() });
    return f.groups[1].status;
  };
  assert.equal(check(), 'waiting');
  targets.p1 = 'different';
  assert.equal(check(), 'ready');
});

test('memory priority window agrees with stable full sorting across mixed capacities', async () => {
  const { priorityWindow } = await import('../scripts/lib/run-insights.mjs');
  const rows = Array.from({ length: 1000 }, (_, i) => ({ groupId: i, pendingOperation: i % 19 === 0,
    status: i % 3 ? 'waiting' : 'interrupted' }));
  const score = row => row.pendingOperation ? 0 : row.status === 'interrupted' ? 1 : 2;
  const sorted = [...rows].sort((a, b) => score(a) - score(b));
  for (const limit of [1, 2, 20, 90, 400, 2000]) {
    const window = priorityWindow(limit);
    for (const row of rows) window.push(row);
    assert.deepEqual(window.rows(), sorted.slice(0, limit));
  }
});

test('recovery focus retains totals and filters before limiting, including an empty group match', t => {
  const f = coordinated(t);
  const args = ['resume', '--preview', '--brief', '--limit=1'];
  const out = f.query(...args, '--action=restore-prerequisite');
  assert.equal(out.actions['check-and-claim'], 2);
  assert.equal(out.action, 'restore-prerequisite');
  assert.equal(out.matched, 1);
  assert.equal(out.preview[0].groupId, 'read');
  assert.equal(out.omitted, 0);
  const empty = f.query(...args, '--action=verify-write', '--group=product');
  assert.deepEqual(empty.preview, []);
  assert.equal(empty.matched, 0);
  const ready = f.query(...args, '--action=check-and-claim');
  assert.equal(ready.omitted, 1);
  assert.doesNotMatch(JSON.stringify(ready), /claimId|pendingOperation|outputDir/);
  assert.equal(f.registry().sequence, 1);
});

test('recovery focus rejects incompatible and repeated arguments before IO', () => {
  for (const flags of [['next'], ['resume'], ['resume', '--preview'], ['resume', '--preview', '--brief', '--action=verify-write']]) {
    assert.throws(() => runQuery([...flags, '--action=verify-write']), /action/);
  }
  for (const value of ['retain', '', 'fake', ' verify-write']) {
    assert.throws(() => runQuery(['resume', '--preview', '--brief', '--action=' + value]), /action/);
  }
});

test('memory recipient pagination counts authorized matches before skipping and preserves total groups', () => {
  const f = memoryRun(10);
  f.groups[0].claimId = 'busy';
  f.groups[2].reason = 'authorization';
  f.observations.get('g4').readyResources = ['api'];
  f.entries.get('g6').assignment.dependsOn = ['g5'];
  const page = affectedOffset => f.summary({ resource: 'API', affectedLimit: 2, affectedOffset }).needs[0];
  assert.equal(page(0).groups, 6);
  assert.equal(page(2).firstGroup, 'g1');
  assert.deepEqual(page(2).affected.map(g => g.attempt), [6, 8]);
  assert.equal(page(2).affectedOmitted, 2);
  assert.equal(page(4).affectedOmitted, 0);
  assert.deepEqual(page(20).affected, []);
  assert.equal(page(20).affectedOmitted, 0);
});

test('recipient offset validates scope and supports the focused CLI default limit', t => {
  const args = ['summary', '--role=coordinator', '--brief', '--needs'];
  for (const extra of [[], ['--resource=x', '--affected-offset=1']]) {
    assert.throws(() => runQuery([...args, ...extra, '--affected-offset=1']), /affected-offset/);
  }
  for (const value of ['-1', '01', '1e2', '9007199254740992', '']) {
    assert.throws(() => runQuery([...args, '--resource=x', '--affected-offset=' + value]), /affected-offset/);
  }
  const f = coordinated(t);
  for (const row of f.state.groups) row.readyResources = [];
  f.save();
  const out = f.query(...args, '--resource=PRODUCT-P', '--limit=1', '--affected-offset=1');
  assert.equal(out.needs[0].affected[0].groupId, 'create');
  assert.equal(out.needs[0].affectedOmitted, 0);
});

test('memory phase statistics distinguish preparation, dispatch and first action latency', async () => {
  const { timings } = await import('../scripts/lib/run-insights.mjs');
  const f = memoryRun(4);
  const at = n => new Date(n).toISOString();
  const claims = new Map();
  f.context.registry = { claims };
  for (const [i, row] of f.groups.entries()) claims.set(i, { ...row, approvedAt: at(0),
    readyAt: at(1000), startedAt: at(3000), firstAt: at(3500) });
  delete claims.get(1).startedAt;
  delete claims.get(2).approvedAt;
  delete claims.get(3).firstAt;
  const read = group => timings(f.context, true, group, true, true);
  const { preparation, dispatch, execution } = read().phaseStats;
  assert.equal(preparation.count, 2);
  assert.equal(preparation.stats.meanMs, 1000);
  assert.equal(dispatch.count, 2);
  assert.equal(dispatch.stats.p95Ms, 2000);
  assert.equal(execution.stats.p50Ms, 500);
  assert.equal(read().waitStats.meanMs, 2500);
  assert.deepEqual(read('g1').phaseStats.dispatch, { count: 0, stats: null });
  assert.equal(read('g2').phaseStats.preparation.stats, null);
  assert.equal(read('g3').phaseStats.execution.count, 0);
  assert.equal(timings(f.context).phaseStats, undefined);
});

test('phase CLI isolates optional statistics', t => {
  assert.throws(() => runQuery(['report', '--phases']), /phases/);
  const out = coordinated(t).query('timing', '--phases', '--brief');
  assert.equal(out.waitStats, undefined);
  assert.equal(out.phaseStats.preparation.count, 0);
});

test('memory clock parsing is independent of phase statistics and retries', async t => {
  const { timings } = await import('../scripts/lib/run-insights.mjs');
  const f = memoryRun(2);
  const iso = i => new Date(i).toISOString();
  const claim = { ...f.groups[0], approvedAt: iso(0), readyAt: iso(5), startedAt: iso(6), firstAt: iso(9) };
  f.context.registry = { claims: new Map([[1, claim]]) };
  const parse = t.mock.method(Date, 'parse');
  const result = timings(f.context, true, undefined, true, true);
  assert.equal(parse.mock.callCount(), 4);
  parse.mock.restore();
  assert.equal(result.firstMs, 9);
  assert.equal(result.phaseStats.dispatch.stats.meanMs, 1);
  assert.equal(result.pending, 1);
  assert.equal(result.measured, 1);
});

test('memory bounded slow waits match stable sorting with ties, empty history and group filters', async () => {
  const { timings } = await import('../scripts/lib/run-insights.mjs');
  const f = memoryRun(500);
  const claims = new Map();
  f.context.registry = { claims };
  const read = (limit, id) => timings(f.context, true, id, false, false, limit);
  assert.deepEqual(read(5).slow, []);
  const expected = [];
  for (const [i, row] of f.groups.entries()) {
    const waitMs = (i * 137) % 39;
    claims.set(i, { ...row, firstAt: new Date(waitMs).toISOString(), readyAt: new Date(0).toISOString() });
    expected.push({ groupId: row.groupId, attempt: row.attempt, waitMs, scenarioId: undefined });
  }
  expected.sort((a, b) => b.waitMs - a.waitMs);
  for (const n of [1, 2, 5, 50, 499, 501]) {
    const out = read(n);
    assert.deepEqual(out.slow, expected.slice(0, n));
    assert.equal(out.slowOmitted, Math.max(0, 500 - n));
  }
  assert.equal(read(5, 'g7').slow[0].groupId, 'g7');
  assert.equal(read().slow, undefined);
});

test('slow limit is brief timing only', t => {
  for (const flags of [['timing'], ['report'], ['status', '--brief']]) {
    assert.throws(() => runQuery([...flags, '--slow-limit=1']), /slow-limit/);
  }
  assert.deepEqual(coordinated(t).query('timing', '--brief', '--slow-limit=3').slow, []);
});

test('registry staged writes never iterate prior keys and preserve retry guards', async t => {
  const { appendEvent } = await import('../scripts/lib/run-registry.mjs');
  const f = coordinated(t);
  const { claimId } = f.call('claim', 1);
  f.call('start', 1, '--claim-id', claimId);
  const registry = f.registry();
  const old = 'a'.repeat(64), operation = 'b'.repeat(64);
  const keys = new Set([old]);
  keys[Symbol.iterator] = () => { throw Error('Unexpected full key copy'); };
  registry.claims.get(claimId).operations = keys;
  const event = { claimId, action: 'begin-write', operation };
  assert.throws(() => appendEvent(registry, { ...event, operation: old }), /already recorded/);
  assert.equal(keys.size, 1);
  assert.equal(registry.writes.size, 0);
  assert.equal(appendEvent(registry, event), true);
  assert.ok(keys.has(operation));
  assert.ok(keys.has(old));
  assert.equal(f.registry().writes.get(operation), 'pending');
});

test('concise run errors identify only the invalid option before any file access', () => {
  for (const [args, flag] of [
    [['resume'], 'preview'], [['status', '--preview'], 'preview'], [['next', '--role=x'], 'role'],
    [['report', '--brief'], 'brief'], [['report', '--group=g'], 'group'], [['status', '--group= '], 'group'],
    [['timing', '--dir= '], 'dir'], [['next', '--dir=private-path'], 'run-id'],
    [['summary', '--run-id=private-id'], 'dir'],
  ]) {
    assert.throws(() => runQuery(args), error => {
      assert.match(error.message, new RegExp('--' + flag));
      assert.doesNotMatch(error.message, /private-|\|/);
      assert.ok(error.message.length <= 64);
      return true;
    });
  }
});

function structuredRun(t) {
  const f = coordinated(t);
  f.state.contractVersion = 2;
  f.state.reviewResults = { scope: { contractVersion: 1, gate: 'execution-scope', reviewer: 'independent', attempt: 1,
    runId: f.plan.runId, revision: f.plan.groups[0].revision, subjectSha256: f.state.approvedPlanSha256,
    verdict: 'PASS', reviewFailures: [], checks: f.assignments.flatMap(a => a.scenarios.map(s =>
      ({ item: s.feature + '#' + s.id, status: 'PASS', findingIds: [] }))) } };
  for (const [i, row] of f.state.groups.entries()) {
    const a = f.assignments[i];
    const header = { contractVersion: 1, runId: a.runId, groupId: a.groupId, assignmentSha256: row.assignmentSha256,
      attempt: a.attempt, observedAt: f.state.observedAt, validUntil: f.state.validUntil };
    row.reviewAttempt = 1;
    row.reviewId = 'scope';
    row.serviceConfigs = { 'api-5410': '1'.repeat(64) };
    row.tenant = 'test';
    row.requiredStates = { 'product-P': 'published', order: 'created' };
    row.environmentResult = { ...header, services: a.resources.filter(r => r.type === 'service').map(r => ({
      resourceId: r.id, status: 'ready', owner: r.owner, mode: 'docker', ownership: 'borrowed',
      endpoint: a.environment.apiUrl, version: a.target.serviceVersion, configSha256: row.serviceConfigs[r.id],
      healthCheck: 'passed', evidence: ['health.log#1'] })) };
    row.fixtureResult = { ...header, firstItemId: a.scenarios[0].id, role: a.account.role, tenant: 'test',
      fixtures: a.resources.filter(r => r.type === 'data').map(r => ({
        resourceId: r.id, owner: r.owner, status: 'ready', origin: 'existing', entityId: r.id + '-1',
        tenantVerified: true, roleVerified: true, reusable: true, requiredState: row.requiredStates[r.id],
        actualState: row.requiredStates[r.id], evidence: ['fixtures.log#1'] })) };
  }
  f.save();
  return f;
}

test('v2 receipts release product before order creation and recheck at start', t => {
  const f = structuredRun(t);
  const [product, order] = f.state.groups;
  product.readyResources = [];
  order.fixtureResult.fixtures[1] = { resourceId: 'order', status: 'pending', reason: 'creating', owner: 'create', evidence: [] };
  f.save();
  const out = f.query('summary', '--role=coordinator', '--brief', '--limit=2', '--needs');
  assert.deepEqual(out.ready.map(g => g.groupId), ['product']);
  assert.deepEqual(out.needs.map(r => r.id), ['order']);
  assert.equal(out.firstGap.receiptIssue, 'pending');
  assert.throws(() => f.call('claim', 1), /resource/);
  const { claimId } = f.call('claim', 0);
  f.state.contractVersion = 1;
  f.save();
  assert.throws(() => f.call('start', 0, '--claim-id', claimId), /requires run-state v2/);
  f.state.contractVersion = 2;
  product.environmentResult.services[0].healthCheck = 'failed';
  f.save();
  assert.throws(() => f.call('start', 0, '--claim-id', claimId), /resource/);
  product.environmentResult.services[0].healthCheck = 'passed';
  f.save();
  f.call('start', 0, '--claim-id', claimId);
  assert.equal(f.inspect().groups[0].status, 'running');
});

test('v2 scope checks bind each approved item, independent reviewer, attempt, version and plan', t => {
  const f = structuredRun(t);
  const row = f.state.groups[0];
  const good = f.state.reviewResults.scope;
  for (const patch of [{ verdict: 'FAIL' }, { checks: [] }, { subjectSha256: '0'.repeat(64) },
    { revision: { ...good.revision, dirtySha256: '3'.repeat(64) } }, { reviewer: f.assignments[0].agent },
    { runId: 'r' }, { attempt: 2 }, { checks: [{ ...good.checks[0], item: 'other' }] }]) {
    f.state.reviewResults.scope = { ...good, ...patch };
    f.save();
    assert.equal(f.inspect().groups[0].reason, 'review-required');
  }
  f.state.contractVersion = 1;
  f.save();
  assert.throws(f.inspect, /require run-state v2/);
});

test('v2 preparation rejects borrowed scope drift, missing proofs and stale observations in memory', async t => {
  const { prepareResources } = await import('../scripts/lib/run-receipts.mjs');
  const f = structuredRun(t);
  const source = f.state.groups[0];
  for (const change of [
    r => delete r.environmentResult, r => delete r.fixtureResult, r => r.fixtureResult.role = 'other',
    r => r.fixtureResult.tenant = 'unknown', r => r.fixtureResult.firstItemId = 'wrong',
    r => r.environmentResult.validUntil = '2000-01-01T00:00:00Z', r => r.fixtureResult.attempt++,
    r => r.environmentResult.assignmentSha256 = '2'.repeat(64), r => r.environmentResult.groupId = 'wrong',
    r => r.environmentResult.services[0].endpoint = 'other', r => r.environmentResult.services[0].version = 'old',
    r => r.environmentResult.services[0].configSha256 = '3'.repeat(64),
    r => r.fixtureResult.fixtures[0].evidence = [], r => r.fixtureResult.fixtures[0].reusable = false,
    r => r.fixtureResult.fixtures[0].tenantVerified = false, r => r.fixtureResult.fixtures[0].actualState = 'draft',
    r => r.fixtureResult.fixtures[0].owner = 'other', r => r.fixtureResult.fixtures.push(r.fixtureResult.fixtures[0]),
  ]) {
    const row = structuredClone(source);
    change(row);
    const missing = prepareResources({ observed: Date.parse(f.state.observedAt), expires: Infinity }, row,
      { assignment: f.assignments[0], hash: source.assignmentSha256 });
    assert.ok(missing.size, change.toString());
    for (const key of missing.keys()) assert.ok(!row.readyResources.includes(key));
  }
});

test('v2 approved scope CLI requires all items for this checkout and rejects legacy completion', t => {
  const f = structuredRun(t);
  const reviewResult = f.state.reviewResults.scope;
  const all = reviewResult.checks;
  reviewResult.checks = all.slice(0, 1);
  f.save();
  assert.equal(f.inspect().groups[0].reason, 'review-required');
  /** 在背景檢查相同範圍的不同審查結果。 */
  const check = () => spawnSync(process.execPath, [cli, 'review-check', '--repo', f.repo, '--run-id', f.plan.runId,
    '--gate', 'execution-scope', '--attempt', '1', '--subject', path.join(f.root, 'approved-plan.json')],
  { input: JSON.stringify(reviewResult), windowsHide: true, encoding: 'utf8' });
  assert.equal(check().status, 1);
  reviewResult.checks = all;
  const checked = check();
  assert.equal(checked.status, 0, checked.stdout);
  assert.equal(JSON.parse(checked.stdout).eligibleToProceed, true);
  f.save();
  const { claimId } = f.call('claim', 0);
  f.call('start', 0, '--claim-id', claimId);
  f.complete(0);
  assert.throws(() => f.call('finish', 0, '--claim-id', claimId), /Verified completion/);
  const file = path.join(f.folder(f.assignments[0]), 'result.json');
  f.state.groups[0].resultSha256 = write(file, { ...JSON.parse(fs.readFileSync(file)), contractVersion: 2 });
  f.save();
  f.call('finish', 0, '--claim-id', claimId);
  assert.equal(f.inspect().groups[0].status, 'completed');
  f.state.contractVersion = 1;
  delete f.state.reviewResults;
  for (const row of f.state.groups) {
    for (const key of ['reviewId', 'reviewAttempt', 'fixtureResult', 'environmentResult']) delete row[key];
  }
  f.save();
  assert.equal(f.inspect().groups[0].status, 'unverified');
  assert.equal(reviewRun(f).counts.passed, 0);
});
