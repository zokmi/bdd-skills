import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { inspectRun } from '../scripts/lib/run-query.mjs';
import { contractExample } from './contract-example.mjs';

const cli = fileURLToPath(new URL('../scripts/bdd.mjs', import.meta.url));
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
  return hash(file);
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-read-run-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const repo = path.join(root, 'checkout');
  const feature = '.bdd/modules/store/orders/list.feature';
  fs.mkdirSync(path.dirname(path.join(repo, feature)), { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '--template=');
  fs.writeFileSync(path.join(repo, feature), '@OR-01\nScenario: Product\n@OR-02\nScenario: Create order\n@OR-03\nScenario: Read order\n');
  git('add', '-f', feature);
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'seed');
  const head = git('rev-parse', 'HEAD');
  const plan = contractExample('approved-plan');
  delete plan.selections;
  plan.scope = 'non-batch';
  const groupIds = ['product', 'create', 'read'];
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
  function complete() {
    const a = assignments[1], s = a.scenarios[0];
    const result = contractExample('result');
    Object.assign(result, { groupId: a.groupId, approvedPlanSha256: approvedPlan.sha256,
      resourceStates: a.resources.map(({ id }) => ({ id, released: true })) });
    result.artifacts.masking = null;
    Object.assign(result.scenarios[0], { id: s.id, feature, evidence: ['REPORT.md#or-02'] });
    fs.writeFileSync(path.join(a.outputDir, 'REPORT.md'), '## OR-02\nOrder created\n');
    write(path.join(a.outputDir, 'verification.json'), { rounds: [{
      repo: { name: path.basename(repo), url: '' }, head, revision, dirtyPaths: [],
      scenarios: [{ path: feature, ids: [s.id], role: s.kind }],
      result: { passed: 1, failed: 0, blocked: 0, notRun: 0 },
    }] });
    const resultSha256 = write(path.join(folder(a), 'result.json'), result);
    Object.assign(state.groups[1], { resultSha256, activity: 'completed', released: true });
    save();
  }
  save();
  const inspect = () => inspectRun(root, plan.runId);
  const run = (action, ...args) => spawnSync(process.execPath, [cli, 'run', action, '--dir', root, '--run-id', plan.runId, ...args], { encoding: 'utf8' });
  return { root, repo, plan, state, assignments, save, snapshot, inspect, run, complete, folder };
}

test('run CLI reports independent product before order creation and never writes', t => {
  const { root, run } = fixture(t);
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
  const waiting = JSON.parse(run('next', '--group', 'read').stdout);
  assert.equal(waiting.next, null);
  assert.equal(waiting.group.owner, 'create');
  assert.equal(waiting.reason, 'dependency');
  for (const flags of [['--group', 'missing'], ['--run-id', 'other'], ['--apply']]) {
    const invalid = run('status', ...flags);
    assert.equal(invalid.status, 2);
    assert.equal(invalid.stdout, '');
  }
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
