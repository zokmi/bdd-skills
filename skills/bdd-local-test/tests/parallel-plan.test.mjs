import { contractExample } from './contract-example.mjs';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runParallelCommand } from './parallel-command-fixture.mjs';
import { hasEngineeringCoverage, validateEngineeringChecks } from '../scripts/lib/engineering-checks.mjs';
import { resolveNewOutput } from '../scripts/lib/write-new-file.mjs';
import { qualityPlan } from '../scripts/lib/quality-plan.mjs';
import { validateBatchScope } from '../scripts/lib/approved-batch.mjs';
import { approvedRepoKey, compareApprovedPlan, loadApprovedPlan, parallelPlan } from '../scripts/lib/parallel-plan.mjs';

const cli = fileURLToPath(new URL('../scripts/bdd.mjs', import.meta.url));
const example = contractExample('assignment');
const writeJson = (file, value) => fs.writeFileSync(file, '\uFEFF' + JSON.stringify(value));
const planReference = file => ({ path: file, sha256: createHash('sha256').update(fs.readFileSync(file)).digest('hex') });

test('engineering source coverage reads each recorded ID once and stops at an invalid source', () => {
  let reads = 0;
  const ids = ['one', 'two'];
  const sources = ids.map(id => ({ id, path: 'source' }));
  Object.defineProperty(ids, 1, { get() { reads++; return 'two'; } });
  let objectReads = 0;
  const round = { engineeringChecks: ids, engineeringSources: sources,
    files: { get source() { objectReads++; return 'a'.repeat(40); } }, fileModes: { source: '100644' } };
  assert.equal(hasEngineeringCoverage(round), true);
  assert.equal(reads, 1);
  assert.equal(objectReads, 1);
  for (const [oid, mode, expected] of [[null, null, true], ['f'.repeat(64), '160000', true],
    [null, '100644', false], ['a'.repeat(40), null, false], ['bad', '100644', false], ['a'.repeat(40), '000000', false]]) {
    assert.equal(hasEngineeringCoverage({ ...round, files: { source: oid }, fileModes: { source: mode } }), expected);
  }
  reads = 0;
  sources[0].path = 'missing';
  assert.equal(hasEngineeringCoverage(round), false);
  assert.equal(reads, 0);
  assert.equal(hasEngineeringCoverage({ ...round, engineeringChecks: ['two', 'two'], engineeringSources: [sources[1], sources[1]] }), false);
});

test('interleaved engineering checks verify each source path once and reject unrepresentable Git paths', t => {
  const paths = ['ci/build.yml', 'src/check.js'];
  const checks = Array.from({ length: 40 }, (_, index) => ({
    id: 'check-' + index, path: paths[index % 2], action: 'Run', expected: 'Pass', evidence: 'Log',
  }));
  const absolute = t.mock.method(path.win32, 'isAbsolute');
  assert.equal(validateEngineeringChecks(checks, paths), checks);
  assert.equal(absolute.mock.callCount(), paths.length);
  const bad = 'ci/build\0.yml';
  assert.throws(() => validateEngineeringChecks([{ ...checks[0], path: bad }], [bad]), /changed non-Feature path/);
  let reads = 0;
  const files = Object.fromEntries(paths.map(file => [file, 'a'.repeat(40)]));
  const observed = new Proxy(files, { get(target, key) { reads++; return target[key]; } });
  const round = { files: observed, fileModes: Object.fromEntries(paths.map(file => [file, '100644'])),
    engineeringSources: checks, engineeringChecks: checks.map(check => check.id) };
  assert.equal(hasEngineeringCoverage(round), true);
  assert.equal(reads, paths.length);
  assert.equal(hasEngineeringCoverage({ ...round, engineeringChecks: [...round.engineeringChecks.slice(0, -1), 'stale'] }), false);
});

test('engineering-only feedback can be reviewed and assigned with its changed paths and exact checks', t => {
  const { dir, repo, git, file, plan, template, run } = fixture(t);
  const scenario = plan.groups[0].scenarios[0];
  const feature = scenario.feature;
  fs.writeFileSync(path.join(repo, feature), 'Feature: Orders\n@OR-01 @#42 @API\nScenario: Read order\n');
  fs.writeFileSync(path.join(repo, path.dirname(feature), 'MODULE.md'), '---\nprefix: OR\npaths:\n  - orders/**\n---\n');
  const commit = () => git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '--quiet', '-m', 'checks');
  git('add', '-f', '--', '.bdd');
  commit();
  const base = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, 'build.yml'), 'jobs: [test]\n');
  git('add', '--', 'build.yml');
  commit();
  const checks = [{ id: 'build-matrix', path: 'build.yml', action: 'Run the matrix', expected: 'All jobs pass', evidence: 'Job logs' }];
  const input = path.join(dir, 'checks.json');
  const source = path.join(dir, 'selection.json');
  const qualityArgs = ['--repo', repo, '--base', base, '--issue', '42', '--review-reason', 'Only the build changed',
    '--static-passed', '--impact-complete', '--engineering-checks', input];
  const quality = (...args) => spawnSync(process.execPath, [cli, 'quality-plan', ...qualityArgs, ...args], { encoding: 'utf8' });
  const localQuality = (...args) => runParallelCommand(t, qualityPlan, [...qualityArgs, ...args]);
  writeJson(input, checks);
  const selection = quality('--run-id', plan.runId, '--output', source);
  assert.equal(selection.status, 0, selection.stderr);
  const selected = JSON.parse(fs.readFileSync(source));
  assert.equal(selected.bddStatus, 'PENDING');
  assert.deepEqual(selected.selected, []);
  assert.deepEqual(selected.engineeringChecks, checks);
  plan.scope = 'batch';
  plan.selections = [JSON.parse(selection.stdout)];
  plan.groups = [{ ...plan.groups[0], revision: selected.revision, scenarios: [], engineeringChecks: checks }];
  writeJson(file, plan);
  const reviewFile = path.join(dir, 'engineering.md');
  const written = run('--report', '--output', reviewFile);
  assert.equal(written.status, 0, written.stderr);
  const review = fs.readFileSync(reviewFile, 'utf8');
  for (const value of Object.values(checks[0])) assert.ok(review.includes(value), value);
  assert.deepEqual(JSON.parse(written.stdout), {
    runId: plan.runId, scope: 'batch', approvedPlan: planReference(file),
    reportPath: fs.realpathSync.native(reviewFile), groupCount: 1, scenarioCount: 0, assertionCount: 0, engineeringCheckCount: 1,
  });
  template.target.head = selected.head;
  const templateFile = path.join(dir, 'template.json');
  writeJson(templateFile, template);
  const assignment = run('--template', templateFile);
  assert.equal(assignment.status, 0, assignment.stderr);
  const assigned = JSON.parse(assignment.stdout);
  assert.deepEqual(assigned.engineeringChecks, checks);
  const assignedFile = path.join(dir, 'assignment.json');
  writeJson(assignedFile, assigned);
  assert.equal(run('--assignment', assignedFile).status, 0);
  assigned.engineeringChecks[0].expected = 'Starts a job';
  writeJson(assignedFile, assigned);
  assert.notEqual(run('--assignment', assignedFile).status, 0);
  plan.groups[0].engineeringChecks = assigned.engineeringChecks;
  writeJson(file, plan);
  assert.notEqual(run('--report').status, 0);
  const validate = value => validateEngineeringChecks(value, selected.paths);
  const extraPaths = [checks[0].path];
  Object.defineProperty(extraPaths, 1, { get() { throw new Error('Read unrelated changed path'); } });
  assert.deepEqual(validateEngineeringChecks(checks, extraPaths), checks);
  const repeated = Array.from({ length: 128 }, (_, i) => ({ ...checks[0], id: 'check-' + i }));
  const absolute = t.mock.method(path.win32, 'isAbsolute');
  try {
    assert.equal(validateEngineeringChecks(repeated, selected.paths), repeated);
    assert.equal(absolute.mock.callCount(), 1);
  } finally { absolute.mock.restore(); }
  assert.throws(() => validate([]), /fewer than 1 item/);
  assert.throws(() => validate([checks[0], checks[0]]), /duplicate engineering check ID: build-matrix/);
  assert.throws(() => validate([{ ...checks[0], action: ' ' }]), /\/0\/action must match pattern/);
  writeJson(input, [{ ...checks[0], path: 'unchanged.yml' }]);
  const unchanged = quality();
  assert.equal(unchanged.status, 1);
  assert.match(unchanged.stderr, /changed non-Feature path in this batch: unchanged\.yml/);
  writeJson(input, checks);
  const orderSource = 'order-list.js';
  fs.writeFileSync(path.join(repo, orderSource), 'export const showOrders = true;\n');
  assert.equal(JSON.parse(localQuality().stdout).bddStatus, 'BLOCKED');
  const full = JSON.parse(localQuality('--full').stdout);
  assert.ok(full.selected.some(f => f.scenarios.some(s => s.ids.includes('OR-01'))));
  assert.equal(full.bddStatus, 'BLOCKED', 'FULL cannot stand in for mapping a second changed file');
  const mixedSource = path.join(dir, 'mixed-selection.json');
  const mixed = localQuality('--impact-scenario', orderSource + '=OR-01', '--run-id', plan.runId, '--output', mixedSource);
  assert.equal(mixed.status, 0, mixed.stderr);
  const mixedSelection = JSON.parse(fs.readFileSync(mixedSource));
  assert.deepEqual(mixedSelection.selected.map(f => [f.feature, f.scenarios.flatMap(s => s.ids)]), [[feature, ['OR-01']]]);
  assert.deepEqual(mixedSelection.engineeringChecks, checks);
  plan.selections = [JSON.parse(mixed.stdout)];
  plan.groups = [{ ...plan.groups[0], revision: mixedSelection.revision, scenarios: [scenario], engineeringChecks: checks }];
  writeJson(file, plan);
  template.target.dirtyPaths = [orderSource];
  writeJson(templateFile, template);
  const mixedAssignment = run('--template', templateFile);
  assert.equal(mixedAssignment.status, 0, mixedAssignment.stderr);
  const mixedGroup = JSON.parse(mixedAssignment.stdout);
  assert.deepEqual(mixedGroup.scenarios, [scenario]);
  assert.deepEqual(mixedGroup.engineeringChecks, checks);
  writeJson(input, [{ ...checks[0], path: feature }]);
  fs.appendFileSync(path.join(repo, feature), '\n');
  assert.notEqual(quality().status, 0);
});

const featurePath = '.bdd/modules/shop/order/list.feature';
let seed;
after(() => { if (seed) removeDirectory(seed.repo); });

function removeDirectory(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}

function gitIn(repo, ...args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
}

function repositorySeed() {
  if (seed) return seed;
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-approved-seed-'));
  try {
    gitIn(repo, 'init', '--quiet', '--template=');
    fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
    const featureFile = path.join(repo, featurePath);
    fs.mkdirSync(path.dirname(featureFile), { recursive: true });
    fs.writeFileSync(featureFile, '@OR-01\nScenario: First\n@OR-02\nScenario: Second\n');
    gitIn(repo, 'add', '-f', '--', featurePath);
    gitIn(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
      'commit', '--quiet', '--allow-empty', '-m', 'fixture');
    seed = { repo, head: gitIn(repo, 'rev-parse', 'HEAD') };
    return seed;
  } catch (error) {
    removeDirectory(repo);
    throw error;
  }
}

function fixture(t, { cliDispatch = false, readOnlyCheckout = false } = {}) {
  const { repo: source, head } = repositorySeed();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-approved-'));
  t.after(() => removeDirectory(dir));
  const file = path.join(dir, 'approved.json');
  const repo = readOnlyCheckout ? source : path.join(dir, 'checkout');
  if (!readOnlyCheckout) fs.cpSync(source, repo, { recursive: true, verbatimSymlinks: true });
  const git = (...args) => gitIn(repo, ...args);
  const groups = ['A', 'B'].map((groupId, i) => ({
    groupId, repo, revision: { head, dirtySha256: null }, scenarios: [{
      feature: featurePath, id: 'OR-0' + (i + 1), kind: 'changed',
      assertions: [{ requirement: '列表', action: '按下儲存', expected: 'A|B\n<C>', method: 'UI', evidence: '狀態截圖' }],
    }],
  }));
  const plan = { contractVersion: 3, scope: 'non-batch', runId: example.runId, groups };
  writeJson(file, plan);
  const template = structuredClone(example);
  delete template.scenarios;
  template.groupId = 'A';
  Object.assign(template.target, { repo, workDir: repo, head });
  function run(...args) {
    if (!cliDispatch) return runParallelCommand(t, parallelPlan, ['--plan', file, ...args]);
    return spawnSync(process.execPath, [cli, 'parallel-plan', '--plan', file, ...args], { encoding: 'utf8' });
  }
  return { dir, repo, git, head, file, plan, template, run };
}

function prepareTemplates(f, destination) {
  const files = f.plan.groups.map(({ groupId }) => {
    const name = groupId + '.template.json';
    writeJson(path.join(f.dir, name), { ...f.template, groupId, outputDir: path.join(destination, 'groups', groupId) });
    return name;
  });
  const manifest = path.join(f.dir, 'templates.json');
  writeJson(manifest, files);
  return { manifest, files, args: ['--templates', manifest, '--output-dir', destination] };
}

test('batch dispatch rejects malformed diagnostics and non-string Git object IDs', t => {
  const { dir, repo, head, file, plan } = fixture(t, { readOnlyCheckout: true });
  const selection = path.join(dir, 'selection.json');
  const batch = { issueScope: 'batch', runId: plan.runId, issue: '42', bddStatus: 'PENDING',
    level: 'TARGETED', staticPassed: true, repo, base: head, head, revision: plan.groups[0].revision,
    selected: plan.groups.map(({ scenarios: [s] }) => ({ feature: s.feature, scenarios: [{ ids: [s.id] }] })) };
  function load(fields) {
    writeJson(selection, { ...batch, ...fields });
    writeJson(file, { ...plan, scope: 'batch', selections: [planReference(selection)] });
    return loadApprovedPlan(file);
  }
  assert.equal(load({ lint: [], blockers: [] }).batchEvidence[0].base, head);
  const scans = t.mock.method(Map.prototype, 'values');
  try {
    assert.equal(validateBatchScope({ ...plan, selections: [planReference(selection)] }, () => {
      assert.fail('An exact single checkout does not require a Git family lookup');
    }).length, 1);
    assert.equal(scans.mock.callCount(), 0, 'a fully matched selection needs no second scan for omitted IDs');
  } finally { scans.mock.restore(); }
  for (const field of ['lint', 'blockers']) assert.throws(() => load({ [field]: {} }), /not ready for dispatch/);
  assert.throws(() => load({ base: [head] }), /Invalid batch selection repo, base or candidate revision/);
  assert.throws(() => load({ bddStatus: 'BLOCKED', engineeringChecks: [null] }), /not ready for dispatch/);
  assert.throws(() => load({ head: '', engineeringChecks: [null] }), /Invalid batch selection repo/);
  assert.throws(() => load({ selected: [null] }), error => error.message.includes(selection) && /Expected selected scenarios/.test(error.message));
  assert.throws(() => load({ selected: [{ ...batch.selected[0], scenarios: [null] }] }), /Missing batch scenario ID/);
  for (const bytes of [Buffer.from('{'), Buffer.from([0xff])]) {
    fs.writeFileSync(selection, bytes);
    writeJson(file, { ...plan, scope: 'batch', selections: [planReference(selection)] });
    assert.throws(() => loadApprovedPlan(file), { message: 'Invalid JSON in ' + selection });
  }
});

test('dispatch validates dependency names and cycles while permitting a known later group', t => {
  const f = fixture(t, { readOnlyCheckout: true });
  const dest = path.join(f.dir, 'dispatch');
  const { args, files } = prepareTemplates(f, dest);
  const [a, b] = files.map(file => path.join(f.dir, file));
  const first = JSON.parse(fs.readFileSync(a, 'utf8').replace(/^\uFEFF/, ''));
  const second = JSON.parse(fs.readFileSync(b, 'utf8').replace(/^\uFEFF/, ''));
  writeJson(a, { ...first, dependsOn: ['absent'] });
  const read = fs.readFileSync;
  let featureReads = 0;
  const observe = t.mock.method(fs, 'readFileSync', function (file, ...rest) {
    if (typeof file === 'string' && file.endsWith('.feature')) featureReads++;
    return read.call(this, file, ...rest);
  });
  assert.match(f.run('--template', a).stderr, /Unknown dependency: A depends on absent/);
  writeJson(a, { ...first, dependsOn: ['A'] });
  assert.match(f.run('--template', a).stderr, /dependency cycle: A -> A/);
  assert.equal(featureReads, 0, 'invalid templates need no live Feature read');
  observe.mock.restore();
  writeJson(a, { ...first, dependsOn: ['B'] });
  assert.equal(f.run('--template', a).status, 0);
  writeJson(b, { ...second, dependsOn: ['A'] });
  assert.match(f.run(...args).stderr, /dependency cycle/);
  assert.equal(fs.existsSync(dest), false);
  writeJson(b, second);
  const good = f.run(...args,'--dispatch-order');
  assert.equal(good.status, 0, good.stderr);
  const { assignments: records, groupIds, dispatchOrder } = JSON.parse(good.stdout);
  assert.deepEqual(groupIds,['A','B']);
  assert.deepEqual(dispatchOrder,[['B'],['A']]);
  const dispatch = () => f.run('--dispatch-order','--brief',...records.flatMap(file => ['--assignment',file]));
  const ordered = dispatch();
  assert.equal(ordered.status,0,ordered.stderr);
  assert.deepEqual(JSON.parse(ordered.stdout).dispatchOrder,[['B'],['A']]);
  const ready = (...flags) => f.run('--ready-only','--brief',...flags,...records.flatMap(file => ['--assignment',file]));
  assert.deepEqual(JSON.parse(ready('--active-group','B').stdout).readyGroups,[]);
  assert.deepEqual(JSON.parse(ready('--show-waiting','--active-group','B').stdout).waiting,
    [{groupId:'A',running:['B'],pending:[]}]);
  assert.deepEqual(JSON.parse(ready('--show-waiting').stdout).waiting,
    [{groupId:'A',running:[],pending:['B']}]);
  assert.deepEqual(JSON.parse(ready('--show-waiting','--completed-group','B').stdout).waiting,[]);
  assert.match(f.run('--show-waiting','--assignment',records[0]).stderr,/requires --ready-only/);
  assert.deepEqual(JSON.parse(ready('--completed-group','B').stdout).readyGroups,['A']);
  assert.match(ready('--completed-group','A').stderr,/Unmet/);
  assert.match(ready('--active-group','B','--completed-group','B').stderr,/conflicting/);
  assert.match(ready('--active-group','absent').stderr,/Unknown/);
  const secondRecord = JSON.parse(fs.readFileSync(records[1]));
  writeJson(records[1], { ...secondRecord, dependsOn: ['A'] });
  const preflight = f.run('--brief', ...records.flatMap(file => ['--assignment', file]));
  assert.equal(preflight.status, 1);
  assert.match(JSON.parse(preflight.stdout).firstIssue, /dependency cycle: A -> B -> A/);
  assert.equal(JSON.parse(dispatch().stdout).dispatchOrder, undefined);
});

test('multi-template publication checks final names as well as staging visibility', t => {
  const f = fixture(t);
  const destination = path.join(f.repo, 'dispatch');
  fs.appendFileSync(path.join(f.repo, '.git/info/exclude'), '\n/dispatch/.bdd-staging-*/\n');
  const { args } = prepareTemplates(f, destination);
  const denied = f.run(...args);
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /visible in the reviewed checkout/);
  assert.equal(fs.existsSync(destination), false);
  assert.equal(f.git('status', '--porcelain'), '');
  fs.appendFileSync(path.join(f.repo, '.git/info/exclude'), '/dispatch/groups/\n');
  assert.equal(f.run(...args).status, 0);
  assert.equal(f.git('status', '--porcelain'), '');
});

test('dispatch checks nested checkout visibility and delegates a tracked gitlink to its submodule', t => {
  const f = fixture(t);
  const nestedPath = 'components/library';
  const child = path.join(f.repo, nestedPath);
  const copy = name => fs.cpSync(path.join(repositorySeed().repo, name), path.join(child, name), { recursive: true });
  fs.mkdirSync(child, { recursive: true });
  copy('.bdd');
  f.git('add', '-f', '--', nestedPath + '/' + featurePath);
  copy('.git');
  const childExclude = path.join(child, '.git', 'info', 'exclude');
  fs.appendFileSync(childExclude, '\n/dispatch/\n');
  const commit = () => f.git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '-qm', 'update nested checkout');
  function dispatch() {
    f.plan.groups[0].revision.head = f.git('rev-parse', 'HEAD');
    f.plan.groups[1].repo = child;
    writeJson(f.file, f.plan);
    const destination = path.join(child, 'dispatch');
    const { args, files } = prepareTemplates(f, destination);
    for (const [i, file] of files.entries()) {
      const group = f.plan.groups[i];
      writeJson(path.join(f.dir, file), { ...f.template, groupId: group.groupId,
        target: { ...f.template.target, repo: group.repo, workDir: group.repo, head: group.revision.head },
        outputDir: path.join(destination, 'groups', group.groupId) });
    }
    return f.run(...args);
  }
  commit();
  const unregistered = dispatch();
  assert.equal(unregistered.status, 2);
  assert.match(unregistered.stderr, /visible in the reviewed checkout/);
  assert.equal(f.git('status', '--porcelain'), '');

  f.git('rm', '-qr', '--cached', '--', nestedPath);
  f.git('config', '-f', '.gitmodules', 'submodule.library.path', nestedPath);
  f.git('config', '-f', '.gitmodules', 'submodule.library.url', '../library.git');
  f.git('add', '--', '.gitmodules');
  f.git('update-index', '--add', '--cacheinfo', '160000', f.head, nestedPath);
  commit();
  assert.equal(f.git('ls-files', '--stage', '--', nestedPath), '160000 ' + f.head + ' 0\t' + nestedPath);
  fs.writeFileSync(childExclude, '/dispatch/.bdd-staging-*/\n');
  const visible = dispatch();
  assert.equal(visible.status, 2);
  assert.match(visible.stderr, /visible in the reviewed checkout/);
  fs.appendFileSync(childExclude, '/dispatch/groups/\n');
  const allowed = dispatch();
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.ok(JSON.parse(allowed.stdout).assignments.every(file => fs.existsSync(file)));
  fs.appendFileSync(childExclude, '/review.md\n');
  const report = path.join(child, 'review.md');
  const saved = f.run('--report', '--output', report);
  assert.equal(saved.status, 0, saved.stderr);
  assert.equal(JSON.parse(saved.stdout).reportPath, fs.realpathSync.native(report));
  const retry = f.run('--template', path.join(f.dir, 'missing-template'), '--output', report);
  assert.equal(retry.status, 2);
  assert.match(retry.stderr, /EEXIST/);
  assert.match(f.run('--report', '--output', path.join(child, 'visible.md')).stderr, /被 Git 忽略/);
  assert.match(f.run('--report', '--output', path.join(f.dir, 'dir-only') + path.sep).stderr, /指定新檔案/);
  assert.equal(fs.existsSync(path.join(f.dir, 'dir-only')), false);
  assert.equal(gitIn(child, 'status', '--porcelain'), '');
  assert.equal(f.git('status', '--porcelain', '--ignore-submodules=none'), '');
});

test('report, preflight and multi-template publication reject a plan replaced during the live Feature check', t => {
  const f = fixture(t);
  const { args } = prepareTemplates(f, path.join(f.dir, 'out'));
  const delivered = f.run(...args);
  assert.equal(delivered.status, 0, delivered.stderr);
  const assignments = JSON.parse(delivered.stdout).assignments;
  const staleOutput = path.join(f.dir, 'stale-batch');
  const secondBatch = prepareTemplates(f, staleOutput);
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', function(file, ...rest) {
    const bytes = read.call(this, file, ...rest);
    if (typeof file === 'string' && file.endsWith('.feature')) fs.appendFileSync(f.file, ' ');
    return bytes;
  });
  for (const query of [['--report'], assignments.flatMap(file => ['--assignment', file]), secondBatch.args]) {
    writeJson(f.file, f.plan);
    const response = f.run(...query);
    assert.equal(response.status, 2);
    assert.equal(response.stdout, '');
    assert.match(response.stderr, /changed before publication/);
  }
  assert.equal(fs.existsSync(staleOutput), false);
});

test('live review parses a shared physical Feature once and rejects later file or directory-link replacements', t => {
  const f = fixture(t);
  const actual = path.join(f.repo, featurePath);
  const alias = path.join(f.repo, 'alias'), outside = path.join(f.dir, 'other');
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  fs.mkdirSync(outside);
  fs.copyFileSync(actual, path.join(outside, 'list.feature'));
  fs.appendFileSync(path.join(f.repo, '.git/info/exclude'), '\n/alias\n');
  fs.symlinkSync(path.dirname(actual), alias, type);
  f.plan.groups[0].scenarios[0].feature = 'alias/list.feature';
  writeJson(f.file, f.plan);
  const read = fs.readFileSync;
  let reads = 0, change;
  t.mock.method(fs, 'readFileSync', function(file, ...args) {
    const bytes = read.call(this, file, ...args);
    if (file === fs.realpathSync.native(actual)) { reads++; change?.(); }
    return bytes;
  });
  const valid = f.run('--report');
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(reads, 1);
  const target = path.join(f.dir, 'stale.md');
  change = () => { fs.unlinkSync(alias); fs.symlinkSync(outside, alias, type); };
  assert.match(f.run('--report', '--output', target).stderr, /Feature changed during review.*alias/);
  assert.equal(fs.existsSync(target), false);
  fs.unlinkSync(alias);
  fs.symlinkSync(path.dirname(actual), alias, type);
  change = () => fs.writeFileSync(actual, 'Feature: replaced\n');
  assert.match(f.run('--report', '--output', target).stderr, /Feature changed during review/);
  assert.equal(fs.existsSync(target), false);
});

test('multi-template publication rejects visibility changes during the final Feature read', t => {
  const f = fixture(t), output = path.join(f.repo, 'dispatch');
  const exclude = path.join(f.repo, '.git/info/exclude');
  fs.writeFileSync(exclude, '/dispatch/\n');
  const { args } = prepareTemplates(f, output);
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', function(file, ...options) {
    if (typeof file === 'string' && file.endsWith('.feature')) fs.writeFileSync(exclude, '/dispatch/.bdd-staging-*/\n');
    return read.call(this, file, ...options);
  });
  const result = f.run(...args);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /visible in the reviewed checkout/);
  assert.equal(fs.existsSync(output), false);
});

test('single dispatch preserves the reviewed checkout and checks the plan before publishing', t => {
  const f = fixture(t);
  const template = path.join(f.dir, 'group.json');
  writeJson(template, f.template);
  const run = (...args) => f.run('--template', template, ...args);
  const visible = path.join(f.repo, 'assignment.json');
  assert.match(run('--output', visible).stderr, /被 Git 忽略/);
  assert.equal(fs.existsSync(visible), false);
  fs.appendFileSync(path.join(f.repo, '.git/info/exclude'), '\n/assignment.json\n');
  assert.equal(run('--output', visible).status, 0);
  assert.equal(f.git('status', '--porcelain'), '');
  const other = fixture(t);
  f.plan.groups[1].repo = other.repo;
  writeJson(f.file, f.plan);
  const otherVisible = path.join(other.repo, 'assignment.json');
  assert.match(run('--output', otherVisible).stderr, /被 Git 忽略/);
  assert.equal(fs.existsSync(otherVisible), false);
  f.plan.groups[1].repo = path.join(f.dir, 'offline');
  writeJson(f.file, f.plan);
  assert.equal(run('--output', path.join(f.dir, 'independent.json')).status, 0);

  writeJson(template, { ...f.template, resources: [...f.template.resources, f.template.resources[0]] });
  assert.match(run().stderr, /Duplicate assigned resource ID/);
  writeJson(template, f.template);
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', function (file, ...args) {
    const bytes = read.call(this, file, ...args);
    if (file === template) fs.appendFileSync(f.file, ' ');
    return bytes;
  });
  const stale = path.join(f.dir, 'stale.json');
  for (const args of [[], ['--output', stale]]) {
    const response = run(...args);
    assert.equal(response.status, 2);
    assert.equal(response.stdout, '');
    assert.match(response.stderr, /changed before publication/);
  }
  assert.equal(fs.existsSync(stale), false);
});

test('multi-template batch publishes complete assignments with bounded revision and feature reads', t => {
  const f = fixture(t);
  const destination = path.join(f.dir, 'dispatch');
  const { head, repo, plan } = f;
  const selection = path.join(f.dir, 'selection.json');
  writeJson(selection, {
    issueScope: 'batch', runId: plan.runId, issue: '42', bddStatus: 'PENDING', level: 'TARGETED', staticPassed: true,
    repo, base: head, head, revision: plan.groups[0].revision,
    selected: plan.groups.map(({ scenarios: [s] }) => ({ feature: s.feature, scenarios: [{ ids: [s.id] }] })),
  });
  Object.assign(plan, { scope: 'batch', selections: [{ path: selection, sha256: createHash('sha256').update(fs.readFileSync(selection)).digest('hex') }] });
  writeJson(f.file, plan);
  f.template.target.workDir = path.join(repo, '.bdd', 'modules');
  const { manifest, files, args } = prepareTemplates(f, destination);
  writeJson(manifest, [files[0], './' + files[0]]);
  const templateReads = t.mock.method(fs, 'readFileSync');
  try {
    assert.match(f.run(...args).stderr, /duplicate assignment group/);
    assert.ok(!templateReads.mock.calls.some(call => call.arguments[0] === path.join(f.dir, files[0])));
  } finally { templateReads.mock.restore(); }
  const invalidTrace = path.join(f.dir, 'invalid-dispatch-trace');
  const invalid = spawnSync(process.execPath, [cli, 'parallel-plan', '--plan', f.file, ...args],
    { encoding: 'utf8', env: { ...process.env, GIT_TRACE2_EVENT: invalidTrace } });
  assert.equal(invalid.status, 2, invalid.stderr);
  assert.match(invalid.stderr, /duplicate assignment group/);
  assert.equal(fs.existsSync(invalidTrace), false, 'duplicate groups in a single checkout need no Git process');
  assert.ok(!fs.existsSync(destination));
  writeJson(manifest, files);
  const trace = path.join(f.dir, 'dispatch-trace');
  const reads = fs.readFileSync;
  let featureReads = 0;
  t.mock.method(fs, 'readFileSync', function(file, ...rest) {
    if (typeof file === 'string' && file.endsWith('.feature')) featureReads++;
    return reads.call(this, file, ...rest);
  });
  const output = [];
  t.mock.method(console, 'log', line => output.push(line));
  const oldTrace = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = trace;
  try { assert.equal(parallelPlan(['--plan', f.file, ...args, '--relative-assignments']), 0); }
  finally {
    if (oldTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = oldTrace;
  }
  assert.equal(featureReads, 1);
  const queries = fs.readFileSync(trace, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line))
    .filter(event => event.event === 'start');
  assert.equal(queries.filter(event => event.argv.includes('status')).length, 2);
  assert.equal(queries.filter(event => event.argv.includes('--show-toplevel')).length, 1);
  const receipt = JSON.parse(output[0]);
  assert.equal(receipt.groupsDir, path.join(destination, 'groups'));
  assert.equal(receipt.assignments, undefined);
  assert.ok(receipt.assignmentPaths.every(file => !path.isAbsolute(file)));
  const assignments = receipt.assignmentPaths.map(file => path.join(receipt.groupsDir, file));
  const paths = plan.groups.map(g => path.join(destination, 'groups', g.groupId, 'coordination', 'attempt-1', 'assignment.json'));
  assert.deepEqual(assignments, paths);
  for (const [index, file] of assignments.entries()) {
    const before = output.length;
    assert.equal(parallelPlan(['--plan', f.file, '--template', path.join(f.dir, files[index])]), 0);
    assert.equal(output.length, before + 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), JSON.parse(output.at(-1)));
  }
  const preflightTrace = path.join(f.dir, 'preflight-trace');
  const preflight = spawnSync(process.execPath, [cli, 'parallel-plan', '--plan', f.file, ...paths.flatMap(file => ['--assignment', file])],
    { encoding: 'utf8', env: { ...process.env, GIT_TRACE2_EVENT: preflightTrace } });
  assert.equal(preflight.status, 0, preflight.stderr);
  assert.equal(fs.readFileSync(preflightTrace, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line))
    .filter(event => event.event === 'start' && event.argv.includes('--show-toplevel')).length, 1);
  assert.equal(f.run(...args).status, 2);
  assert.ok(paths.every(file => fs.existsSync(file)));
});

test('multi-template dispatch cleans up failed staging and preserves an existing directory', t => {
  const f = fixture(t);
  const destination = path.join(f.dir, 'dispatch');
  const { args, files } = prepareTemplates(f, destination);
  fs.mkdirSync(destination);
  assert.equal(f.run(...args).status, 2);
  assert.deepEqual(fs.readdirSync(destination), []);
  fs.rmdirSync(destination);
  const secondFile = path.join(f.dir, files[1]);
  const second = JSON.parse(fs.readFileSync(secondFile, 'utf8').replace(/^\uFEFF/, ''));
  const errors = [];
  t.mock.method(console, 'error', message => errors.push(message));
  const publish = () => parallelPlan(['--plan', f.file, ...args]);
  writeJson(secondFile, { ...second, outputDir: f.dir });
  assert.equal(publish(), 2);
  assert.match(errors.pop(), /direct child/);
  assert.ok(!fs.existsSync(destination));
  writeJson(secondFile, { ...second, outputDir: path.join(destination, 'groups', 'A') });
  assert.equal(publish(), 2);
  assert.ok(!fs.existsSync(destination));
  writeJson(secondFile, second);
  const feature = path.join(f.repo, f.plan.groups[0].scenarios[0].feature);
  const original = fs.readFileSync(feature);
  const write = fs.writeFileSync;
  let staged = false;
  t.mock.method(fs, 'writeFileSync', function(file, ...rest) {
    const result = write.call(this, file, ...rest);
    if (!staged && typeof file === 'string' && path.basename(file) === 'assignment.json') {
      staged = true;
      fs.appendFileSync(feature, '\n# edited before publication');
    }
    return result;
  });
  assert.equal(publish(), 2);
  assert.ok(staged);
  assert.match(errors.pop(), /Candidate revision changed/);
  assert.ok(!fs.existsSync(destination));
  fs.writeFileSync(feature, original);
  const retry = f.run(...args);
  assert.equal(retry.status, 0, retry.stderr);
  const { assignments } = JSON.parse(retry.stdout);
  assert.deepEqual(assignments.map(file => JSON.parse(fs.readFileSync(file)).groupId), ['A', 'B']);
});

test('multi-template dispatch accepts equivalent Windows drive letters', { skip: process.platform !== 'win32' }, t => {
  const f = fixture(t);
  const destination = path.join(f.dir, 'dispatch');
  const { args, files } = prepareTemplates(f, destination);
  const drive = destination[0];
  const otherCase = drive === drive.toUpperCase() ? drive.toLowerCase() : drive.toUpperCase();
  assert.match(destination, /^[a-z]:/i);
  for (const name of files) {
    const file = path.join(f.dir, name);
    const template = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    writeJson(file, { ...template, outputDir: otherCase + template.outputDir.slice(1) });
  }
  const result = f.run(...args);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(JSON.parse(result.stdout).assignments.every(file => fs.existsSync(file)));
});

test('multi-template dispatch checks scenario IDs after staging when Git ignores a working tree edit', t => {
  const f = fixture(t);
  const destination = path.join(f.dir, 'dispatch');
  const { args } = prepareTemplates(f, destination);
  const feature = f.plan.groups[0].scenarios[0].feature;
  f.git('update-index', '--assume-unchanged', '--', feature);
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', function(file, ...rest) {
    const result = write.call(this, file, ...rest);
    if (path.basename(file) === 'assignment.json') write(path.join(f.repo, feature), '@OR-02\nScenario: Second\n');
    return result;
  });
  const errors = [];
  t.mock.method(console, 'error', message => errors.push(message));
  assert.equal(parallelPlan(['--plan', f.file, ...args]), 2);
  assert.match(errors.join('\n'), /OR-01/);
  assert.equal(f.git('status', '--porcelain'), '');
  assert.ok(!fs.existsSync(destination));
});

test('concurrent multi-template publishers produce exactly one complete batch', async t => {
  const f = fixture(t);
  const destination = path.join(f.dir, 'dispatch');
  const { args } = prepareTemplates(f, destination);
  const run = () => new Promise(resolve => execFile(process.execPath, [cli, 'parallel-plan', '--plan', f.file, ...args],
    { encoding: 'utf8' }, (error, stdout, stderr) => resolve({ status: error?.code ?? 0, stdout, stderr })));
  const runs = await Promise.all([run(), run()]);
  assert.deepEqual(runs.map(run => run.status).sort(), [0, 2], JSON.stringify(runs));
  const { assignments } = JSON.parse(runs.find(run => !run.status).stdout);
  assert.deepEqual(assignments.map(file => JSON.parse(fs.readFileSync(file)).groupId), ['A', 'B']);
  assert.deepEqual(fs.readdirSync(destination), ['groups']);
});

test('an inaccessible workDir spelling cannot reuse a preceding valid subdirectory', t => {
  const f = fixture(t, { readOnlyCheckout: true });
  const root = fs.realpathSync.native(f.repo);
  const valid = path.join(root, '.bdd', 'modules');
  const approvedPlan = planReference(f.file);
  const output = [];
  t.mock.method(console, 'log', json => output.push(JSON.parse(json)));
  const components = ['invalid\0component'];
  if (process.platform !== 'win32') components.push('missing-component');
  for (const component of components) {
    const inaccessible = [root, component, '..', '.bdd', 'modules'].join(path.sep);
    assert.equal(path.resolve(inaccessible), valid);
    const inputs = f.plan.groups.map(({ groupId, scenarios }, index) => {
      const file = path.join(f.dir, groupId + '.json');
      writeJson(file, { ...f.template, groupId, scenarios, approvedPlan,
        target: { ...f.template.target, workDir: index === 0 ? valid : inaccessible } });
      return file;
    });
    assert.equal(parallelPlan(['--plan', f.file, ...inputs.flatMap(file => ['--assignment', file])]), 1);
    assert.deepEqual(output.at(-1).issues, ['Assignment workDir differs from the approved checkout: B']);
  }
});

test('normal CLI emits approved assignments and report rows and prevents partial dispatch', t => {
  const { dir, repo, file, plan, template, run } = fixture(t, { cliDispatch: true });
  // Complement the transport checks with the same parser and filesystem in this process.
  const local = (...args) => runParallelCommand(t, parallelPlan, ['--plan', file, ...args]);
  const assertions = plan.groups[0].scenarios[0].assertions;
  assertions.push({ ...assertions[0], expected: '清單已更新' });
  writeJson(file, plan);
  const templateFile = path.join(dir, 'template.json');
  const files = [];
  for (const group of plan.groups) {
    writeJson(templateFile, { ...template, groupId: group.groupId });
    const output = path.join(dir, group.groupId + '.json');
    const result = run('--template', templateFile, '--output', output);
    assert.equal(result.status, 0, result.stderr);
    const actual = JSON.parse(fs.readFileSync(output, 'utf8'));
    assert.deepEqual(actual.scenarios, group.scenarios);
    assert.deepEqual(actual.approvedPlan, planReference(file));
    files.push(output);
  }
  const whole = run('--assignment', files[1], '--assignment', files[0]);
  assert.equal(whole.status, 0, whole.stderr || whole.stdout);
  assert.deepEqual(JSON.parse(whole.stdout).issues, []);
  const reference = JSON.parse(whole.stdout).approvedPlan;
  assert.deepEqual(reference, planReference(file));
  const briefPass = local('--brief', '--assignment', files[1], '--assignment', files[0]);
  assert.equal(briefPass.status, 0, briefPass.stderr);
  assert.deepEqual(JSON.parse(briefPass.stdout), { runId: plan.runId, approvedPlan: reference, issueCount: 0 });

  const drifted = JSON.parse(fs.readFileSync(files[0]));
  const driftedFile = path.join(dir, 'drifted.json');
  const first = drifted.scenarios[0];
  for (let i = 0; i < 24; i++) drifted.scenarios.push({ ...first, id: 'OR-' + (10 + i) });
  writeJson(driftedFile, drifted);
  const driftedArgs = ['--assignment', driftedFile, '--assignment', files[1]];
  const detailed = local(...driftedArgs);
  const briefFail = run('--brief', ...driftedArgs);
  assert.equal(detailed.status, 1, detailed.stderr);
  assert.equal(briefFail.status, 1, briefFail.stderr);
  const { issues } = JSON.parse(detailed.stdout);
  assert.equal(issues.length, 24);
  assert.deepEqual(JSON.parse(briefFail.stdout), { runId: plan.runId, approvedPlan: reference, issueCount: issues.length, firstIssue: issues[0] });
  assert.ok(Buffer.byteLength(detailed.stdout) - Buffer.byteLength(briefFail.stdout) > 1000);
  const unsupported = run('--report', '--brief');
  assert.equal(unsupported.status, 2);
  assert.match(unsupported.stderr, /--brief requires --assignment/);
  const missing = local('--assignment', files[0]);
  assert.equal(missing.status, 1);
  assert.match(JSON.parse(missing.stdout).issues.join('\n'), /Missing approved group: B/);

  const report = local('--report');
  assert.equal(report.status, 0, report.stderr);
  assert.ok(report.stdout.startsWith('核准清單 SHA-256 `' + reference.sha256 + '`'));
  const assertionRows = report.stdout.trimEnd().split(/\r?\n/).filter(line => line.startsWith('|') && /OR-0[12]/.test(line));
  assert.equal(assertionRows.length, 3);
  assert.match(assertionRows[0], /A&#124;B<br>&#60;C&#62;/);
  for (const column of ['列表', '按下儲存', 'UI', '狀態截圖', 'OR-01']) assert.ok(assertionRows[0].includes(column));
  const reportPath = path.join(dir, 'review.md');
  const written = run('--report', '--output', reportPath);
  assert.equal(written.status, 0, written.stderr);
  assert.deepEqual(JSON.parse(written.stdout), {
    runId: plan.runId, scope: 'non-batch', approvedPlan: reference, reportPath: fs.realpathSync.native(reportPath),
    groupCount: 2, scenarioCount: 2, assertionCount: 3, engineeringCheckCount: 0,
  });
  assert.equal(fs.readFileSync(reportPath, 'utf8'), report.stdout);
  fs.writeFileSync(reportPath, 'existing');
  const collision = local('--report', '--output', reportPath);
  assert.equal(collision.status, 2);
  assert.equal(collision.stdout, '');
  assert.equal(fs.readFileSync(reportPath, 'utf8'), 'existing');

  // The current template selects B. Redirecting it over A must preserve the earlier dispatch.
  const originalAssignment = fs.readFileSync(files[0]);
  const errors = t.mock.method(console, 'error', () => {});
  function rejected(reason, ...args) {
    errors.mock.resetCalls();
    assert.equal(parallelPlan(['--plan', file, ...args]), 2);
    assert.equal(errors.mock.callCount(), 1);
    assert.match(errors.mock.calls[0].arguments[0], reason);
  }
  rejected(/EEXIST/, '--template', templateFile, '--output', files[0]);
  assert.deepEqual(fs.readFileSync(files[0]), originalAssignment);
  const stdout = run('--template', templateFile);
  assert.equal(stdout.status, 0, stdout.stderr);
  assert.deepEqual(JSON.parse(stdout.stdout), JSON.parse(fs.readFileSync(files[1], 'utf8')));
  writeJson(templateFile, { ...template, scenarios: [] });
  rejected(/Omit scenarios/, '--template', templateFile);
  rejected(/EEXIST/, '--report', '--output', files[0]);
  assert.deepEqual(fs.readFileSync(files[0]), originalAssignment);
  fs.writeFileSync(path.join(repo, 'different.txt'), 'candidate drift');
  const stalePath = path.join(dir, 'outdated.md');
  const stale = local('--report', '--output', stalePath);
  assert.equal(stale.status, 2);
  assert.match(stale.stderr, /Candidate revision changed/);
  assert.equal(stale.stdout, '');
  assert.equal(fs.existsSync(stalePath), false);
});

test('report file publication rechecks the plan bytes after rendering', t => {
  const { dir, file, plan } = fixture(t);
  const output = path.join(dir, 'review.md');
  const scenario = plan.groups[0].scenarios[0];
  scenario.assertions = Array(24).fill(scenario.assertions[0]);
  writeJson(file, plan);
  const replace = String.prototype.replace;
  let escapedIds = 0;
  t.mock.method(String.prototype, 'replace', function(pattern, ...args) {
    if (String(this) === scenario.id && pattern instanceof RegExp && pattern.source.startsWith('[&')) escapedIds++;
    return replace.call(this, pattern, ...args);
  });
  fs.appendFileSync(file, ' '.repeat(2 * 1024 * 1024));
  const read = fs.readFileSync, open = fs.openSync, chunk = fs.readSync;
  let completeReads = 0, hashingFd, message;
  const lengths = [];
  t.mock.method(fs, 'readFileSync', function (name, ...args) {
    const content = read.call(this, name, ...args);
    if (name === file) completeReads++;
    return content;
  });
  t.mock.method(fs, 'openSync', function (name, flags, ...args) {
    if (name === file && flags === 'r' && completeReads) {
      fs.appendFileSync(file, '\n');
      hashingFd = open.call(this, name, flags, ...args);
      return hashingFd;
    }
    return open.call(this, name, flags, ...args);
  });
  t.mock.method(fs, 'readSync', function (fd, buffer, offset, length, position) {
    if (fd === hashingFd) lengths.push(length);
    return chunk.call(this, fd, buffer, offset, length, position);
  });
  const receipt = t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', error => { message = error; });
  assert.equal(parallelPlan(['--plan', file, '--report', '--output', output]), 2);
  assert.match(message, /changed before publication/);
  assert.equal(completeReads, 1, 'only the initial JSON parse reads the entire plan');
  assert.equal(escapedIds, 1, 'all assertions use the same escaped scenario ID');
  assert.ok(lengths.length >= 3 && lengths.every(n => n <= 1024 * 1024));
  assert.equal(receipt.mock.callCount(), 0);
  assert.equal(fs.existsSync(output), false);
});

test('shared unavailable checkout is probed once and rejected for each affected group', t => {
  const f = fixture(t);
  const outside = path.join(f.dir, 'outside');
  fs.mkdirSync(outside);
  for (const group of f.plan.groups) group.repo = outside;
  writeJson(f.file, f.plan);
  const trace = path.join(f.dir, 'outside-trace.jsonl');
  const run = spawnSync(process.execPath, [cli, 'parallel-plan', '--plan', f.file, '--report'], {
    encoding: 'utf8', env: { ...process.env, GIT_TRACE2_EVENT: trace, GIT_CEILING_DIRECTORIES: f.dir },
  });
  assert.equal(run.status, 2, run.stderr);
  for (const { groupId } of f.plan.groups) assert.ok(run.stderr.includes('Cannot confirm candidate revision for ' + groupId));
  const calls = fs.readFileSync(trace, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.equal(calls.filter(row => row.event === 'start' && row.argv.includes('--show-prefix')).length, 1);
});

test('report paths through a directory link must be ignored in every reviewed checkout', t => {
  const f = fixture(t), other = fixture(t);
  f.plan.groups[1].repo = other.repo;
  f.plan.groups[1].revision.head = other.head;
  writeJson(f.file, f.plan);
  const alias = path.join(f.dir, 'other-checkout');
  fs.symlinkSync(other.repo, alias, process.platform === 'win32' ? 'junction' : 'dir');
  for (const root of [other.repo, alias]) {
    const visible = path.join(root, 'review.md');
    const denied = f.run('--report', '--output', visible);
    assert.equal(denied.status, 2);
    assert.match(denied.stderr, /被 Git 忽略/);
    assert.equal(denied.stdout, '');
    assert.equal(fs.existsSync(visible), false);
  }
  fs.appendFileSync(path.join(other.repo, '.git/info/exclude'), '\n/review-assets/*\n!/review-assets/visible.md\n*.feature\n');
  fs.mkdirSync(path.join(other.repo, 'review-assets'));
  for (const file of ['review-assets/visible.md', other.plan.groups[0].scenarios[0].feature]) {
    const denied = f.run('--report', '--output', path.join(alias, file));
    assert.equal(denied.status, 2);
    assert.match(denied.stderr, /被 Git 忽略/);
  }
  const report = path.join(alias, 'review-assets', '審查 table.md');
  const trace = path.join(f.dir, 'report-trace.jsonl');
  const saved = spawnSync(process.execPath, [cli, 'parallel-plan', '--plan', f.file, '--report', '--output', report],
    { encoding: 'utf8', env: { ...process.env, GIT_TRACE2_EVENT: trace } });
  assert.equal(saved.status, 0, saved.stderr);
  assert.equal(JSON.parse(saved.stdout).reportPath, fs.realpathSync.native(report));
  const ignores = fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(event => event.event === 'start' && event.argv.includes('check-ignore'));
  assert.equal(ignores.length, 1, 'the destination and its staging path share one Git query');
  const repeated = f.run('--report');
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.equal(fs.readFileSync(report, 'utf8'), repeated.stdout);
});

test('nested reviewed repositories stop querying Git directories after locating hidden staging', t => {
  const { repo, dir } = fixture(t);
  const child = path.join(repo, 'nested');
  fs.mkdirSync(child);
  execFileSync('git', ['init', '-q', '--template=', child]);
  for (const root of [repo, child]) fs.writeFileSync(path.join(root, '.gitignore'), 'review.json\n');
  const trace = path.join(dir, 'staging-trace.jsonl');
  const previous = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = trace;
  try {
    const { staged } = resolveNewOutput([repo, child], path.join(child, 'review.json'), '--output');
    assert.equal(path.dirname(staged), fs.realpathSync.native(path.join(repo, '.git')));
    const queries = fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      .filter(row => row.event === 'start' && row.argv.includes('--absolute-git-dir'));
    assert.equal(queries.length, 1);
  } finally {
    if (previous === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = previous;
  }
});

test('a concurrent Git status cannot see report staging files in a linked worktree', t => {
  const f = fixture(t);
  const linked = path.join(f.dir, 'linked');
  f.git('worktree', 'add', '--quiet', '--detach', linked, f.head);
  f.plan.groups[1].repo = linked;
  writeJson(f.file, f.plan);
  fs.appendFileSync(path.join(f.repo, '.git/info/exclude'), '\n/only-this.md\n*.txt\n');
  const gitStatus = repo => execFileSync('git', ['-C', repo, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' });
  const status = () => [gitStatus(f.repo), gitStatus(linked)];
  const baseline = status();
  assert.deepEqual(baseline, ['', '']);
  const link = fs.linkSync;
  const stagedNames = [];
  t.mock.method(console, 'log', () => {});
  t.mock.method(fs, 'linkSync', (staged, file) => {
    stagedNames.push(staged);
    assert.equal(fs.existsSync(staged), true);
    assert.deepEqual(status(), baseline);
    link(staged, file);
    assert.deepEqual(status(), baseline);
  });
  for (const name of ['only-this.md', 'any.txt']) {
    const report = path.join(linked, name);
    assert.equal(parallelPlan(['--plan', f.file, '--report', '--output', report]), 0);
    assert.ok(fs.statSync(report).size > 0);
  }
  assert.equal(stagedNames.length, 2);
  assert.ok(stagedNames.every(file => !fs.existsSync(file)));
});

test('batch comparison shares repeated paths and rechecks a retargeted directory link', t => {
  const { dir, repo, file, plan: document, template } = fixture(t);
  const group = document.groups[0];
  document.groups = Array.from({ length: 8 }, (_, i) => ({
    ...group, groupId: 'G' + i, scenarios: [{ ...group.scenarios[0], id: 'OR-' + (10 + i) }],
  }));
  writeJson(file, document);
  const plan = loadApprovedPlan(file);
  const groups = plan.groups;
  const records = groups.map(({ groupId, scenarios }) => ({
    ...template, groupId, scenarios, target: { ...template.target }, approvedPlan: plan.reference,
  }));
  const realpath = fs.realpathSync.native;
  let lookups = 0;
  const measured = t.mock.method(fs.realpathSync, 'native', value => {
    lookups++;
    return realpath(value);
  });
  const exists = t.mock.method(fs, 'existsSync');
  groups.map = () => { throw new Error('ordered group comparison rebuilt a lookup'); };
  try { assert.deepEqual(compareApprovedPlan(plan, records), []); }
  finally { delete groups.map; }
  assert.equal(lookups, 4, 'sample the checkout and plan once, then recheck both');
  assert.equal(exists.mock.callCount(), 0);
  exists.mock.restore();
  measured.mock.restore();

  const missing = path.join(dir, 'missing');
  groups[0].repo = records[0].target.repo = missing;
  assert.deepEqual(compareApprovedPlan(plan, records), []);
  records[0].target.repo = missing + '-other';
  assert.match(compareApprovedPlan(plan, records).join('\n'), /repo mismatch: G0/);

  const alias = path.join(dir, 'checkout-alias');
  const other = path.join(dir, 'other-checkout');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.mkdirSync(other);
  fs.symlinkSync(repo, alias, linkType);
  for (const record of records) record.target.repo = alias;
  groups[0].repo = repo;
  groups.at(-1).repo = records.at(-1).target.repo = other;
  let moved = false;
  t.mock.method(fs.realpathSync, 'native', value => {
    if (value === other && !moved) {
      moved = true;
      fs.unlinkSync(alias);
      fs.symlinkSync(other, alias, linkType);
    }
    return realpath(value);
  });
  const issues = compareApprovedPlan(plan, records);
  assert.ok(moved);
  assert.ok(issues.some(issue => issue.includes(alias)), issues.join('\n'));
  assert.match(compareApprovedPlan(plan, records).join('\n'), /repo mismatch: G0/);
});

test('approved path keys retain unresolved paths and surface resolution errors for visible paths', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-path-key-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const missing = path.join(dir, 'absent');
  const file = path.join(dir, 'file');
  fs.writeFileSync(file, '');
  assert.equal(approvedRepoKey(missing), missing);
  assert.equal(approvedRepoKey(path.join(file, 'child')), path.join(file, 'child'));
  const denied = Object.assign(new Error('access denied'), { code: 'EACCES' });
  t.mock.method(fs.realpathSync, 'native', () => { throw denied; });
  assert.equal(approvedRepoKey(missing), missing);
  assert.throws(() => approvedRepoKey(file), error => error === denied);
});

test('bound assignments reject drift in scope, owner, assertions and the reviewed plan bytes', t => {
  const { dir, file, plan, template } = fixture(t);
  const approved = loadApprovedPlan(file);
  const records = plan.groups.map(g => ({
    runId: plan.runId, groupId: g.groupId, target: template.target,
    scenarios: g.scenarios, approvedPlan: approved.reference,
  }));
  const rows = approved.groups[0].scenarios;
  const scenarioMap = rows.map = t.mock.fn(Array.prototype.map);
  assert.deepEqual(compareApprovedPlan(approved, records), []);
  assert.equal(scenarioMap.mock.callCount(), 0, 'matching rows do not allocate a keyed comparison');
  delete rows.map;
  const group = approved.groups[0];
  const many = Array.from({ length: 250 }, (_, i) => ({ ...rows[0], id: 'OR-' + i }));
  const changed = [...many.slice(0, -1), { ...many.at(-1), id: 'OR-extra' }];
  const stringify = JSON.stringify;
  let scenarioKeys = 0;
  const encoded = t.mock.method(JSON, 'stringify', (value, ...args) => {
    if (Array.isArray(value) && value[0] === rows[0].feature) scenarioKeys++;
    return stringify(value, ...args);
  });
  const tailIssues = compareApprovedPlan({ ...approved, groups: [{ ...group, scenarios: many }] },
    [{ ...records[0], scenarios: changed }]);
  encoded.mock.restore();
  assert.equal(scenarioKeys, 2, 'only the mismatching suffix needs keyed lookups');
  assert.equal(tailIssues.length, 2);
  assert.match(tailIssues[0], /OR-extra/);
  assert.match(tailIssues[1], /OR-249/);
  const cases = [
    [a => { a.runId = 'another-run'; }, /runId mismatch/],
    [a => { a.groupId = 'B'; }, /duplicate assignment group/],
    [a => { a.groupId = 'C'; }, /assignment group: C/],
    [a => { a.scenarios = []; }, /Missing approved scenario: A\/.*OR-01/],
    [a => { a.scenarios.push(a.scenarios[0]); }, /duplicate assigned scenario/],
    [a => { a.scenarios[0].id = 'OR-10'; }, /Unexpected or duplicate assigned scenario/],
    [a => { a.scenarios[0].kind = 'regression'; }, /kind or assertions differ/],
    [a => { a.scenarios[0].assertions[0].evidence = 'different'; }, /kind or assertions differ/],
    [a => { a.target.repo = os.tmpdir(); }, /repo mismatch/],
    [a => { delete a.approvedPlan; }, /reference mismatch/],
    [a => { a.approvedPlan.path = path.join(dir, 'other.json'); }, /reference mismatch/],
  ];
  for (const [edit, expected] of cases) {
    const actual = structuredClone(records);
    edit(actual[0]);
    assert.match(compareApprovedPlan(approved, actual).join('\n'), expected);
  }
  fs.appendFileSync(file, '\n');
  assert.match(compareApprovedPlan(loadApprovedPlan(file), records).join('\n'), /reference mismatch/);
});

test('review rechecks a shared checkout path before accepting its approved groups', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-review-path-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'approved.json');
  const plan = contractExample('approved-plan');
  plan.scope = 'non-batch';
  delete plan.selections;
  const first = plan.groups[0];
  plan.groups = Array.from({ length: 5 }, (_, index) => ({
    ...first, repo: dir, groupId: 'group-' + index,
    scenarios: [{ ...first.scenarios[0], id: 'SS-' + (10 + index) }],
  }));
  writeJson(file, plan);
  const resolve = fs.realpathSync.native;
  let reads = 0, moved = false;
  t.mock.method(fs.realpathSync, 'native', name => {
    if (name !== dir) return resolve(name);
    reads++;
    return moved && reads === 2 ? path.join(dir, 'replacement') : resolve(name);
  });
  assert.equal(loadApprovedPlan(file).groups.length, 5);
  assert.equal(reads, 2);
  moved = true;
  reads = 0;
  assert.throws(() => loadApprovedPlan(file), /Approved repo changed during validation/);
});

test('invalid or ambiguous approved plans stop before assignments are created', t => {
  const { file, plan } = fixture(t, { readOnlyCheckout: true });
  const bulk = structuredClone(plan);
  const row = bulk.groups[0].scenarios[0];
  bulk.groups[0].scenarios = Array.from({ length: 256 }, (_, i) => ({ ...row, id: 'CASE-' + i }));
  writeJson(file, bulk);
  const absolute = t.mock.method(path.win32, 'isAbsolute', path.win32.isAbsolute);
  loadApprovedPlan(file);
  assert.equal(absolute.mock.calls.filter(call => call.arguments[0] === row.feature).length, 2);
  absolute.mock.restore();
  const cases = [
    [p => { p.groups = []; }, /approved plan schema/],
    [p => { delete p.groups[0].revision; }, /approved plan schema/],
    [p => { p.groups[0].revision.head = 'abcd'; }, /approved plan schema/],
    [p => { p.groups[0].revision.dirtySha256 = ''; }, /approved plan schema/],
    [p => { p.contractVersion = 1; }, /approved plan schema/],
    [p => { p.groups[0].scenarios[0].assertions[0].expected = ' '; }, /approved plan schema/],
    [p => { p.groups[1].groupId = 'a'; }, /Duplicate approved group/],
    [p => { p.groups[0].repo = './app'; }, /absolute approved repo/],
    [p => { p.groups[0].scenarios[0].feature = '../app.feature'; }, /repo-relative feature/],
    [p => { p.groups[1].scenarios = p.groups[0].scenarios; }, /Duplicate approved scenario/],
  ];
  for (const [edit, reason] of cases) {
    const bad = structuredClone(plan);
    edit(bad);
    writeJson(file, bad);
    assert.throws(() => loadApprovedPlan(file), reason);
  }
});

test('review checks Feature paths inside the checkout and shares work for IDs from the same Feature', t => {
  const { dir, repo, file, plan, run } = fixture(t);
  const [first, second] = plan.groups;
  first.scenarios.push(second.scenarios[0]);
  plan.groups = [first];
  const link = path.join(repo, 'linked-spec');
  const logical = 'linked-spec/list.feature';
  for (const scenario of first.scenarios) scenario.feature = logical;
  fs.appendFileSync(path.join(repo, '.git/info/exclude'), '\n/linked-spec\n');
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(path.dirname(path.join(repo, featurePath)), link, type);
  writeJson(file, plan);
  const keys = t.mock.method(JSON, 'stringify');
  const escapes = t.mock.method(String.prototype, 'replace');
  const filter = Array.prototype.filter;
  let smallFilters = 0, report;
  Array.prototype.filter = function (...args) {
    if (this.length === 1 && /^OR-0[12]$/.test(this[0])) smallFilters++;
    return filter.apply(this, args);
  };
  try { report = run('--report'); }
  finally { Array.prototype.filter = filter; }
  assert.equal(report.status, 0, report.stderr);
  assert.ok(!keys.mock.calls.some(({ arguments: [value] }) => Array.isArray(value) && value[0] === logical));
  assert.equal(smallFilters, 0);
  assert.equal(escapes.mock.calls.filter(call => String(call.this) === logical).length, 1);
  keys.mock.restore(); escapes.mock.restore();
  const external = path.join(dir, 'external');
  fs.mkdirSync(external);
  fs.copyFileSync(path.join(repo, featurePath), path.join(external, 'list.feature'));
  fs.unlinkSync(link);
  fs.symlinkSync(external, link, type);
  const reads = t.mock.method(fs, 'readFileSync');
  const rejected = run('--report');
  assert.equal(rejected.status, 2, rejected.stdout);
  assert.match(rejected.stderr, /Feature resolves outside/);
  assert.ok(!reads.mock.calls.some(call => String(call.arguments[0]).startsWith(external)));
});

test('same scenario cannot be dispatched twice through linked worktrees', t => {
  const { dir, file, plan, git } = fixture(t);
  const linked = path.join(dir, 'linked checkout');
  git('worktree', 'add', '--quiet', '--detach', linked, 'HEAD');
  plan.groups[1].repo = linked;
  plan.groups[1].scenarios = plan.groups[0].scenarios;
  writeJson(file, plan);
  assert.throws(() => loadApprovedPlan(file), /Duplicate approved scenario/);
  const other = path.join(dir, 'unrelated');
  git('init', '--quiet', '--template=', other);
  plan.groups[1].repo = other;
  writeJson(file, plan);
  assert.equal(loadApprovedPlan(file).groups.length, 2);
});

test('batch dispatch rejects a real but stale ID at review, template, preflight and summary', t => {
  const { dir, repo, git, file, plan, template, run } = fixture(t);
  const [prior, current] = plan.groups.map(g => g.scenarios[0]);
  const featureFile = path.join(repo, current.feature);
  fs.writeFileSync(featureFile, 'Feature: Orders\n@OR-01 @#42 @API\nScenario: First feedback\n@OR-02 @#42 @API\nScenario: Second feedback\n');
  fs.writeFileSync(path.join(path.dirname(featureFile), 'MODULE.md'), '---\nprefix: OR\npaths:\n  - receipt.txt\n---\n');
  fs.writeFileSync(path.join(repo, 'receipt.txt'), 'old amount\n');
  const commit = (...args) => git('-c', 'user.name=Test', '-c', 'user.email=bdd@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '--quiet', '-m', 'feedback', ...args);
  git('add', '-f', '--', '.bdd', 'receipt.txt');
  commit();
  fs.writeFileSync(path.join(repo, 'receipt.txt'), 'correct amount\n');
  commit('--only', '--', 'receipt.txt');
  const [base, head] = git('rev-parse', 'HEAD^', 'HEAD').split(/\r?\n/);
  template.target.head = head;
  plan.groups[0].revision.head = template.target.head;
  const source = path.join(dir, 'quality-plan.json');
  const saved = JSON.parse(execFileSync(process.execPath, [cli, 'quality-plan', '--repo', repo, '--issue', '42',
    '--base', base, '--review-reason', 'correct amount for second feedback', '--impact-scenario', 'receipt.txt=' + current.id,
    '--static-passed', '--impact-complete', '--run-id', plan.runId, '--output', source], { encoding: 'utf8' }));
  const candidate = JSON.parse(fs.readFileSync(source, 'utf8'));
  function reference(selection) {
    writeJson(source, selection);
    return { path: source, sha256: createHash('sha256').update(fs.readFileSync(source)).digest('hex') };
  }
  plan.scope = 'batch';
  plan.groups = [plan.groups[0]];
  plan.groups[0].scenarios = [current];
  plan.selections = [saved];
  writeJson(file, plan);
  const templateFile = path.join(dir, 'template.json');
  const dispatched = path.join(dir, 'assignment.json');
  writeJson(templateFile, template);
  assert.equal(run('--template', templateFile, '--output', dispatched).status, 0);
  assert.equal(run('--assignment', dispatched).status, 0);
  const changed = JSON.parse(fs.readFileSync(dispatched, 'utf8'));
  changed.scenarios[0].id = current.id.toLowerCase();
  writeJson(dispatched, changed);
  assert.equal(run('--assignment', dispatched).status, 1);
  plan.groups[0].scenarios = [prior];
  writeJson(file, plan);
  const output = path.join(dir, 'must-not-exist.json');
  const errors = t.mock.method(console, 'error', () => {});
  for (const args of [['--report'], ['--template', templateFile, '--output', output], ['--assignment', dispatched]]) {
    errors.mock.resetCalls();
    assert.equal(parallelPlan(['--plan', file, ...args]), 2);
    assert.equal(errors.mock.callCount(), 1);
    const message = errors.mock.calls[0].arguments[0];
    assert.match(message, /Missing selected scenario: .*OR-02/);
    assert.match(message, /Unexpected approved scenario: .*OR-01/);
  }
  assert.equal(fs.existsSync(output), false);
  assert.equal(spawnSync(process.execPath, [cli, 'parallel-summary', '--assignment', dispatched,
    '--output-dir', path.join(dir, 'summary')]).status, 2);
  plan.groups[0].scenarios = [current];
  writeJson(file, plan);
  fs.appendFileSync(source, '\n');
  assert.throws(() => loadApprovedPlan(file), /SHA-256 mismatch/);

  for (const [edit, error] of [
    [p => { p.runId = 'previous-round'; }, /runId/],
    [p => { p.bddStatus = 'BLOCKED'; }, /ready/],
    [p => { p.bddStatus = 'SKIPPED'; }, /ready/],
    [p => { p.revision.dirtySha256 = 'a'.repeat(64); }, /checkout and revision/],
    [p => { p.selected[0].feature = 'wrong.feature'; }, /Missing selected scenario: wrong.feature/],
    [p => { p.selected.push(p.selected[0]); }, /Duplicate batch scenario/],
    [p => { p.selected[0].scenarios[0].ids.push('unknown', 'unknown'); }, /Duplicate batch scenario/],
  ]) {
    const changed = structuredClone(candidate);
    edit(changed);
    plan.selections = [reference(changed)];
    writeJson(file, plan);
    assert.throws(() => loadApprovedPlan(file), error);
  }
  delete plan.selections;
  writeJson(file, plan);
  assert.throws(() => loadApprovedPlan(file), /approved plan schema/);
});

test('one batch selection covers the union of assignments in linked worktrees at the same revision', t => {
  const { dir, repo, head, git, file, plan, template, run } = fixture(t);
  const linked = path.join(dir, 'linked');
  git('worktree', 'add', '--quiet', '--detach', linked, head);
  plan.groups[1].repo = linked;
  const source = path.join(dir, 'selection.json');
  const candidate = {
    runId: plan.runId, repo, base: head, head, revision: plan.groups[0].revision, issue: '42', issueScope: 'batch',
    level: 'TARGETED', staticPassed: true, bddStatus: 'PENDING',
    selected: [{ feature: plan.groups[0].scenarios[0].feature, scenarios: [{ ids: ['OR-01'] }, { ids: ['OR-02'] }] }],
  };
  writeJson(source, candidate);
  plan.scope = 'batch';
  plan.selections = [{ path: source, sha256: createHash('sha256').update(fs.readFileSync(source)).digest('hex') }];
  writeJson(file, plan);
  const report = run('--report');
  assert.equal(report.status, 0, report.stderr);
  assert.match(report.stdout, /issue #42/);
  const approvedPlan = planReference(file);
  const shared = path.join(repo, '.bdd', 'modules');
  const files = plan.groups.map(group => {
    const output = path.join(dir, group.groupId + '.json');
    writeJson(output, { ...template, groupId: group.groupId, scenarios: group.scenarios, approvedPlan,
      target: { ...template.target, repo: group.repo, workDir: shared } });
    return output;
  });
  const preflight = run(...files.flatMap(output => ['--assignment', output]));
  assert.equal(preflight.status, 1, preflight.stderr);
  assert.deepEqual(JSON.parse(preflight.stdout).issues, ['Assignment workDir differs from the approved checkout: B']);
  // Both groups now name a single checkout. A selection spelled with a linked
  // worktree still belongs to it, while an independent repo at the same SHA does not.
  plan.groups[1].repo = repo;
  writeJson(source, { ...candidate, repo: linked });
  plan.selections = [planReference(source)];
  writeJson(file, plan);
  assert.equal(loadApprovedPlan(file).batchEvidence[0].repo, linked);
  const other = repositorySeed().repo;
  assert.equal(gitIn(other, 'rev-parse', 'HEAD'), head);
  writeJson(source, { ...candidate, repo: other });
  plan.selections = [planReference(source)];
  writeJson(file, plan);
  assert.throws(() => loadApprovedPlan(file), /Unexpected or duplicate batch selection/);
  writeJson(source, candidate);
  plan.selections = [planReference(source)];
  plan.groups.pop();
  writeJson(file, plan);
  assert.match(run('--report').stderr, /Missing selected scenario: .*OR-02/);
});

test('dispatch validates dependency inputs before reading conflicting plan paths', t => {
  const reads=t.mock.method(fs,'readFileSync',()=>assert.fail());
  for (const name of ['plan','revision','template','templates','output','output-dir']) {
    const res=runParallelCommand(t,parallelPlan,['--'+name,'a','--'+name+'=b']);
    assert.equal(res.status,2);
    assert.match(res.stderr,/不可重複/);
  }
  assert.equal(reads.mock.callCount(),0);
});
