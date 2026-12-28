import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { copyEmptyGitDir } from './empty-git-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import childProcess, { execFileSync, spawnSync } from 'node:child_process';
import crypto, { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { runCli } from '../scripts/bdd.mjs';
import { findImpact, findUnmatched, moduleIndex, nextId, parseFeature, readDeclaredScenarioIds, sourcePath } from '../scripts/lib/module-index.mjs';
import { modulesCommand } from '../scripts/lib/module-query.mjs';
import { lint } from '../scripts/lib/module-lint.mjs';
import { buildQualityPlan, qualityPlan } from '../scripts/lib/quality-plan.mjs';
import { readGitBlobs } from '../scripts/lib/git-blobs.mjs';
import { addGitPaths, repoRoot } from '../scripts/lib/git-changes.mjs';
import { verificationCommand } from '../scripts/lib/verification.mjs';

// Use the real dispatcher for argument parsing, diagnostics and status. The
// subprocess cases below cover the executable entry point and inherited cwd.
async function invokeCli(t, args, trace) {
  const previousExit = process.exitCode;
  const previousTrace = process.env.GIT_TRACE2_EVENT;
  const log = t.mock.method(console, 'log', () => {});
  const error = t.mock.method(console, 'error', () => {});
  const lines = mock => mock.calls.map(call => call.arguments[0] + '\n').join('');
  try {
    if (trace) process.env.GIT_TRACE2_EVENT = trace;
    await runCli(args);
    return { status: process.exitCode, stdout: lines(log.mock), stderr: lines(error.mock) };
  } finally {
    process.exitCode = previousExit;
    if (trace) {
      if (previousTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
      else process.env.GIT_TRACE2_EVENT = previousTrace;
    }
    error.mock.restore();
    log.mock.restore();
  }
}

test('dot-prefixed Git path spelling keeps literal backslashes and falls back for Windows input', () => {
  const names = new Set(['src/item', 'src\\item', 'dir/a\\b']);
  assert.equal(sourcePath('././src\\item', names), 'src\\item');
  assert.equal(sourcePath('dir/./a\\b', names), 'dir/a\\b');
  assert.equal(sourcePath('.\\src\\item', names), 'src/item');
  assert.equal(sourcePath('./missing\\item', names), 'missing/item');
});

test('indexed subtree results stay inside the directory and preserve filename-dependent rules', () => {
  const padding = Array.from({ length: 256 }, (_, i) => ({ name: 'other' + i, paths: ['other/' + i + '/**'] }));
  const rules = [{ name: 'a', paths: ['src/**'] }, { name: 'b', paths: ['src/special/*.js'] }, ...padding];
  const files = ['src/base/a', 'src/base/b', 'src/special/a.js', 'src/special/b.ts', 'void/a', 'void/b'];
  assert.deepEqual(findImpact(rules, files), {
    modules: [{ name: 'a', files: files.slice(0, 4) }, { name: 'b', files: [files[2]] }],
    unmatched: files.slice(4),
  });
  assert.deepEqual(findUnmatched(rules, files), files.slice(4));
});

test('literal mappings remain file-specific across cached directory hits and brief counts', t => {
  const paths = Array.from({ length: 300 }, (_, i) => 'src/file-' + i + '.js');
  const modules = [
    { name: 'exact', paths: [...paths, 'src/FILE-1.js', 'SRC/K.js', 'root.ts'] },
    { name: 'other', paths: ['src\\file-1.js', 'src/final.js'] },
    { name: 'tree', paths: ['src/**'] },
  ];
  const files = ['root.ts', 'src/a.js', 'src/b.js', 'src/file-1.js', 'SRC/FILE-2.JS', 'src/final.js', 'src/K.js', 'src/z.js'];
  const originalTest = RegExp.prototype.test;
  let checks = 0;
  t.mock.method(RegExp.prototype, 'test', function (value) {
    if (this.ignoreCase) checks++;
    return originalTest.call(this, value);
  });
  const expected = [
    { name: 'exact', files: [files[0], files[3], files[4]] },
    { name: 'other', files: [files[3], files[5]] },
    { name: 'tree', files: files.slice(1) },
  ];
  assert.deepEqual(findImpact(modules, files, { fromGit: true }).modules, expected);
  assert.deepEqual(findImpact(modules, files, { fromGit: true, brief: true }).modules,
    expected.map(({ name, files }) => ({ name, fileCount: files.length })));
  assert.deepEqual(findUnmatched([modules[0]], files, { fromGit: true }), [files[1], files[2], ...files.slice(5)]);
  assert.equal(checks, 0);
  const mixed = [...modules, { name: 'other-globs', paths: ['**/file*.ts', 'src/*.js'] }];
  assert.deepEqual(findUnmatched(mixed, files, { fromGit: true }), []);
  assert.equal(checks, 0, 'coverage with a known subtree does not need filename regexes');
});

function initModuleRepo(repo) {
  copyEmptyGitDir(repo);
  fs.appendFileSync(path.join(repo, '.git/config'), [
    '[core]', '\tautocrlf = false', '[maintenance]', '\tauto = false',
    '[user]', '\tname = Fixture', '\temail = fixture@example.invalid',
    '[commit]', '\tgpgsign = false', '',
  ].join('\n'));
}

test('Git path readers preserve checkout whitespace and NUL-delimited names', t => {
  const target = path.resolve('work tree ') + (process.platform === 'win32' ? '' : '\r');
  const command = t.mock.method(childProcess, 'execFileSync', () => Buffer.from(target + '\n'));
  syncBuiltinESMExports();
  try {
    assert.equal(repoRoot('.'), target);
  } finally {
    command.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual([...addGitPaths(new Set(['known']), 'a\nb\0trailing \0a\nb\0last')], ['known', 'a\nb', 'trailing ', 'last']);
});

test('feedback requires mappings for French shared declarations and ignores markers in doc strings', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-shared-keywords-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  initModuleRepo(repo);
  const dir = path.join(repo, '.bdd/modules/orders');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'MODULE.md'), '---\nprefix: OR\npaths: src/**\n---');
  const features = [['context', '10', 'Contexte: données'], ['rule', '20', 'Règle: vente'], ['literal', '30', '"""\nContexte: données\nRègle: vente\n"""']];
  function write(result) {
    for (const [name, id, shared] of features) {
      const stem = 'Feature: vente\n@OR-' + id + ' @#42 @API\nScenario: first\nGiven ' + result + '\n';
      fs.writeFileSync(path.join(dir, name + '.feature'), stem + shared + '\n@OR-' + (Number(id) + 1) + ' @#42 @API\nScenario: next\nThen ok');
    }
  }
  write('old');
  execFileSync('git', ['-C', repo, 'add', '.']);
  execFileSync('git', ['-C', repo, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture']);
  write('updated');
  const plan = buildQualityPlan({ repo, issue: '42', base: 'HEAD', 'review-reason': 'verify shared setup', 'static-passed': true, 'impact-complete': true });
  assert.equal(plan.bddStatus, 'BLOCKED');
  assert.deepEqual(plan.selected.flatMap(f => f.scenarios.flatMap(s => s.ids)), ['OR-30']);
  assert.match(plan.blockers[0], /context\.feature/);
  assert.match(plan.blockers[0], /rule\.feature/);
  assert.doesNotMatch(plan.blockers[0], /literal\.feature/);
});

test('batched Git reads preserve empty, repeated and individually large blobs', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-git-blobs-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  initModuleRepo(repo);
  const empty = Buffer.alloc(0);
  const large = Buffer.alloc(9 * 1024 * 1024, 0xff);
  large[large.length - 1] = 10;
  const inputs = [empty, large, empty];
  const [emptyEntry, largeEntry] = [empty, large].map(bytes => ({
    oid: execFileSync('git', ['-C', repo, 'hash-object', '-w', '--stdin'], { input: bytes, encoding: 'utf8' }).trim(),
    size: bytes.length,
  }));
  const entries = [emptyEntry, largeEntry, emptyEntry];
  let index = 0;
  for (const blob of readGitBlobs(repo, entries)) {
    assert.equal(blob.oid, entries[index].oid);
    assert.ok(blob.bytes.equals(inputs[index++]));
  }
  assert.equal(index, inputs.length);
  // The shared payload crosses the 8 MiB logical limit when counted repeatedly.
  const shared = Buffer.alloc(1024 * 1024, 37);
  const repeated = { oid: execFileSync('git', ['-C', repo, 'hash-object', '-w', '--stdin'],
    { input: shared, encoding: 'utf8' }).trim(), size: shared.length };
  const trace = path.join(repo, 'repeat-trace.jsonl');
  const previousTrace = process.env.GIT_TRACE2_EVENT;
  try {
    process.env.GIT_TRACE2_EVENT = trace;
    let count = 0;
    for (const { bytes } of readGitBlobs(repo, Array(12).fill(repeated))) {
      assert.ok(bytes.equals(shared));
      bytes[0] = 0;
      count++;
    }
    assert.equal(count, 12);
    const oversized = readGitBlobs(repo, [largeEntry, largeEntry, largeEntry]);
    oversized.next().value.bytes.fill(0);
    assert.ok(oversized.next().value.bytes.equals(large));
    assert.ok(oversized.next().value.bytes.equals(large));
  } finally {
    if (previousTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = previousTrace;
  }
  const commands = fs.readFileSync(trace, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.equal(commands.filter(e => e.event === 'start' && e.argv.includes('cat-file')).length, 2);

  const small = Buffer.from('shared feature');
  const oid = execFileSync('git', ['-C', repo, 'hash-object', '-w', '--stdin'], { input: small, encoding: 'utf8' }).trim();
  const entry = { oid, size: small.length };
  const copies = readGitBlobs(repo, [entry, emptyEntry, entry]);
  copies.next().value.bytes.fill(0);
  assert.equal(copies.next().value.bytes.length, 0);
  assert.deepEqual(copies.next().value.bytes, small);
  const sharedBytes = [...readGitBlobs(repo, [entry, entry], { shareDuplicateBytes: true })];
  assert.strictEqual(sharedBytes[0].bytes, sharedBytes[1].bytes);
  assert.deepEqual(sharedBytes[0].bytes, small);
  assert.throws(() => [...readGitBlobs(repo, [entry, { oid, size: 1 }])], /Inconsistent Git blob size/);
});

test('feedback selection reads old Feature blobs in one process and preserves mapping decisions', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-feedback-blobs-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'repo');
  const dir = '.bdd/modules/orders';
  fs.mkdirSync(path.join(repo, dir), { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  initModuleRepo(repo);
  const write = (name, text) => fs.writeFileSync(path.join(repo, dir, name), text);
  const scenario = (id, result) => '@OR-' + id + ' @#42 @API\nScenario: 訂單 ' + id + '\nThen ' + result;
  const content = (id, result) => 'Feature: 訂單\n# zero\0byte\n' + scenario(id, result);
  write('MODULE.md', '---\nprefix: OR\npaths:\n  - src/**\n---\n');
  write('a.feature', content('01', '已付款💰'));
  write('b.feature', content('02', '付款').replaceAll('\n', '\r\n') + '\r# shipping\r\n' + scenario('03', '出貨'));
  write('c.feature', content('04', '取消'));
  write('舊模式.feature', content('06', '查詢'));
  write('stable.feature', content('07', '既有回歸'));
  write('deleted.feature', content('08', '舊流程'));
  write('mode.feature', content('09', 'unchanged'));
  write('shared.feature', content('10', 'unchanged') + '\nBackground: shared setup\n');
  const outside = path.join(repo, '.bdd/modules/billing');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'MODULE.md'), '---\nprefix: BI\npaths:\n  - billing/**\n---\n');
  fs.writeFileSync(path.join(outside, 'billing.feature'), '@BI-01 @#99 @API\nScenario: bill the customer\n');
  git('add', '.');
  git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'baseline');
  const cli = fileURLToPath(new URL('../scripts/bdd.mjs', import.meta.url));
  const trace = path.join(tmp, 'trace.ndjson');
  write('stable.feature', content('07', '既有回歸').replace('Scenario:', 'Scénario:'));
  const partial = spawnSync(process.execPath, [cli, 'quality-plan', '--base', 'HEAD', '--issue', '42',
    '--review-reason', 'partial index', '--impact-complete', '--static-passed'], {
    cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_TRACE2_EVENT: trace },
  });
  assert.equal(partial.status, 0, partial.stderr);
  const partialPlan = JSON.parse(partial.stdout);
  assert.deepEqual(partialPlan.paths, [dir + '/stable.feature']);
  assert.ok(partialPlan.blockers[0].includes('stable.feature'));
  const starts = fs.readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse).filter(e => e.event === 'start');
  assert.ok(!starts.some(e => e.argv.includes('cat-file')));
  assert.deepEqual(starts.filter(e => e.argv.includes('ls-tree')).map(e => e.argv.includes('-lz')), [false]);
  write('stable.feature', content('07', '既有回歸'));
  // Record the historical symlink only for the phase that replaces it with a regular Feature.
  const oldPath = dir + '/舊模式.feature';
  const oid = git('rev-parse', ':' + oldPath);
  git('update-index', '--cacheinfo', '120000', oid, oldPath);
  git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'record old Feature mode');
  git('rm', '--cached', '--quiet', '--', oldPath);
  fs.unlinkSync(path.join(repo, dir, 'deleted.feature'));
  write('a.feature', content('01', '已退款💸'));
  write('b.feature', content('02', '付款'));
  write('c.feature', content('04', '取消').replace('Feature: 訂單', 'Feature: 客戶訂單'));
  write('new.feature', content('05', '新增'));

  const result = spawnSync(process.execPath, [cli, 'quality-plan', '--base', 'HEAD', '--issue', '42',
    '--review-reason', 'reviewed changed specifications', '--impact-complete', '--static-passed'], {
    cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_TRACE2_EVENT: trace },
  });
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);
  assert.equal(plan.bddStatus, 'BLOCKED');
  assert.deepEqual(plan.selected.flatMap(f => f.scenarios.flatMap(s => s.ids)).sort(), ['OR-01', 'OR-05']);
  for (const file of ['b.feature', 'c.feature', '舊模式.feature', 'deleted.feature']) assert.ok(plan.blockers[0].includes(dir + '/' + file));
  const blobCalls = fs.readFileSync(trace, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line))
    .filter(event => event.event === 'start' && event.argv.includes('cat-file'));
  assert.equal(blobCalls.length, 1);
  assert.ok(blobCalls[0].argv.includes('--batch'));

  const reads = [];
  const readFile = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (typeof file === 'string' && file.endsWith('.feature')) reads.push(path.basename(file));
    return readFile(file, ...args);
  });
  const options = { repo, base: 'HEAD', issue: '42', 'review-reason': 'reviewed changed specifications',
    'impact-complete': true, 'static-passed': true };
  const hash = Object.getPrototypeOf(createHash('sha256'));
  const update = hash.update;
  let billingHashes = 0;
  t.mock.method(hash, 'update', function (data, ...rest) {
    if (Buffer.isBuffer(data) && data.includes('bill the customer')) billingHashes++;
    return update.call(this, data, ...rest);
  });
  assert.deepEqual(buildQualityPlan(options), plan);
  assert.deepEqual(reads.sort(), ['a.feature', 'b.feature', 'billing.feature', 'c.feature', 'mode.feature', 'new.feature',
    'shared.feature', 'stable.feature', '舊模式.feature'].sort());
  assert.equal(billingHashes, 0);
  assert.ok(buildQualityPlan({ ...options, full: true }).selected.some(f => f.module === 'billing' && f.sha256));
  assert.equal(billingHashes, 1);
  const mapped = buildQualityPlan({ ...options, 'impact-scenario': [dir + '/deleted.feature=OR-07'] });
  assert.deepEqual(mapped.selected.flatMap(f => f.scenarios.flatMap(s => s.ids)).sort(), ['OR-01', 'OR-05', 'OR-07']);
  assert.ok(!mapped.blockers[0].includes(dir + '/deleted.feature'));
  git('update-index', '--chmod=+x', '--', dir + '/mode.feature', dir + '/shared.feature');
  const modeOnly = buildQualityPlan(options);
  assert.ok(modeOnly.paths.includes(dir + '/mode.feature'));
  assert.ok(!modeOnly.blockers[0].includes(dir + '/mode.feature'));
  assert.ok(modeOnly.blockers[0].includes(dir + '/shared.feature'));

  // A damaged historical step and a real replacement character must not compare equal.
  const damaged = Buffer.concat([Buffer.from(content('11', '')), Buffer.from([0xff])]);
  write('old-encoding.feature', damaged);
  git('add', '--', dir + '/old-encoding.feature');
  git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'malformed historical step', '--only', '--', dir + '/old-encoding.feature');
  write('old-encoding.feature', damaged.toString('utf8'));
  assert.throws(() => buildQualityPlan(options), /Invalid UTF-8.*old-encoding\.feature/);
});

test('record reuses stable working Feature IDs across roles and re-reads a replaced file', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-record-feature-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'repo');
  const output = path.join(tmp, 'output');
  fs.mkdirSync(repo);
  fs.mkdirSync(output);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
  initModuleRepo(repo);
  git('config', 'core.longpaths', 'true');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '--allow-empty', '-qm', 'baseline');
  const feature = path.join(repo, 'orders.feature');
  const content = id => 'Feature: Orders\n@' + id + '\nScenario: Order status\n';
  fs.writeFileSync(feature, content('OR-01'));
  fs.writeFileSync(path.join(repo, 'other.feature'), content('OT-01'));
  const replacement = path.join(tmp, 'replacement');
  fs.writeFileSync(replacement, content('OR-02'));
  const fds = new Map();
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    const fd = open(file, ...args);
    fds.set(fd, file);
    return fd;
  });
  let reads = 0;
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    const name = typeof file === 'number' ? fds.get(file) : file;
    const bytes = read(file, ...args);
    if (typeof name === 'string' && path.basename(name) === 'orders.feature') reads++;
    if (typeof name === 'string' && path.basename(name) === 'other.feature') fs.renameSync(replacement, feature);
    return bytes;
  });
  let round;
  t.mock.method(console, 'log', text => { round = JSON.parse(text); });
  const cwd = process.cwd();
  try {
    process.chdir(repo);
    assert.equal(await verificationCommand(['--record', '--dir', output, '--base', 'HEAD',
      '--changed-scenarios', 'orders.feature::or-01,or-01;orders.feature;other.feature;orders.feature::OR-02',
      '--regression-scenarios', 'orders.feature::OR-02;orders.feature']), 0);
  } finally {
    process.chdir(cwd);
  }
  assert.equal(reads, 2);
  assert.deepEqual(round.scenarios.map(({ path, ids, role, blob }) => [path, ids, role, blob]), [
    ['orders.feature', ['or-01', 'or-01'], 'changed', null], ['orders.feature', ['OR-01'], 'changed', null],
    ['other.feature', ['OT-01'], 'changed', null], ['orders.feature', ['OR-02'], 'changed', null],
    ['orders.feature', ['OR-02'], 'regression', null],
    ['orders.feature', ['OR-02'], 'regression', null],
  ]);
});

test('successive feedback commits select their own cases and reviewed dependencies', async t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-feedback-plan-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  const cli = fileURLToPath(new URL('../scripts/bdd.mjs', import.meta.url));
  const run = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args], { cwd: repo, encoding: 'utf8' }));
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), text);
  };
  const commit = message => {
    git('-c', 'commit.gpgsign=false', 'commit', '-qam', message);
    return git('rev-parse', 'HEAD');
  };
  const planArgs = (base, ...args) => ['--base', base, '--review-reason', 'Reviewed the feedback and its callers',
    '--impact-complete', '--static-passed', '--issue', '42', ...args];
  const printed = t.mock.method(console, 'log', () => {});
  function plan(...args) {
    printed.mock.resetCalls();
    assert.equal(qualityPlan(['--repo', repo, ...planArgs(...args)]), 0);
    assert.equal(printed.mock.callCount(), 1);
    return JSON.parse(printed.mock.calls[0].arguments[0]);
  }
  const ids = p => p.selected.flatMap(f => f.scenarios.flatMap(s => s.ids)).sort();
  const payments = '.bdd/modules/api/payments/events.feature';
  const invoices = '.bdd/modules/api/invoices/events.feature';
  const cases = [
    '@PY-01 @#42 @API\nScenario: Refund leaves a receipt\nThen the refund receipt exists',
    '@PY-02 @#42 @API\nScenario: Receipt amount uses the new rate\nThen I see the converted amount',
    '@PY-03 @#3 @core @API\nScenario: A payment can be listed',
    '@PY-04 @#4 @API\nScenario: Receipt totals still balance',
    '@PY-05 @#5 @P0 @API\nScenario: A payment can be cancelled',
  ];
  initModuleRepo(repo);
  write('.gitignore', '/.bdd/42-feedback/\n');
  for (const [name, prefix, glob] of [['payments', 'PY', 'src/payments/**'], ['invoices', 'IN', 'src/invoices/**']]) {
    write('.bdd/modules/api/' + name + '/MODULE.md', ['---', 'prefix: ' + prefix, 'paths:', '  - ' + glob, '---'].join('\n'));
  }
  write(payments, 'Feature: Payments\n' + cases.join('\n\n') + '\n');
  write(invoices, 'Feature: Invoices\n@IN-01 @#6 @API\nScenario: Downstream invoice uses the receipt total\n' +
    '@IN-02 @#42 @API\nScenario: Prior invoice feedback can be viewed\n@IN-03 @#7 @core @API\nScenario: An invoice can be sent\n');
  const refund = 'src/payments/refund.js', receipt = 'src/payments/receipt.js', rounding = 'src/payments/rounding.js';
  for (const file of [refund, receipt, rounding]) write(file, '// original\n');
  git('add', '.');
  const initial = commit('baseline');

  write(refund, '// first feedback: refund receipt\n');
  const beforeSecondBatch = commit('correct the refund receipt');
  const first = plan(initial, '--impact-scenario', refund + '=PY-01');
  assert.equal(first.bddStatus, 'PENDING');
  assert.deepEqual(ids(first), ['PY-01']);
  const priorOutput = '.bdd/42-feedback/first';
  fs.mkdirSync(path.join(repo, priorOutput), { recursive: true });
  run('verification', '--record', '--dir', priorOutput, '--base', initial, '--passed', '1',
    '--changed-scenarios', payments + '::PY-01');
  const priorFile = path.join(repo, priorOutput, 'verification.json');
  const priorEvidence = fs.readFileSync(priorFile, 'utf8');
  assert.equal(JSON.parse(priorEvidence).rounds[0].head, beforeSecondBatch);
  assert.deepEqual(JSON.parse(priorEvidence).rounds[0].scenarios[0].ids, ['PY-01']);

  write(receipt, '// second feedback: receipt conversion\n');
  const secondHead = commit('fix receipt conversion');
  const mapping = ['PY-02', 'PY-04', 'IN-01'].flatMap(id => ['--impact-scenario', receipt + '=' + id]);
  const second = plan(beforeSecondBatch, ...mapping);
  assert.equal(second.issueScope, 'batch');
  assert.equal(second.level, 'TARGETED');
  assert.equal(second.bddStatus, 'PENDING');
  assert.deepEqual(second.paths, [receipt]);
  assert.deepEqual([second.base, second.head], [beforeSecondBatch, secondHead]);
  assert.deepEqual(ids(second), ['IN-01', 'PY-02', 'PY-04']);
  assert.equal(fs.readFileSync(priorFile, 'utf8'), priorEvidence);
  const stale = await invokeCli(t, ['quality-plan', '--repo', repo, '--base', beforeSecondBatch,
    '--issue', '42', '--review-reason', 'reviewed feedback', '--impact-scenario', refund + '=PY-01']);
  assert.notEqual(stale.status, 0);
  assert.match(stale.stderr, /src\/payments\/refund\.js=PY-01/);
  const missing = plan(beforeSecondBatch);
  assert.equal(missing.bddStatus, 'BLOCKED');
  assert.ok(missing.blockers.length);
  assert.deepEqual(ids(missing), []);
  const issue = plan(beforeSecondBatch, '--issue-scope', 'issue', '--review-risk', 'MEDIUM');
  assert.deepEqual(ids(issue), ['IN-02', 'PY-01', 'PY-02', 'PY-03']);
  const issueWithoutDiff = plan(secondHead, '--issue-scope', 'issue');
  assert.equal(issueWithoutDiff.level, 'TARGETED');
  assert.equal(issueWithoutDiff.bddStatus, 'PENDING');
  assert.deepEqual(ids(issueWithoutDiff), ['IN-02', 'PY-01', 'PY-02']);
  assert.deepEqual(ids(plan(beforeSecondBatch, '--full')), ['IN-01', 'IN-02', 'IN-03', 'PY-01', 'PY-02', 'PY-03', 'PY-04', 'PY-05']);
  write(rounding, '// another changed source with unresolved impact\n');
  const partial = plan(beforeSecondBatch, ...mapping);
  assert.equal(partial.bddStatus, 'BLOCKED');
  assert.ok(partial.blockers.length);
  assert.ok(ids(partial).every(id => ['IN-01', 'PY-02', 'PY-04'].includes(id)));
  git('restore', '--', rounding);

  // A specification-only correction in the same feature must leave the prior feedback case out.
  write(payments, 'Feature: Payments\n' + cases.join('\n\n').replace('the converted amount', 'the rounded converted amount') + '\n');
  const featureOnly = plan(secondHead);
  assert.equal(featureOnly.bddStatus, 'PENDING');
  assert.deepEqual(ids(featureOnly), ['PY-02']);

  const selectionPath = path.join(repo, priorOutput, 'second-selection.json');
  const selectionArgs = ['--run-id', '42-R2', '--output', selectionPath];
  const reference = plan(secondHead, ...selectionArgs);
  const selectionBytes = fs.readFileSync(reference.path);
  const saved = JSON.parse(selectionBytes);
  assert.equal(reference.sha256, createHash('sha256').update(selectionBytes).digest('hex'));
  assert.equal(saved.runId, '42-R2');
  assert.equal(saved.repo, fs.realpathSync.native(repo));
  assert.deepEqual(ids(saved), ['PY-02']);
  assert.deepEqual(saved.revision, run('parallel-plan', '--revision', repo));
  assert.ok(saved.revision.dirtySha256);
  const invalidOutput = (file, base) => qualityPlan(['--repo', repo, '--base', base,
    '--issue', '42', '--review-reason', 'batch two', '--static-passed', '--impact-complete',
    '--run-id', '42-R2', '--output', file]);
  assert.throws(() => invalidOutput(selectionPath, secondHead), { code: 'EEXIST' });
  assert.deepEqual(fs.readFileSync(selectionPath), selectionBytes);
  const visibleFile = path.join(repo, 'selected.json');
  assert.throws(() => invalidOutput(visibleFile, secondHead), /被 Git 忽略/);
  assert.equal(fs.existsSync(visibleFile), false);
  const blockedFile = path.join(repo, priorOutput, 'blocked.json');
  assert.throws(() => invalidOutput(blockedFile, initial), /BLOCKED/);
  assert.equal(fs.existsSync(blockedFile), false);

  // A saved feedback snapshot can be ahead of a checkout restored to an earlier revision.
  const savedReview = commit('save corrected scenario before returning to the integration checkout');
  git('switch', '-q', '--detach', secondHead);
  const rollback = plan(savedReview);
  assert.deepEqual([rollback.base, rollback.head], [savedReview, secondHead]);
  assert.deepEqual(rollback.paths, [payments]);
  assert.equal(rollback.bddStatus, 'PENDING');
  assert.deepEqual(ids(rollback), ['PY-02']);
});

test('batch quality-plan shares one status for staged and untracked paths and intersects the older base', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-batch-paths-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args]);
  const write = (name, text) => fs.writeFileSync(path.join(repo, name), text);
  const commit = message => git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-qm', message);
  initModuleRepo(repo);
  write('reverted', 'prior\n');
  write('staged-only', 'initial\n');
  git('add', '.');
  commit('prior feedback');
  write('reverted', 'current\n');
  git('add', '.');
  commit('current feedback');
  const trace = path.join(tmp, 'trace.jsonl');
  const previousTrace = process.env.GIT_TRACE2_EVENT;
  const plan = (base, paths, commands) => {
    fs.writeFileSync(trace, '');
    try {
      process.env.GIT_TRACE2_EVENT = trace;
      assert.deepEqual(buildQualityPlan({ repo, base, issue: '42', 'review-reason': 'feedback' }).paths, paths);
    } finally {
      if (previousTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
      else process.env.GIT_TRACE2_EVENT = previousTrace;
    }
    const starts = fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      .filter(event => event.event === 'start').map(event => event.argv);
    const pathQueries = starts.flatMap(args => args.filter(arg => ['rev-parse', 'status', 'diff', 'ls-files'].includes(arg)));
    assert.deepEqual(pathQueries, commands);
  };
  write('untracked', 'new\n');
  plan('HEAD^', ['reverted', 'untracked'], ['rev-parse', 'diff', 'status']);
  write('staged-only', 'staged and visible\n');
  git('add', '--', 'staged-only');
  plan('HEAD^', ['reverted', 'staged-only', 'untracked'], ['rev-parse', 'diff', 'status']);
  write('reverted', 'prior\n');
  write('staged-only', 'staged\n');
  git('add', '--', 'reverted', 'staged-only');
  write('staged-only', 'initial\n');
  const all = ['reverted', 'staged-only', 'untracked'];
  plan('HEAD', all, ['rev-parse', 'status']);
  plan('HEAD^', ['staged-only', 'untracked'], ['rev-parse', 'diff', 'status', 'diff']);

  write('intent', 'temporary\n');
  git('add', '-N', 'intent');
  fs.unlinkSync(path.join(repo, 'intent'));
  plan('HEAD', all, ['rev-parse', 'status', 'diff', 'diff', 'ls-files']);
  plan('HEAD^', ['staged-only', 'untracked'], ['rev-parse', 'diff', 'status', 'diff', 'diff', 'ls-files']);
});

test('batch output reuses a clean revision for path selection and rechecks it before publishing', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-batch-output-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  const commit = () => git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'feedback');
  initModuleRepo(repo);
  commit();
  const source = path.join(repo, 'build.js');
  fs.writeFileSync(source, 'build();\n');
  git('add', '--', 'build.js');
  commit();
  const [head, parent] = git('rev-parse', 'HEAD', 'HEAD^').split(/\r?\n/);
  const checks = path.join(tmp, 'checks.json');
  fs.writeFileSync(checks, JSON.stringify([{ id: 'build', path: 'build.js', action: 'Build', expected: 'Pass', evidence: 'build.log' }]));
  const args = (output, base) => ['--repo', repo, '--base', base, '--issue', '42', '--run-id', '42-R2',
    '--review-reason', 'build feedback', '--engineering-checks', checks, '--impact-complete', '--static-passed', '--output', output];
  const run = async (name, base) => {
    const output = path.join(tmp, name + '.json');
    const trace = path.join(tmp, name + '.ndjson');
    const result = await invokeCli(t, ['quality-plan', ...args(output, base)], trace);
    const starts = fs.readFileSync(trace, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line)).filter(e => e.event === 'start');
    const diffRanges = starts.filter(e => e.argv.includes('diff')).map(e => e.argv.slice(e.argv.indexOf('-z') + 1));
    return { result, output, statuses: starts.filter(e => e.argv.includes('status')).length, diffRanges,
      baseLookups: starts.filter(e => e.argv.includes('HEAD^{commit}') || e.argv.includes('HEAD^^{commit}')).map(e => e.argv) };
  };
  const clean = await run('clean', 'HEAD^');
  assert.equal(clean.result.status, 0, clean.result.stderr);
  const saved = JSON.parse(fs.readFileSync(clean.output));
  assert.deepEqual(saved.paths, ['build.js']);
  assert.deepEqual(saved.revision, { head, dirtySha256: null });
  assert.equal(clean.statuses, 2);
  assert.deepEqual(clean.diffRanges, [[parent, head, '--']]);
  assert.equal(clean.baseLookups.length, 1);
  assert.ok(clean.baseLookups[0].includes('--show-toplevel') && clean.baseLookups[0].includes('HEAD^^{commit}'));
  const invalidTrace = path.join(tmp, 'invalid.ndjson');
  const invalid = await invokeCli(t, ['quality-plan', ...args(clean.output, 'HEAD^'), '--review-risk', 'invalid'], invalidTrace);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /--review-risk/);
  assert.equal(fs.existsSync(invalidTrace), false);

  const empty = await run('same-head', 'HEAD');
  assert.match(empty.result.stderr, /must reference a changed non-Feature path/);
  assert.equal(fs.existsSync(empty.output), false);
  assert.equal(empty.statuses, 1);

  const visible = path.join(repo, 'plan.json'), exclude = path.join(repo, '.git/info/exclude');
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  fs.writeFileSync(exclude, '/plan.json\n');
  const originalRead = fs.readFileSync;
  const unignore = t.mock.method(fs, 'readFileSync', function(file, ...options) {
    if (file === checks) fs.writeFileSync(exclude, '');
    return originalRead.call(this, file, ...options);
  });
  try { assert.throws(() => qualityPlan(args(visible, 'HEAD^')), /Git 忽略/); }
  finally { unignore.mock.restore(); }
  assert.equal(fs.existsSync(visible), false);

  const late = path.join(tmp, 'late.json');
  const read = fs.readFileSync;
  const hook = t.mock.method(fs, 'readFileSync', (file, ...rest) => {
    if (file === checks) {
      hook.mock.restore();
      fs.appendFileSync(source, 'test();\n');
    }
    return read(file, ...rest);
  });
  assert.throws(() => qualityPlan(args(late, 'HEAD^')), /建立選測檔期間候選版本已變更/);
  assert.equal(fs.existsSync(late), false);

  const dirty = await run('dirty', 'HEAD');
  assert.equal(dirty.result.status, 0, dirty.result.stderr);
  const working = JSON.parse(fs.readFileSync(dirty.output));
  assert.deepEqual(working.paths, ['build.js']);
  assert.match(working.revision.dirtySha256, /^[a-f0-9]{64}$/);
  assert.equal(dirty.statuses, 5);
});

test('reviewed batch paths separate two uncommitted feedback fixes at the same HEAD', async t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-working-feedback-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../scripts/bdd.mjs', import.meta.url));
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trimEnd();
  const write = (name, text) => {
    fs.mkdirSync(path.join(repo, path.dirname(name)), { recursive: true });
    fs.writeFileSync(path.join(repo, name), text);
  };
  const feature = '.bdd/modules/api/orders/read.feature';
  const prior = 'src/orders/refund.js', current = 'src/orders/receipt.js', untouched = 'src/orders/send.js';
  const original = 'Feature: Orders\n@OR-01 @#1 @API\nScenario: Refund\nThen the refund is returned\n' +
    '@OR-02 @#1 @API\nScenario: Receipt\nThen the receipt is displayed\n@OR-03 @#3 @core @P0 @API\nScenario: Export\n';
  write(feature, original);
  write('.bdd/modules/api/orders/MODULE.md', '---\nprefix: OR\npaths:\n  - src/orders/**\n---\n');
  write('.gitignore', '/.bdd/1-feedback/\n');
  for (const name of [prior, current, untouched]) write(name, '// baseline\n');
  initModuleRepo(repo);
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'baseline');
  const head = git('rev-parse', 'HEAD');
  const firstText = original.replace('refund is returned', 'refund is settled');
  write(feature, firstText);
  write(prior, '// earlier feedback\n');
  const firstPatch = git('diff', 'HEAD');
  const saved = '.bdd/1-feedback/prior.patch';
  write(saved, firstPatch);
  write(feature, firstText.replace('receipt is displayed', 'receipt displays the converted amount'));
  write(current, '// current feedback\n');
  const args = ['--base', head, '--review-reason', 'Compared this request to the saved prior patch',
    '--issue', '1', '--static-passed', '--impact-complete'];
  const reviewed = ['--batch-path', current, '--batch-path', feature];
  const run = (...extra) => spawnSync(process.execPath, [cli, 'quality-plan', ...args, ...extra], { cwd: repo, encoding: 'utf8' });
  const sourceMapping = ['--impact-scenario', current + '=OR-02'];
  const cliPlan = run(...reviewed, ...sourceMapping, '--impact-scenario', feature + '=OR-02');
  assert.equal(cliPlan.status, 0, cliPlan.stderr);
  const mapped = JSON.parse(cliPlan.stdout);
  assert.equal(mapped.head, head);
  assert.equal(mapped.bddStatus, 'PENDING');
  assert.deepEqual([...mapped.paths].sort(), [feature, current].sort());
  assert.deepEqual([...mapped.batchPaths].sort(), [feature, current].sort());
  assert.deepEqual([...mapped.allChangedPaths].sort(), [feature, prior, current].sort());
  assert.deepEqual(mapped.selected.flatMap(f => f.scenarios.flatMap(s => s.ids)), ['OR-02']);
  const options = { repo, base: head, issue: '1', 'review-reason': 'Compared this request to the saved prior patch',
    'static-passed': true, 'impact-complete': true, 'batch-path': [current, feature] };
  const unresolved = buildQualityPlan({ ...options, 'impact-scenario': [current + '=OR-02'] });
  assert.equal(unresolved.bddStatus, 'BLOCKED');
  assert.ok(unresolved.blockers.some(s => s.includes(feature)));
  assert.ok(unresolved.selected.flatMap(f => f.scenarios.flatMap(s => s.ids)).every(id => id === 'OR-02'));
  const full = buildQualityPlan({ ...options, full: true });
  assert.deepEqual(full.selected.flatMap(f => f.scenarios.flatMap(s => s.ids)), ['OR-01', 'OR-02', 'OR-03']);
  const wholeIssue = await invokeCli(t, ['quality-plan', '--repo', repo, ...args, ...reviewed, '--issue-scope', 'issue']);
  assert.notEqual(wholeIssue.status, 0);
  assert.match(wholeIssue.stderr, /--batch-path/);
  for (const name of [untouched, 'missing.js']) {
    assert.throws(() => qualityPlan(['--repo', repo, ...args, '--batch-path', name]),
      error => error.message.includes('--batch-path') && error.message.includes(name));
  }
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(fs.readFileSync(path.join(repo, saved), 'utf8'), firstPatch);
});

test('module lint checks localized scenarios and reports both locations of a duplicate ID', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-localized-lint-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const dir = '.bdd/modules/api/orders';
  fs.mkdirSync(path.join(repo, dir), { recursive: true });
  fs.writeFileSync(path.join(repo, dir, 'MODULE.md'), '---\nprefix: OR\npaths:\n  - orders.js\nremoved:\n  - or-01\n  - OR-01\n---');
  const feature = dir + '/orders.feature';
  fs.writeFileSync(path.join(repo, feature), [
    'Feature: Orders', '@OR-01 @API @#1', '情境：已成立的訂單',
    '@OR-01 @UI @#1', 'Scenario: Existing order',
    '@OR-02', 'Scénario: An order can be edited',
    '@API @#1', '场景大纲：查詢訂單',
    '@OR-01 @API @#1', 'Unrecognized heading: needs manual review',
  ].join('\n'));
  const index = moduleIndex(repo);
  const problems = lint(index);
  assert.deepEqual(problems.map(p => [p.rule, p.file, p.line]), [
    ['reused-id', feature, 3],
    ['duplicate-id', feature, 5],
    ['reused-id', feature, 5],
    ['missing-method-tag', feature, 7],
    ['scenario-id', feature, 9],
  ]);
  assert.ok(problems[1].message.includes(feature + ':3'));
  assert.ok(problems[1].message.includes(feature + ':5'));
  const [parsed] = index.modules[0].features();
  assert.equal(parsed.requiresFullFeature, true);
  assert.ok(parsed.unindexedScenarios.some(row => row.line === 11 && row.unattached));
});

test('module lint checks scenario types independently of verification methods', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-scenario-types-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const dir = path.join(repo, '.bdd/modules/orders');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'MODULE.md'), '---\nprefix: OR\npaths:\n  - orders.js\n---');
  fs.writeFileSync(path.join(dir, 'orders.feature'), [
    'Feature: 訂單退款',
    '@OR-01 @#42 @業務邏輯 @API', '場景：已出貨的訂單不可退款',
    '@OR-02 @#42 @業務邏輯 @UI', '場景：客服可見退款上限',
    '@OR-03 @#42 @UI流程 @UI @DB', '場景：取消退款回到訂單頁',
    '@OR-04 @#42 @API', '場景：既有未分類情境',
    '@OR-05 @#42 @業務邏輯 @UI流程 @UI', '場景：同時標示兩種類型',
    '@OR-06 @#42 @UI流程 @API', '情境：未以 UI 驗證流程',
    '@OR-07 @#42 @UI流程', '場景：流程缺少驗證手段',
    '@業務邏輯 @UI流程', '場景：編號與類型都需要修正',
    '@OR-09 @#42 @樣式驗證 @API', '場景：樣式驗證誤用 API',
    '@OR-10 @P2 @樣式驗證 @UI流程 @UI', '場景：核對字級',
    '@OR-08 @#42 @業務邏輯 @UI流程', // Unattached tags have no scenario to classify.
  ].join('\n'));
  const index = moduleIndex(repo);
  const problems = lint(index, { retainFeatures: false });
  assert.deepEqual(problems.map(p => [p.rule, p.line]), [
    ['conflicting-scenario-types', 11], ['missing-ui-method', 13], ['missing-ui-method', 15],
    ['scenario-id', 17], ['conflicting-scenario-types', 17], ['missing-ui-method', 17],
    ['missing-style-ui-flow', 19],
  ]);
  assert.deepEqual(lint(index), problems);
});

test('Feature steps bypass heading matching and pending tags keep their original scope', t => {
  const step = 'Given the order is open';
  const bytes = Buffer.from([
    '@OR-01 @API', '# a comment', '', '場景：訂單', step, '| order |',
    '@OR-02', 'When the order changes', 'Scénario: après modification',
    '"""text', '@OR-90', 'Scenario: literal', '"""',
    '@OR-03 @UI', 'Example: reviewed', '@OR-04',
  ].join('\r\n'));
  let stepHeadingMatches = 0;
  const exec = RegExp.prototype.exec;
  t.mock.method(RegExp.prototype, 'exec', function (value) {
    if (value === step && this.ignoreCase) stepHeadingMatches++;
    return exec.call(this, value);
  });
  const parsed = parseFeature(bytes, 'order.feature', true);
  assert.deepEqual(parsed.scenarios, [
    { line: 4, title: '訂單', tags: ['@OR-01', '@API'], ids: ['OR-01'], methods: ['API'] },
    { line: 15, title: 'reviewed', tags: ['@OR-03', '@UI'], ids: ['OR-03'], methods: ['UI'] },
  ]);
  assert.deepEqual(parsed.unindexedScenarios, [
    { line: 8, ids: ['OR-02'], unattached: true },
    { line: 9, title: 'après modification', tags: [], ids: [], methods: [] },
    { line: 16, ids: ['OR-04'], unattached: true },
  ]);
  assert.equal(parsed.requiresFullFeature, true);
  assert.equal(parsed.sha256, createHash('sha256').update(bytes).digest('hex').toUpperCase());
  assert.equal(stepHeadingMatches, 0);
});

test('long tag lines retain their order without tokenizing irrelevant tags for declared IDs', t => {
  const tags = Array(150000).fill('@context').join(' ');
  const text = '@OR-01 ' + tags + ' @API\nScenario: batch\nGiven a row';
  const [row] = parseFeature(text, 'many-tags.feature').scenarios;
  assert.equal(row.tags.length, 150002);
  assert.deepEqual(row.ids, ['OR-01']);
  assert.deepEqual(row.methods, ['API']);
  const split = t.mock.method(String.prototype, 'split');
  assert.deepEqual([...readDeclaredScenarioIds(text)], ['OR-01']);
  assert.ok(!split.mock.calls.some(call => String(call.this).length > 100000));
});

test('tag comments and doc strings do not attach unrelated tags or allocate commented IDs', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-tag-boundaries-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const dir = path.join(repo, '.bdd/modules/orders');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'MODULE.md'), '---\nprefix: OR\npaths: src/**\n---');
  const source = [
    '@OR-01 @API @#8\t# old @OR-99 @UI流程 @UI', 'Scenario: real',
    '@OR-05 @UI', '"""json', '@OR-60', '"""', 'Scenario: untagged',
  ].join('\r\n');
  fs.writeFileSync(path.join(dir, 'orders.feature'), source);
  const [module] = moduleIndex(repo).modules;
  assert.equal(nextId(module), 'OR-06');
  const [feature] = module.features();
  assert.deepEqual(feature.scenarios.map(row => row.tags), [['@OR-01', '@API'], []]);
  assert.deepEqual([...readDeclaredScenarioIds(source)], ['OR-01']);
  assert.deepEqual(feature.unindexedScenarios, [{ line: 4, ids: ['OR-05'], unattached: true }]);
  assert.equal(nextId(module), 'OR-06');
});

test('damaged UTF-8 cannot certify a Feature or allocate its next ID', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-feature-bytes-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const dir = path.join(repo, '.bdd/modules/order');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'MODULE.md'), '---\nprefix: OR\npaths: src/**\n---');
  const bytes = Buffer.concat([Buffer.from('@OR-01\nScenario: '), Buffer.from([0xff])]);
  fs.writeFileSync(path.join(dir, 'test.feature'), bytes);
  const [m] = moduleIndex(repo).modules;
  assert.throws(() => m.features(), /UTF-8.*test\.feature/);
  assert.throws(() => readDeclaredScenarioIds(bytes), /UTF-8/);
  assert.throws(() => nextId(m), /UTF-8.*test\.feature/);
  assert.deepEqual([...readDeclaredScenarioIds(Buffer.from('@OR-01\nScenario: \uFFFD'))], ['OR-01']);
});

test('impact folds repeated relative components before matching and excluding BDD output', () => {
  const modules = [{ name: 'orders', paths: ['src/orders.js'] }];
  const files = ['././src/./orders.js', 'src/orders.js', '././.bdd/run/output', 'src/../other/file'];
  assert.deepEqual(findImpact(modules, files), { modules: [{ name: 'orders', files: ['src/orders.js'] }], unmatched: ['src/../other/file'] });
  assert.deepEqual(findUnmatched(modules, files), ['src/../other/file']);
});

test('next-id resolves exact case and reports ambiguous module folders and duplicate manifests', t => {
  const repo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-module-case-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  initModuleRepo(repo);
  const root = path.join(repo, '.bdd/modules');
  const upper = path.join(root, 'Widget'), lower = path.join(root, 'widget');
  const manifest = '---\nprefix: WD\npaths: src/**\n---';
  fs.mkdirSync(upper, { recursive: true });
  fs.writeFileSync(path.join(upper, 'MODULE.md'), manifest);
  const folded = fs.existsSync(lower);
  if (!folded) { fs.mkdirSync(lower); fs.writeFileSync(path.join(lower, 'MODULE.md'), manifest); }
  const list = fs.readdirSync;
  let duplicateManifest = false;
  t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    const rows = list(dir, ...args);
    const extra = folded && path.relative(dir, root) === '' ? ['Widget', 'widget']
      : duplicateManifest && path.relative(dir, upper) === '' ? ['MODULE.md', 'module.md'] : null;
    if (extra) rows.push(Object.assign(Object.create(rows.find(row => row.name === extra[0])), { name: extra[1] }));
    return rows;
  });
  const log = t.mock.method(console, 'log', () => {});
  const run = name => modulesCommand(['--repo', repo, '--next-id', '--module', name]);
  assert.throws(() => run('WIDGET'), /大小寫不明確/);
  assert.equal(run('widget'), 0);
  assert.equal(JSON.parse(log.mock.calls.at(-1).arguments[0]).module, 'widget');
  duplicateManifest = true;
  assert.throws(() => run('Widget'), /多份 MODULE.md/);
});

test('mixed Feature line endings preserve scenario locations and fenced content at EOF', () => {
  const source = '\uFEFF@OR-01 @UI\rScenario: 開始\r\n```gherkin\n@OR-99\r\nScenario: literal\r```\n@OR-02 @API\r\nExample: 終點';
  const bytes = Buffer.from(source);
  const feature = parseFeature(bytes, 'order.feature', true);
  assert.deepEqual(feature, {
    feature: 'order.feature',
    sha256: createHash('sha256').update(bytes).digest('hex').toUpperCase(),
    scenarios: [
      { line: 2, title: '開始', tags: ['@OR-01', '@UI'], ids: ['OR-01'], methods: ['UI'] },
      { line: 8, title: '終點', tags: ['@OR-02', '@API'], ids: ['OR-02'], methods: ['API'] },
    ],
  });
  const incomplete = parseFeature(Buffer.from(source + '\r```\n@OR-03\nScenario: unfinished literal'), 'order.feature');
  assert.deepEqual(incomplete.scenarios, feature.scenarios);
  assert.equal(incomplete.unterminatedDocString, true);
  assert.equal(incomplete.requiresFullFeature, true);
});

test('compact module lint round-trips ordered diagnostics and preserves exit status', async t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-compact-lint-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  initModuleRepo(repo);
  const run = (...args) => invokeCli(t, ['modules', '--repo', repo, ...args]);
  let empty;
  t.mock.method(console, 'log', value => { empty = JSON.parse(value); });
  assert.equal(modulesCommand(['--repo', repo, '--lint', '--compact']), 0);
  assert.equal(empty.problemCount, 0);
  assert.deepEqual(empty.problemGroups, []);

  const root = path.join(repo, '.bdd', 'modules');
  for (const name of ['orders', 'returns']) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'MODULE.md'), '---\nprefix: OR\npaths:\n  - src/**\n---\n');
    fs.writeFileSync(path.join(dir, '查詢.feature'), '@OR-01 @UI流程 @業務邏輯\nScenario: 查詢\n');
  }
  fs.writeFileSync(path.join(root, 'orphan.feature'), 'Feature: Orphan\n');
  const grouped = await run('--lint', '--compact');
  assert.equal(grouped.status, 1, grouped.stderr);
  const index = moduleIndex(repo);
  const problems = lint(index);
  const { problemCount, problemGroups, ...metadata } = JSON.parse(grouped.stdout);
  assert.deepEqual(metadata, { repo: fs.realpathSync.native(repo), modules: index.modules.length });
  assert.equal(problemCount, problems.length);
  assert.deepEqual(problemGroups.map(group => group.items.length), [1, 1, 2, 2]);
  assert.deepEqual(problemGroups.flatMap(({ module, file, items }) =>
    items.map(item => ({ module, file, ...item }))), problems);
  const focus = (...args) => modulesCommand(['--repo', repo, '--lint', '--focus-module', 'orders', ...args]);
  const visible = problems.filter(row => row.module !== 'returns');
  assert.equal(focus(), 1);
  assert.equal(empty.focusModule, 'orders');
  assert.deepEqual(empty.problems, visible);
  assert.equal(empty.totalProblemCount, problems.length);
  assert.deepEqual(empty.outsideModules, [{ module: 'returns', problemCount: 2 }]);
  assert.equal(focus('--compact'), 1);
  assert.equal(empty.problemCount, visible.length);
  assert.deepEqual(empty.problemGroups.flatMap(({ module, file, items }) =>
    items.map(item => ({ module, file, ...item }))), visible);
  const readFeature = fs.readFileSync;
  const reads = [];
  const track = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (typeof file === 'string' && file.endsWith('.feature')) reads.push(file);
    return readFeature(file, ...args);
  });
  try {
    assert.equal(focus('--focus-module', 'returns', '--focus-module', 'orders'), 1);
    assert.deepEqual(empty.focusModules, ['orders', 'returns']);
    assert.deepEqual(empty.problems, problems);
    assert.deepEqual(empty.outsideModules, []);
    assert.equal(reads.length, 2);
    assert.equal(new Set(reads).size, 2);
  } finally { track.mock.restore(); }
  const guard = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (typeof file === 'string' && file.endsWith('.feature')) assert.fail('unknown focus read a Feature');
    return readFeature(file, ...args);
  });
  try {
    assert.throws(() => modulesCommand(['--repo', repo, '--lint', '--focus-module', 'typo']), /找不到模組/);
    assert.throws(() => focus('--focus-module', 'typo'), /找不到模組.*typo/);
  } finally { guard.mock.restore(); }
  assert.throws(() => modulesCommand(['--repo', repo, '--base', 'HEAD', '--focus-module', 'orders']), /--lint/);

  fs.unlinkSync(path.join(root, 'orphan.feature'));
  fs.writeFileSync(path.join(root, 'orders', 'MODULE.md'), '---\nprefix: OD\npaths:\n  - src/**\n---\n');
  fs.writeFileSync(path.join(root, 'orders', '查詢.feature'), '@OD-01 @#1 @API\nScenario: 查詢\n');
  assert.equal(focus(), 1);
  assert.deepEqual(empty.problems, []);
  assert.equal(empty.totalProblemCount, 2);
  assert.deepEqual(empty.outsideModules, [{ module: 'returns', problemCount: 2 }]);
  fs.writeFileSync(path.join(root, 'returns', '查詢.feature'),
    Array.from({ length: 512 }, (_, i) => 'Scenario: needs an ID ' + i).join('\n'));
  assert.equal(focus('--compact'), 1);
  const missingTags = 512 * 2; // 每個情境各缺一個編號與驗證手段。
  assert.equal(empty.totalProblemCount, missingTags);
  assert.deepEqual(empty.outsideModules, [{ module: 'returns', problemCount: missingTags }]);
  assert.equal(empty.problemCount, 0);
  assert.deepEqual(empty.problemGroups, []);
  const invalid = await run('--path', 'src/file.js', '--compact');
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /--lint/);
  assert.equal(invalid.stdout, '');
});

test('mapped plans retain English aliases and flag partially indexed feature files', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-index-alias-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', repo, ...args]);
  initModuleRepo(repo);
  const modulePath = '.bdd/modules/api/orders';
  const dir = path.join(repo, modulePath);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'MODULE.md'), '---\nprefix: OR\npaths:\n  - handler.js\n---');
  fs.writeFileSync(path.join(dir, 'chosen.feature'), [
    '@功能', 'Feature: selection', '@OR-01 @#1 @core @API', 'Scenario: chosen', 'Given the following document:',
    '"""text', 'Example: literal', '@OR-99 @#1 @UI', 'Scenario Template: literal', '"""',
    'And the same markdown:', '```', 'Example: literal', '```',
  ].join('\n'));
  const legacyFile = modulePath + '/legacy.feature';
  fs.writeFileSync(path.join(repo, legacyFile), [
    '@賬務', 'Feature: refunds', '@OR-02 @#2 @P1 @UI', 'Scenario: unrelated',
    '@OR-03 @#3 @P0 @API', 'Example: refunds preserve funds',
    '@OR-04 @#4 @P0 @DB', 'Scenario Template: refunds remain readable', 'Examples:', '| amount |', '| 20 |',
  ].join('\n'));
  git('add', '.');
  git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'baseline');
  fs.writeFileSync(path.join(repo, 'handler.js'), 'changed');
  const options = { repo, base: 'HEAD', 'review-risk': 'MEDIUM', 'review-reason': 'reviewed callers',
    'impact-complete': true, 'static-passed': true, 'impact-scenario': ['handler.js=OR-01'] };
  const complete = buildQualityPlan(options);
  assert.equal(complete.scenarioImpact[0].selection, 'mapped');
  assert.deepEqual(complete.selected.flatMap(f => f.scenarios.map(s => [s.ids[0], s.methods[0]])),
    [['OR-01', 'API'], ['OR-03', 'API'], ['OR-04', 'DB']]);

  fs.appendFileSync(path.join(repo, legacyFile), '\n@OR-05 @#5 @P0 @API\n# comment\nDémonstration: unresolved case');
  git('add', '--', legacyFile);
  git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'existing unsupported header');
  const partial = buildQualityPlan(options);
  assert.equal(partial.scenarioImpact[0].selection, 'module');
  assert.deepEqual(partial.scenarioImpact[0].incompleteFeatures, [legacyFile]);
  const legacy = partial.selected.find(f => f.feature === legacyFile);
  assert.equal(legacy.requiresFullFeature, true);
  assert.deepEqual(legacy.unindexedScenarios.map(row => [row.line, row.ids]), [[14, ['OR-05']]]);
  assert.deepEqual(legacy.scenarios.flatMap(s => s.ids), ['OR-02', 'OR-03', 'OR-04']);
  const byIssue = buildQualityPlan({ ...options, issue: '1', 'issue-scope': 'issue', 'impact-scenario': undefined });
  assert.equal(byIssue.selected.find(f => f.feature === legacyFile).requiresFullFeature, true);
  const index = moduleIndex(repo);
  assert.deepEqual(lint(index), []);
  assert.equal(nextId(index.modules[0]), 'OR-06');
  const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-full-selection-'));
  t.after(() => fs.rmSync(artifacts, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../scripts/bdd.mjs', import.meta.url));
  const exportArgs = ['--repo', dir, '--base', 'HEAD', '--issue', '1', '--full', '--review-reason', 'full regression',
    '--static-passed', '--run-id', '1-R2'];
  const exportFull = (name, env = process.env) => spawnSync(process.execPath,
    [cli, 'quality-plan', ...exportArgs, '--output', path.join(artifacts, name)], { encoding: 'utf8', env });
  const trace = path.join(artifacts, 'export.ndjson');
  const full = exportFull('complete.json', { ...process.env, GIT_TRACE2_EVENT: trace });
  assert.equal(full.status, 0, full.stderr);
  const bound = JSON.parse(fs.readFileSync(JSON.parse(full.stdout).path));
  assert.equal(bound.repo, fs.realpathSync.native(repo));
  assert.equal(bound.head, bound.revision.head);
  const starts = fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(e => e.event === 'start');
  assert.ok(!starts.some(e => e.argv.includes('HEAD^{commit}')), 'selection reuses the captured HEAD');
  assert.deepEqual(bound.selected.flatMap(f => f.scenarios.flatMap(s => s.ids)).sort(),
    ['OR-01', 'OR-02', 'OR-03', 'OR-04', 'OR-05']);
  // Advance HEAD with the same tree during selection so only the revision check can detect it.
  const chosen = path.join(fs.realpathSync.native(dir), 'chosen.feature');
  const read = fs.readFileSync;
  const hook = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === chosen) {
      hook.mock.restore();
      git('-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'advance candidate');
    }
    return read(file, ...args);
  });
  const drifted = path.join(artifacts, 'drifted.json');
  assert.throws(() => qualityPlan([...exportArgs, '--output', drifted]), /建立選測檔期間候選版本已變更/);
  assert.equal(fs.existsSync(drifted), false);
  const savedFeature = fs.readFileSync(path.join(repo, legacyFile));
  fs.appendFileSync(path.join(repo, legacyFile), '\n"""\norphaned doc string');
  assert.notEqual(exportFull('incomplete.json').status, 0);
  assert.equal(fs.existsSync(path.join(artifacts, 'incomplete.json')), false);
  fs.writeFileSync(path.join(repo, legacyFile), savedFeature);
  const standalone = moduleIndex(repo);
  assert.deepEqual(lint(standalone, { retainFeatures: false }), []);
  fs.appendFileSync(path.join(repo, legacyFile), '\n@OR-06 @#6\nScenario Template: alias without a method');
  assert.deepEqual(lint(standalone).map(problem => problem.rule), ['missing-method-tag']);
});

test('compact quality plans round-trip and previews keep the full plan and blocked diagnostics', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-plan-preview-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
  const dir = '.bdd/modules/api/orders';
  const feature = dir + '/orders.feature';
  fs.mkdirSync(path.join(repo, dir), { recursive: true });
  fs.mkdirSync(path.join(repo, 'plans'));
  fs.writeFileSync(path.join(repo, '.gitignore'), '/plans/\n');
  fs.writeFileSync(path.join(repo, dir, 'MODULE.md'), '---\nprefix: OR\npaths:\n  - orders.js\n---\n');
  fs.writeFileSync(path.join(repo, feature), [
    '@OR-01 @#42 @UI @API', 'Scenario: customer sees their order',
    '@OR-02 @#42', 'Démonstration: missing a verification method', '@OR-03',
  ].join('\n'));
  initModuleRepo(repo);
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'baseline');
  fs.writeFileSync(path.join(repo, 'unmapped.js'), 'new');
  const cli = fileURLToPath(new URL('../scripts/bdd.mjs', import.meta.url));
  const planArgs = ['--base', 'HEAD', '--full', '--static-passed', '--review-reason', 'full review'];
  const run = (...flags) => spawnSync(process.execPath, [cli, 'quality-plan', ...planArgs, ...flags], { cwd: repo, encoding: 'utf8' });
  const printed = [];
  t.mock.method(console, 'log', value => printed.push(JSON.parse(value)));
  const plan = (...flags) => {
    assert.equal(qualityPlan(['--repo', repo, ...planArgs, ...flags]), 0);
    assert.equal(printed.length, 1);
    return printed.pop();
  };
  const fullResult = run();
  assert.equal(fullResult.status, 0, fullResult.stderr);
  const full = JSON.parse(fullResult.stdout), compact = plan('--compact');
  const reduced = compact.selected[0];
  assert.equal(Object.hasOwn(reduced, 'reason'), false);
  const compactPreview = { ...structuredClone(reduced), reason: full.selected[0].reason };
  for (const row of [...reduced.scenarios, ...reduced.unindexedScenarios]) {
    if (!row.tags) continue; // The dangling tag still carries its original IDs.
    assert.equal(Object.hasOwn(row, 'ids') || Object.hasOwn(row, 'methods'), false);
    row.ids = row.tags.filter(tag => /^@[A-Z]{2,3}-\d{2,}$/.test(tag)).map(tag => tag.slice(1));
    row.methods = row.tags.filter(tag => ['@UI', '@API', '@DB'].includes(tag)).map(tag => tag.slice(1));
  }
  reduced.reason = compact.reason;
  assert.deepEqual(compact, full);
  const output = path.join(repo, 'plans', 'preview.json');
  const receipt = plan('--preview-output', output);
  const bytes = fs.readFileSync(output);
  assert.deepEqual(JSON.parse(bytes), full);
  assert.equal(receipt.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(receipt.previewPath, fs.realpathSync.native(output));
  assert.equal(receipt.bddStatus, 'BLOCKED');
  assert.equal(receipt.counts.lint, full.lint.length);
  assert.ok(receipt.counts.lint > 0);
  assert.equal(receipt.counts.blockers, 0);
  assert.equal(receipt.counts.unmatched, 1);
  assert.deepEqual(receipt.features, [feature]);
  assert.deepEqual(receipt.requiresFullFeature, [feature]);
  assert.equal(receipt.counts.indexedScenarios, 1);
  assert.equal(Object.hasOwn(receipt.counts, 'requiresFullFeature'), false);
  const briefFile = path.join(repo, 'plans', 'brief.json');
  const brief = plan('--preview-output', briefFile, '--brief');
  const { features, requiresFullFeature, ...header } = receipt;
  assert.deepEqual(brief, {
    ...header, previewPath: fs.realpathSync.native(briefFile),
    counts: { ...header.counts, requiresFullFeature: requiresFullFeature.length },
  });
  assert.deepEqual(fs.readFileSync(briefFile), bytes);
  const preview = file => qualityPlan(['--repo', repo, ...planArgs, '--preview-output', file]);
  assert.throws(() => preview(output), /EEXIST/);
  assert.deepEqual(fs.readFileSync(output), bytes);
  assert.throws(() => preview(path.join(repo, 'visible.json')), /Git 忽略/);
  assert.equal(fs.existsSync(path.join(repo, 'visible.json')), false);

  const trace = path.join(repo, 'plans', 'read-preview.trace');
  const previousTrace = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = trace;
  t.after(() => {
    if (previousTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = previousTrace;
  });
  const readArgs = ['--read-preview', output];
  const verifiedArgs = [...readArgs, '--sha256', receipt.sha256];
  const readCli = args => spawnSync(process.execPath, [cli, 'quality-plan', ...args], { cwd: os.tmpdir(), encoding: 'utf8', env: { ...process.env, NODE_DEBUG: 'esm' } });
  const lists = readCli(['--read-preview', brief.previewPath, '--sha256', brief.sha256, '--section', 'features']);
  assert.equal(lists.status, 0, lists.stderr);
  assert.doesNotMatch(lists.stderr, /quality-plan\.mjs|worktree-snapshot\.mjs|verification-git\.mjs/);
  assert.deepEqual(JSON.parse(lists.stdout), { features, requiresFullFeature });
  const selected = readCli([...verifiedArgs, '--feature', feature]);
  assert.equal(selected.status, 0, selected.stderr);
  assert.deepEqual(JSON.parse(selected.stdout), full.selected[0]);
  const rejected = readCli(readArgs);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /--sha256/);
  assert.equal(rejected.stdout, '');

  const diagnostics = { bddStatus: 'BLOCKED', staticPassed: true, lint: full.lint, unmatched: full.unmatched, blockers: [] };
  for (const [flags, expected] of [
    [['--feature', feature, '--compact'], compactPreview],
    [[], diagnostics],
    [['--section', 'engineering'], { ...diagnostics, engineeringChecks: [] }],
    [['--section', 'requires-full-feature'], { requiresFullFeature: [feature] }],
  ]) {
    assert.equal(qualityPlan([...verifiedArgs, ...flags]), 0);
    assert.deepEqual(printed.splice(0), [expected]);
  }
  for (const [flags, message] of [
    [['--sha256', '0'.repeat(64), '--section', 'engineering'], /SHA-256/],
    [['--sha256', '0'.repeat(64), '--section', 'features'], /SHA-256/],
    [['--sha256', receipt.sha256, '--repo', '.'], /單獨使用/],
    [['--sha256', receipt.sha256, '--feature', 'other.feature', '--feature', feature], /未選入/],
  ]) {
    assert.throws(() => qualityPlan([...readArgs, ...flags]), message);
  }
  for (const flags of [['--compact', '--preview-output', output], ['--compact', '--run-id', 'r'], ['--preview-output', output, '--output', output]]) {
    assert.throws(() => qualityPlan([...planArgs, ...flags]), /須分開使用/);
  }
  for (const flags of [[], ['--compact'], ['--output', output], ['--run-id', 'r']]) {
    assert.throws(() => qualityPlan([...planArgs, '--brief', ...flags]), /--brief.*--preview-output/);
  }
  assert.deepEqual(printed, []);
  assert.equal(fs.existsSync(trace), false);
});

test('stored preview reads requested Features in order once and returns engineering details independently', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-stored-preview-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'preview.json');
  const tagged = { tags: ['@OR-01', '@UI', '@API', '@UI'], ids: ['OR-01'], methods: ['UI', 'API', 'UI'] };
  const tagsOnly = { tags: ['@OR-08', '@API', '@OR-08'] };
  const legacy = [{ ids: ['OR-03'], unattached: true }, { ...tagged, unattached: true },
    { ...tagged, ids: ['OR-07'] }, { ...tagged, tags: 'legacy' }, tagsOnly, { ...tagsOnly, ids: [] },
    { tags: ['@OR-19'], unattached: true }];
  const orders = { feature: 'orders.feature', reason: 'mapped', scenarios: [tagged], unindexedScenarios: legacy };
  const returns = { feature: '退貨.feature', scenarios: [], requiresFullFeature: true };
  const diagnostics = { bddStatus: 'BLOCKED', staticPassed: false, blockers: ['review pending'],
    lint: [{ rule: 'missing-method-tag' }], unmatched: ['other.js', '文 件/a b.js', '文 件/a b.js', 'other.js', '文 件/[x].js'] };
  const engineeringChecks = [
    { id: 'ENG-01', path: 'config.json', action: 'parse', expected: 'valid JSON', evidence: 'parse.log' },
    { id: 'ENG-02', path: 'config.json', action: 'validate', expected: 'valid schema', evidence: 'schema.log' },
  ];
  const bytes = JSON.stringify({ selected: [returns, orders, returns], engineeringChecks, ...diagnostics });
  fs.writeFileSync(file, bytes);
  const args = ['--read-preview', file, '--sha256', createHash('sha256').update(bytes).digest('hex')];
  const readFile = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, 'readFileSync', (target, ...options) => {
    if (target === file) reads++;
    return readFile(target, ...options);
  });
  const output = [];
  t.mock.method(console, 'log', value => output.push(JSON.parse(value)));
  qualityPlan([...args, '--feature', returns.feature, '--feature', orders.feature, '--feature', returns.feature]);
  assert.deepEqual(output.pop(), [returns, orders, returns]);
  assert.equal(reads, 1);
  qualityPlan([...args, '--compact', '--feature', orders.feature, '--feature', returns.feature, '--feature', orders.feature]);
  const compactOrders = { ...orders, scenarios: [{ tags: tagged.tags }] };
  assert.deepEqual(output.pop(), [compactOrders, returns, compactOrders]);
  assert.equal(reads, 2);
  qualityPlan([...args, '--feature', orders.feature, '--scenario', 'OR-07', '--scenario', 'OR-03', '--scenario', 'OR-07']);
  assert.deepEqual(output.pop(), { ...orders, scenarios: [], unindexedScenarios: [legacy[0], legacy[2]] });
  qualityPlan([...args, '--feature', orders.feature, '--scenario', 'OR-01', '--compact']);
  assert.deepEqual(output.pop(), { ...compactOrders, unindexedScenarios: [legacy[1], legacy[3]] });
  qualityPlan([...args, '--feature', orders.feature, '--scenario', 'OR-08']);
  assert.deepEqual(output.pop(), { ...orders, scenarios: [], unindexedScenarios: [tagsOnly] });
  assert.throws(() => qualityPlan([...args, '--feature', orders.feature, '--scenario', 'OR-19']), /找不到.*OR-19/);
  const malformed = path.join(dir, 'malformed.json');
  for (const [scenarios, error] of [[{}, /情境清單/], [[{}], /ids.*tags/], [[{ ids: null, tags: tagsOnly.tags }], /ids.*tags/],
    [[{ tags: [12] }], /ids.*tags/]]) {
    const data = JSON.stringify({ ...diagnostics, selected: [{ ...orders, scenarios }] });
    fs.writeFileSync(malformed, data);
    assert.throws(() => qualityPlan(['--read-preview', malformed, '--sha256', createHash('sha256').update(data).digest('hex'),
      '--feature', orders.feature, '--scenario', 'OR-01']), error);
  }
  assert.throws(() => qualityPlan([...args, '--feature', returns.feature, '--scenario', 'OR-01']), /OR-01/);
  assert.throws(() => qualityPlan([...args, '--feature', orders.feature, '--scenario', 'OR-01', '--scenario', 'INVALID']), /INVALID/);
  for (const flags of [[], ['--feature', orders.feature, '--feature', returns.feature]]) {
    assert.throws(() => qualityPlan([...args, ...flags, '--scenario', 'OR-01']), /--scenario/);
  }
  qualityPlan([...args, '--section', 'engineering']);
  assert.deepEqual(output.pop(), { ...diagnostics, engineeringChecks });
  const { unmatched, ...status } = diagnostics;
  const grouped = { ...status, unmatchedCount: unmatched.length, unmatchedGroups: [
    { directory: '', files: ['other.js'] },
    { directory: '文 件/', files: ['a b.js', 'a b.js'] },
    { directory: '', files: ['other.js'] },
    { directory: '文 件/', files: ['[x].js'] },
  ] };
  qualityPlan([...args, '--group-unmatched']);
  assert.deepEqual(output.pop(), grouped);
  qualityPlan([...args, '--group-unmatched', '--section', 'engineering']);
  assert.deepEqual(output.pop(), { ...grouped, engineeringChecks });
  const header = { bddStatus: diagnostics.bddStatus, staticPassed: diagnostics.staticPassed,
    counts: { lint: 1, unmatched: unmatched.length, blockers: 1 } };
  qualityPlan([...args, '--section', 'engineering-checks']);
  assert.deepEqual(output.pop(), { ...header, engineeringChecks });
  qualityPlan([...args, '--section', 'engineering-checks', '--check', 'ENG-02', '--check', 'ENG-02']);
  assert.deepEqual(output.pop(), { ...header, engineeringChecks: [engineeringChecks[1]] });
  qualityPlan([...args, '--section', 'engineering-checks', '--check', 'ENG-02', '--check', 'ENG-01']);
  assert.deepEqual(output.pop(), { ...header, engineeringChecks });
  assert.throws(() => qualityPlan([...args, '--section', 'engineering-checks', '--check', 'ENG-02', '--check', 'missing']), /missing/);
  assert.throws(() => qualityPlan([...args, '--check', 'ENG-02']), /--check/);
  assert.throws(() => qualityPlan([...args, '--section', 'engineering-checks', '--group-unmatched']), /--group-unmatched/);
  for (const name of ['blockers', 'lint', 'unmatched']) {
    qualityPlan([...args, '--section', name]);
    assert.deepEqual(output.pop(), { ...header, [name]: diagnostics[name] });
  }
  qualityPlan([...args, '--section', 'unmatched', '--group-unmatched']);
  assert.deepEqual(output.pop(), { ...header, unmatchedCount: unmatched.length, unmatchedGroups: grouped.unmatchedGroups });
  assert.throws(() => qualityPlan([...args, '--section', 'lint', '--group-unmatched']), /--group-unmatched/);
  assert.throws(() => qualityPlan(['--read-preview', file, '--sha256', '0'.repeat(64), '--group-unmatched']), /SHA-256/);
  for (const flags of [[], ['--base', 'HEAD'], [...args, '--feature', orders.feature],
    [...args, '--section', 'features'], [...args, '--section', 'requires-full-feature']]) {
    assert.throws(() => qualityPlan([...flags, '--group-unmatched']), /--group-unmatched.*--read-preview/);
  }
  qualityPlan([...args, '--section', 'features']);
  assert.deepEqual(output.pop(), {
    features: [returns.feature, orders.feature, returns.feature], requiresFullFeature: [returns.feature, returns.feature],
  });
  qualityPlan([...args, '--section', 'requires-full-feature']);
  assert.deepEqual(output.pop(), { requiresFullFeature: [returns.feature, returns.feature] });
  assert.throws(() => qualityPlan(['--read-preview', file, '--sha256', '0'.repeat(64),
    '--section', 'requires-full-feature']), /SHA-256/);
  assert.throws(() => qualityPlan(['--read-preview', file, '--sha256', '0'.repeat(64),
    '--compact', '--feature', orders.feature, '--feature', 'missing.feature']), /SHA-256/);
  assert.throws(() => qualityPlan([...args, '--compact', '--feature', orders.feature, '--feature', 'missing.feature']), /未選入/);
  for (const flags of [
    [...args, '--compact'],
    [...args, '--section', 'engineering', '--compact'],
    [...args, '--section', 'engineering', '--feature', orders.feature],
    [...args, '--section', 'features', '--compact'],
    [...args, '--section', 'features', '--feature', orders.feature],
    [...args, '--section', 'features', '--brief'],
    [...args, '--section', 'requires-full-feature', '--feature', orders.feature],
    [...args, '--section', 'unknown'],
    [...args, '--feature', ' ', '--feature', orders.feature],
    ['--section', 'engineering'],
  ]) assert.throws(() => qualityPlan(flags));
  const empty = JSON.stringify({ ...diagnostics, unmatched: [], selected: [] });
  fs.writeFileSync(file, empty);
  qualityPlan(['--read-preview', file, '--sha256', createHash('sha256').update(empty).digest('hex'), '--group-unmatched']);
  assert.deepEqual(output.pop(), { ...status, unmatchedCount: 0, unmatchedGroups: [] });
  qualityPlan(['--read-preview', file, '--sha256', createHash('sha256').update(empty).digest('hex'), '--section', 'features']);
  assert.deepEqual(output.pop(), { features: [], requiresFullFeature: [] });
  qualityPlan(['--read-preview', file, '--sha256', createHash('sha256').update(empty).digest('hex'), '--section', 'requires-full-feature']);
  assert.deepEqual(output.pop(), { requiresFullFeature: [] });
  qualityPlan(['--read-preview', file, '--sha256', createHash('sha256').update(empty).digest('hex'), '--section', 'engineering-checks']);
  assert.deepEqual(output.pop(), { ...header, counts: { ...header.counts, unmatched: 0 }, engineeringChecks: [] });
  for (const row of [null, { feature: ' ' }, { feature: orders.feature, requiresFullFeature: 'false' }]) {
    const malformed = JSON.stringify({ ...diagnostics, selected: [row] });
    fs.writeFileSync(file, malformed);
    for (const section of ['features', 'requires-full-feature']) {
      assert.throws(() => qualityPlan(['--read-preview', file, '--sha256',
        createHash('sha256').update(malformed).digest('hex'), '--section', section]), /無效的選測預覽檔/);
    }
    if (typeof row?.feature !== 'string' || !row.feature.trim()) {
      assert.throws(() => qualityPlan(['--read-preview', file, '--sha256', createHash('sha256').update(malformed).digest('hex'),
        '--feature', 'missing.feature']), /無效的選測預覽檔：Feature 路徑/);
    }
  }
  assert.deepEqual(output, []);
});

test('preview scenario groups read once, isolate IDs and compact only matching rows', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-preview-groups-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'preview.json');
  const first = { ids: ['OR-01', 'OR-02'], methods: ['UI'], tags: ['@OR-01', '@OR-02', '@UI'] };
  const second = { tags: ['@OR-02', '@OR-02', '@DB'] };
  const marker = { ids: ['OR-03'], unattached: true };
  const orders = { feature: '訂單 #1.feature', scenarios: [first, second], unindexedScenarios: [marker] };
  const returns = { feature: 'returns.feature', scenarios: [{ ids: ['OR-01'] }, { ids: ['RT-09'] }], requiresFullFeature: true };
  const bytes = JSON.stringify({ selected: [returns, orders], bddStatus: 'PENDING', staticPassed: true, lint: [], unmatched: [] });
  fs.writeFileSync(file, bytes);
  const args = ['--read-preview', file, '--sha256', createHash('sha256').update(bytes).digest('hex')];
  const read = t.mock.method(fs, 'readFileSync');
  const parse = t.mock.method(JSON, 'parse');
  const log = t.mock.method(console, 'log', () => {});
  const query = ['--feature', orders.feature, '--scenario', 'OR-02', '--scenario=OR-01', '--scenario', 'OR-02',
    '--feature=' + returns.feature, '--scenario=OR-01', '--feature', orders.feature, '--scenario', 'OR-03', '--scenario', 'OR-01'];
  qualityPlan([...args, '--compact', ...query]);
  assert.equal(read.mock.callCount(), 1);
  assert.equal(parse.mock.callCount(), 1);
  const compact = { tags: first.tags };
  const filtered = { ...returns, scenarios: [returns.scenarios[0]] };
  assert.deepEqual(JSON.parse(log.mock.calls[0].arguments[0]), [
    { ...orders, scenarios: [compact, second], unindexedScenarios: [] }, filtered,
    { ...orders, scenarios: [compact] },
  ]);
  qualityPlan([...args, ...query]);
  assert.deepEqual(JSON.parse(log.mock.calls[1].arguments[0]), [
    { ...orders, unindexedScenarios: [] }, filtered, { ...orders, scenarios: [first] },
  ]);
  qualityPlan([...args, '--scenario', 'OR-02', '--feature', orders.feature]);
  assert.deepEqual(JSON.parse(log.mock.calls[2].arguments[0]), { ...orders, unindexedScenarios: [] });
  for (const flags of [
    ['--feature', orders.feature, '--scenario', 'OR-01', '--feature', returns.feature],
    ['--scenario', 'OR-01', '--feature', orders.feature, '--feature', returns.feature, '--scenario', 'RT-09'],
    ['--feature', orders.feature, '--scenario', ' ', '--feature', returns.feature, '--scenario', 'RT-09'],
  ]) assert.throws(() => qualityPlan([...args, ...flags]), /--scenario/);
  assert.equal(read.mock.callCount(), 3);
  assert.throws(() => qualityPlan([...args, ...query, '--feature', returns.feature, '--scenario', 'OR-02']), /returns\.feature.*OR-02/);
  assert.throws(() => qualityPlan([...args, ...query, '--feature', 'missing.feature', '--scenario', 'OR-02']), /未選入.*missing/);
  assert.equal(log.mock.callCount(), 3);
});

test('multiple preview projections share one file read and preserve gate, mapping and scope data', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-preview-sections-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'preview.json');
  const plan = { selected: [{ feature: 'orders.feature', requiresFullFeature: true }], paths: ['order.js'], lint: [],
    unmatched: ['a/b.js'], blockers: ['waiting'], bddStatus: 'BLOCKED', staticPassed: false,
    batchMappings: [{ path: 'order.js', id: 'OR-01' }], engineeringChecks: [{ id: 'E-1' }, { id: 'E-2' }] };
  const save = doc => {
    const bytes = JSON.stringify(doc);
    fs.writeFileSync(file, bytes);
    return ['--read-preview', file, '--sha256', createHash('sha256').update(bytes).digest('hex')];
  };
  const readFile = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, 'readFileSync', function (target, ...args) {
    if (target === file) reads++;
    return readFile.call(this, target, ...args);
  });
  const printed = [];
  t.mock.method(console, 'log', value => printed.push(JSON.parse(value)));
  const read = (...args) => qualityPlan([...save(plan), ...args]);
  read('--section', 'paths', '--section', 'features', '--section', 'requires-full-feature', '--section', 'mappings',
    '--section', 'engineering-checks', '--check', 'E-2', '--section', 'unmatched', '--group-unmatched');
  assert.equal(reads, 1);
  assert.deepEqual(printed.pop(), { bddStatus: 'BLOCKED', staticPassed: false, paths: plan.paths, features: ['orders.feature'],
    requiresFullFeature: ['orders.feature'], batchMappings: plan.batchMappings, scenarioImpact: [],
    engineeringChecks: [{ id: 'E-2' }], counts: { lint: 0, unmatched: 1, blockers: 1 },
    unmatchedCount: 1, unmatchedGroups: [{ directory: 'a/', files: ['b.js'] }] });
  const scope = [{ module: 'orders', selection: 'module', unmappedPaths: ['order.js'] }];
  qualityPlan([...save({ ...plan, batchMappings: undefined, scenarioImpact: scope }), '--section', 'mappings']);
  assert.deepEqual(printed.pop(), { bddStatus: 'BLOCKED', staticPassed: false, batchMappings: [], scenarioImpact: scope });
  assert.throws(() => read('--section', 'paths', '--section', 'invalid'), /--section/);
  for (const fields of [{ staticPassed: 'false' }, { blockers: 'missing' }]) {
    for (const options of [[], ['--section', 'lint']]) assert.throws(() => qualityPlan([...save({ ...plan, ...fields }), ...options]), /無效的選測預覽檔/);
  }
  assert.deepEqual(printed, []);
});

test('reviewed file-to-scenario mappings narrow only fully covered modules', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-mapped-plan-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', repo, ...args]);
  const write = (file, content) => {
    const target = path.join(repo, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  };
  const cli = fileURLToPath(new URL('../scripts/bdd.mjs', import.meta.url));
  const args = ['--repo', repo, '--base', 'HEAD', '--review-risk', 'MEDIUM',
    '--review-reason', 'reviewed endpoint handlers and callers', '--static-passed', '--impact-complete'];
  const mapping = ['--impact-scenario', 'src/shared.js=OR-01', '--impact-scenario', 'src/orders.js=OR-01'];
  const printed = [];
  t.mock.method(console, 'log', value => printed.push(value));
  function plan(...options) {
    assert.equal(qualityPlan([...args, ...options]), 0);
    assert.equal(printed.length, 1);
    return JSON.parse(printed.pop());
  }
  const ids = (plan, name) => plan.selected.filter(f => f.module === name).flatMap(f => f.scenarios.flatMap(s => s.ids));
  initModuleRepo(repo);
  for (const [name, prefix] of [['orders', 'OR'], ['invoices', 'IN']]) {
    const dir = '.bdd/modules/api/' + name;
    write(dir + '/MODULE.md', ['---', 'prefix: ' + prefix, 'paths:', '  - src/' + name + '.js', '  - src/shared.js', '---'].join('\n'));
    const tags = ['@P2', '@core @P1', '@P0', '@P1', '@P2'];
    write(dir + '/read.feature', tags.map((tag, i) => '@' + prefix + '-0' + (i + 1) + ' @#' + (i + 1) + ' @API ' + tag + '\nScenario: case ' + (i + 1)).join('\n'));
  }
  git('add', '.');
  git('-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'baseline');
  write('src/shared.js', 'changed shared handler');
  write('src/orders.js', 'changed order handler');
  const all = ['OR-01', 'OR-02', 'OR-03', 'OR-04', 'OR-05'];
  const mapped = JSON.parse(execFileSync(process.execPath, [cli, 'quality-plan', ...args, ...mapping], { encoding: 'utf8' }));
  assert.equal(mapped.level, 'TARGETED');
  assert.deepEqual(plan(...mapping, '--compact').selected.map(f => f.reason), mapped.selected.map(f => f.reason));
  assert.deepEqual(ids(mapped, 'api/orders'), ['OR-01', 'OR-02', 'OR-03']);
  assert.deepEqual(ids(mapped, 'api/invoices'), ['IN-01', 'IN-02', 'IN-03', 'IN-04', 'IN-05']);
  const orderScope = mapped.scenarioImpact.find(m => m.module === 'api/orders');
  assert.deepEqual(orderScope.mappings, [
    { path: 'src/orders.js', id: 'OR-01' }, { path: 'src/shared.js', id: 'OR-01' },
  ]);
  assert.deepEqual(mapped.scenarioImpact.find(m => m.module === 'api/invoices').unmappedPaths, ['src/shared.js']);
  const multipleIds = plan(...mapping, '--impact-scenario', 'src/orders.js=OR-05');
  assert.deepEqual(ids(multipleIds, 'api/orders'), ['OR-01', 'OR-02', 'OR-03', 'OR-05']);
  const wholeIssue = ['--issue', '4', '--issue-scope', 'issue'];
  const source = '.bdd/modules/api/orders/read.feature';
  const legacy = fs.readFileSync(path.join(repo, source), 'utf8');
  // 先固定遷移後的基準，避免 Feature 異動觸發全模組回歸而掩蓋漏測。
  const expected = ids(plan(...wholeIssue, ...mapping), 'api/orders');
  for (const [content, selected] of [
    [legacy.replace(' @#4 ', ' '), expected],
    [legacy.replaceAll(/ @#\d+/g, ''), all],
  ]) {
    write(source, content);
    git('add', source);
    git('-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'migrate tags');
    assert.deepEqual(ids(plan(...wholeIssue, ...mapping), 'api/orders'), selected);
    const approved = [...wholeIssue, '--issue-scenario', 'OR-04'];
    assert.deepEqual(ids(plan(...approved), 'api/orders'), ['OR-02', 'OR-03', 'OR-04']);
    const focused = plan(...approved, ...mapping);
    assert.deepEqual(ids(focused, 'api/orders'), expected);
    assert.deepEqual(ids(focused, 'api/invoices'), ['IN-01', 'IN-02', 'IN-03', 'IN-04', 'IN-05']);
    assert.deepEqual(ids(plan(...approved, ...mapping, '--full'), 'api/orders'), all);
    assert.throws(() => plan(...wholeIssue, '--issue-scenario', 'OR-99'), /OR-99/);
    assert.throws(() => plan('--issue-scenario', 'OR-04'), /issue-scope/);
    assert.deepEqual(ids(plan(...mapping), 'api/orders'), ['OR-01', 'OR-02', 'OR-03']);
  }
  // 無原始碼差異時，以核准清單和舊單號聯集選測，排除無關的無標籤情境。
  git('add', 'src');
  git('-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'reviewed handlers');
  const incomplete = { repo, base: 'HEAD', issue: '4', 'issue-scope': 'issue', 'review-reason': 'history', 'issue-scenario': ['OR-04'] };
  assert.throws(() => buildQualityPlan(incomplete), /impact-complete/);
  const historic = plan(...wholeIssue, '--issue-scenario', 'OR-04', '--issue-scenario', 'OR-05');
  assert.deepEqual(historic.issueScenarios, ['OR-04', 'OR-05']);
  assert.deepEqual(ids(historic, 'api/orders'), ['OR-04', 'OR-05']);
  assert.deepEqual(ids(historic, 'api/invoices'), ['IN-04']);
  write('src/shared.js', 'shared change');
  write('src/orders.js', 'order change');
  write(source, legacy);
  git('add', source);
  git('-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'restore legacy fixture');
  assert.deepEqual(ids(plan(...wholeIssue, ...mapping), 'api/orders'), ['OR-01', 'OR-02', 'OR-03', 'OR-04']);
  assert.deepEqual(ids(plan(...wholeIssue, ...mapping.slice(0, 2)), 'api/orders'), all);
  assert.deepEqual(ids(plan(...mapping, '--full'), 'api/orders'), all);
  const highRisk = args.indexOf('MEDIUM');
  args[highRisk] = 'HIGH';
  assert.equal(plan(...mapping).level, 'FULL');
  args[highRisk] = 'MEDIUM';

  const feature = '.bdd/modules/api/orders/read.feature';
  fs.appendFileSync(path.join(repo, feature), '\n@OR-06 @#6 @API\nScenario: untagged-for-this-issue expectation');
  assert.deepEqual(ids(plan(...wholeIssue, ...mapping), 'api/orders'), [...all, 'OR-06']);
  const changedFeature = plan(...mapping);
  assert.equal(changedFeature.level, 'TARGETED');
  assert.deepEqual(ids(changedFeature, 'api/orders'), [...all, 'OR-06']);
  assert.deepEqual(changedFeature.scenarioImpact.find(m => m.module === 'api/orders').changedFeatures, [feature]);
  assert.equal(plan().level, 'FULL');
  const otherFeature = '.bdd/modules/api/invoices/read.feature';
  fs.appendFileSync(path.join(repo, otherFeature), '\n# no explicit source mapping for invoices');
  assert.equal(plan(...mapping).level, 'FULL');
  git('restore', '--', otherFeature);
  fs.unlinkSync(path.join(repo, feature));
  assert.equal(plan(...wholeIssue, '--impact-scenario', 'src/shared.js=IN-01').level, 'FULL');
  git('restore', '--', feature);
  write('unknown.js', 'changed external dependency');
  assert.equal(plan(...mapping, ...wholeIssue).level, 'FULL');
  const invalid = spawnSync(process.execPath, [cli, 'quality-plan', ...args, '--impact-scenario', 'src/orders.js=IN-01'], { encoding: 'utf8' });
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /IN-01/);

  // A reserved tag in the first module must not shadow a real heading in the second.
  const bulkIds = Array.from({ length: 20 }, (_, i) => 'OR-' + (20 + i));
  fs.appendFileSync(path.join(repo, otherFeature), '\n@OR-20 @OR-88\n');
  fs.appendFileSync(path.join(repo, feature), bulkIds.map(id => '\n@' + id + ' @#1 @API\nScenario: ' + id).join(''));
  const bulk = bulkIds.map(id => 'src/shared.js=' + id);
  const mappedScopes = entries => buildQualityPlan({ repo, base: 'HEAD', 'review-reason': 'reviewed', 'impact-scenario': entries }).scenarioImpact;
  const [first, second] = mappedScopes([...bulk, bulk[0]]);
  assert.deepEqual(first.mappings, mappedScopes([bulk[0]])[0].mappings);
  assert.deepEqual(first.mappings, []);
  assert.deepEqual(second.mappings.map(row => row.id), bulkIds);
  for (const entries of [['src/shared.js=OR-88'], [...bulk, 'src/shared.js=OR-88']]) {
    assert.throws(() => mappedScopes(entries), /src\/shared\.js=OR-88/);
  }
  assert.throws(() => mappedScopes([...bulk, 'src/orders.js=IN-01', 'src/absent.js=OR-20']), /src\/orders\.js=IN-01/);
});

test('feedback planning shares historical scenario sections and keeps distinct Git path spellings', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-feedback-baseline-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  initModuleRepo(repo);
  const dir = path.join(repo, '.bdd', 'modules', 'orders');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'MODULE.md'), '---\nprefix: OR\npaths:\n  - src/**\n---\n');
  const original = Buffer.from('@OR-99 @#1 @API\nScenario: shared baseline\n');
  const names = ['a.feature', 'b.feature'];
  for (const name of names) fs.writeFileSync(path.join(dir, name), original);
  execFileSync('git', ['-C', repo, 'add', '.']);
  execFileSync('git', ['-C', repo, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'identical baseline content']);
  for (const [i, name] of names.entries()) fs.writeFileSync(path.join(dir, name), '@OR-0' + (i + 1) + ' @#1 @API\nScenario: revised\n');
  const decode = TextDecoder.prototype.decode;
  let baselines = 0;
  t.mock.method(TextDecoder.prototype, 'decode', function(bytes, ...args) {
    if (Buffer.isBuffer(bytes) && bytes.equals(original)) baselines++;
    return decode.call(this, bytes, ...args);
  });
  const options = { repo, base: 'HEAD', issue: '1', 'review-reason': 'updated handlers', 'static-passed': true, 'impact-complete': true };
  assert.deepEqual(buildQualityPlan(options).selected.flatMap(f => f.scenarios.flatMap(row => row.ids)), ['OR-01', 'OR-02']);
  assert.equal(baselines, 1);
  fs.mkdirSync(path.join(repo, 'src'));
  fs.writeFileSync(path.join(repo, 'src', 'index.js'), 'nested');
  const literal = 'src\\index.js';
  if (process.platform !== 'win32') fs.writeFileSync(path.join(repo, literal), 'literal');
  const expected = process.platform === 'win32' ? 'src/index.js' : literal;
  const batch = buildQualityPlan({ ...options, 'batch-path': [literal], 'impact-scenario': [literal + '=OR-01'] });
  assert.deepEqual(batch.paths, [expected]);
  assert.deepEqual(batch.batchMappings, [{ path: expected, id: 'OR-01' }]);
  // A deleted POSIX path can still occur in a historical comparison on Windows.
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  const blob = git('rev-parse', 'HEAD:.bdd/modules/orders/a.feature');
  const treeBytes = Buffer.concat([Buffer.from('100644 ' + literal + '\0'), Buffer.from(blob, 'hex')]);
  const tree = execFileSync('git', ['-C', repo, 'hash-object', '-w', '-t', 'tree', '--stdin'], { input: treeBytes, encoding: 'utf8' }).trim();
  const base = git('commit-tree', tree, '-m', 'historical literal filename');
  const historical = buildQualityPlan({ ...options, base, 'batch-path': [literal], 'impact-scenario': [literal + '=OR-01'] });
  assert.deepEqual(historical.paths, [literal]);
  assert.deepEqual(historical.batchMappings, [{ path: literal, id: 'OR-01' }]);
});

test('non-batch selection and module queries preserve literal Git names alongside directory paths', async t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-literal-impact-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  initModuleRepo(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  const manifest = (name, prefix, glob) => {
    const dir = path.join(repo, '.bdd', 'modules', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'MODULE.md'), '---\nprefix: ' + prefix + '\npaths:\n  - ' + glob + '\n---\n');
    fs.writeFileSync(path.join(dir, 'read.feature'), ['01', '02'].map(id =>
      '@' + prefix + '-' + id + ' @#1 @API\nScenario: ' + id + '\n').join(''));
  };
  const nested = 'src/a', literal = 'src\\a';
  manifest('nested', 'NE', 'src/**');
  manifest('flat', 'FL', 'src*');
  git('add', '.');
  git('commit', '-qm', 'module ownership');
  const original = git('rev-parse', 'HEAD');
  // An intervening commit lets Windows exercise the same deleted POSIX filename.
  const blob = git('rev-parse', 'HEAD:.bdd/modules/flat/read.feature');
  const treeList = execFileSync('git', ['-C', repo, 'ls-tree', '-z', 'HEAD']);
  const tree = execFileSync('git', ['-C', repo, 'mktree', '-z'], {
    input: Buffer.concat([treeList, Buffer.from('100644 blob ' + blob + '\t' + literal + '\0')]), encoding: 'utf8',
  }).trim();
  const base = git('commit-tree', tree, '-p', original, '-m', 'literal source');
  const head = git('commit-tree', original + '^{tree}', '-p', base, '-m', 'removed literal source');
  git('update-ref', 'HEAD', head);
  fs.mkdirSync(path.join(repo, 'src'));
  fs.writeFileSync(path.join(repo, nested), 'nested');
  if (process.platform !== 'win32') fs.writeFileSync(path.join(repo, literal), 'literal');
  const args = ['--repo', repo, '--base', base, '--review-risk', 'MEDIUM', '--static-passed',
    '--impact-complete', '--review-reason', 'check distinct sources'];
  const run = async (command, options) => {
    const result = await invokeCli(t, [command, ...options]);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const mappings = ['--impact-scenario', nested + '=NE-01', '--impact-scenario', literal + '=FL-01'];
  const mapped = await run('quality-plan', [...args, ...mappings]);
  assert.equal(mapped.level, 'TARGETED');
  assert.deepEqual(new Set(mapped.paths), new Set([nested, literal]));
  assert.deepEqual(mapped.scenarioImpact.map(m => [m.module, m.mappings, m.unmappedPaths]), [
    ['flat', [{ path: literal, id: 'FL-01' }], []], ['nested', [{ path: nested, id: 'NE-01' }], []],
  ]);
  assert.deepEqual(mapped.selected.flatMap(f => f.scenarios.flatMap(row => row.ids)), ['FL-01', 'NE-01']);
  const wrong = await invokeCli(t, ['quality-plan', ...args, '--impact-scenario', literal + '=NE-01']);
  assert.notEqual(wrong.status, 0);
  assert.ok(JSON.parse(wrong.stderr).error.includes(literal + '=NE-01'));
  const moduleArgs = ['--repo', repo, '--base', base, '--path', literal, '--path', '.\\src\\a'];
  assert.deepEqual((await run('modules', moduleArgs)).modules, [
    { name: 'flat', files: [literal] }, { name: 'nested', files: [nested] },
  ]);
  assert.deepEqual((await run('modules', [...moduleArgs, '--brief'])).modules, [
    { name: 'flat', fileCount: 1 }, { name: 'nested', fileCount: 1 },
  ]);
  manifest('flat', 'FL', 'other/**');
  git('add', '.bdd');
  git('commit', '-qm', 'remove flat ownership');
  // Internal artifacts are filtered by the actual directory boundary.
  const limited = { paths: ['src/**'], name: 'nested' };
  for (const extras of [[], Array.from({ length: 256 }, (_, i) => ({ name: 'x' + i, paths: ['other/' + i + '/**'] }))]) {
    const paths = [nested, literal, '.bdd/hidden', '.bdd\\visible'];
    assert.deepEqual(findUnmatched([limited, ...extras], paths, { fromGit: true }), [literal, '.bdd\\visible']);
  }
  const full = await run('quality-plan', [...args, '--full']);
  assert.ok(full.unmatched.includes(literal));
  assert.ok(!full.unmatched.includes(nested));
  const unowned = await run('modules', [...moduleArgs, '--brief', '--group-unmatched']);
  assert.deepEqual(unowned.unmatchedGroups, [{ directory: '', files: [literal] }]);
});

test('ESM lint reports manifest, orphan, prefix and scenario tag errors', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-esm-lint-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function write(name, contents) {
    const file = path.join(root, '.bdd/modules', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  }
  const manifest = '\uFEFF---\nprefix: OR\npaths:\n  - src/**\n---';
  write('api/orders/MODULE.md', manifest);
  write('other/MODULE.md', manifest);
  write('broken/MODULE.md', 'no front matter');
  write('bad-prefix/MODULE.md', manifest.replace('prefix: OR', 'prefix: or'));
  write('no-paths/MODULE.md', '---\nprefix: NP\npaths:\n---');
  write('orphan/example.feature', 'Feature: orphan');
  write('api/orders/test.feature', [
    '@#1 @UI', 'Feature: resets feature tags',
    '@AB-02', 'Scenario: incorrect prefix and missing tags',
    '@AB-02 @#1 @UI', 'Scenario: duplicate',
    '@OR-01 @OR-02', 'Scenario: ambiguous',
    '@OR-1 @#1 @UI', 'Scenario: single-digit ID',
    '@#1 @UI', 'Scenario: missing ID',
  ].join('\n'));
  const rules = lint(moduleIndex(root)).map(p => p.rule).sort();
  assert.deepEqual(rules, [
    'module-format', 'module-format', 'module-format', 'duplicate-prefix', 'orphan-feature',
    'unknown-prefix', 'missing-method-tag', 'unknown-prefix', 'duplicate-id',
    'scenario-id', 'scenario-id', 'scenario-id', 'missing-method-tag',
  ].sort());
});

test('short and indexed impact queries share separator aliases and recognize whole-repository globs', t => {
  const originalTest = RegExp.prototype.test;
  let checks = 0;
  t.mock.method(RegExp.prototype, 'test', function (value) {
    if (this.ignoreCase) checks++;
    return originalTest.call(this, value);
  });
  for (const size of [2, 260]) {
    const modules = Array.from({ length: size }, (_, i) => ({
      name: 'module-' + i, paths: [i % 2 ? 'src/a*.js' : 'src\\a*.js'],
    }));
    const paths = ['src/a.js', 'src/b.js', 'odd\nfolder/nested/file', 'two/lines\nend', '.bdd/private'];
    checks = 0;
    const hits = findImpact(modules, paths);
    assert.equal(hits.modules.length, size);
    assert.deepEqual(hits.unmatched, ['odd\nfolder/nested/file', 'src/b.js', 'two/lines\nend']);
    assert.equal(checks, size < 256 ? 4 : 2);
    for (const glob of ['**', '**/*', '**\\*']) {
      const global = { name: 'all', paths: ['miss-*', glob] };
      checks = 0;
      assert.deepEqual(findUnmatched([...modules, global], paths, { fromGit: true }), []);
      assert.equal(checks, 0);
      const result = findImpact([global, ...modules], paths);
      assert.deepEqual(result.modules.find(m => m.name === 'all').files, ['odd\nfolder/nested/file', 'src/a.js', 'src/b.js', 'two/lines\nend']);
      assert.equal(checks, size < 256 ? 4 : 2);
    }
  }
});

test('large impact queries retain glob semantics and skip unrelated directories', t => {
  const modules = [
    { name: 'orders', paths: ['src\\Orders\\**', 'src/orders/*.js', 'x/*/last?.js', '**/notice.*'] },
    { name: 'shared', paths: ['src/**/info.txt', 'src/orders/*.js', 'src/[draft]/x.js', '*.cfg'] },
    { name: 'unicode', paths: ['色/Σ/**', 'src/包含/**', 'K/**', '/top/**', 'exact/file'] },
    { name: 'broken', error: 'invalid manifest', paths: ['**'] },
  ];
  const files = ['SRC/ORDERS/a.js', './src\\orders\\b.js', './src/orders/b.js', 'src/orders/sub/info.txt',
    'src/包含/檔案', '色/ς/x', 'K/file', 'src/[draft]/x.js', 'x/y/last1.js', 'x/y/z/last1.js',
    'a/b/notice.js', 'notice.js', 'root.cfg', '/top/sub', 'exact/file', '.bdd/skip', 'unmatched',
    'src/Orders/multi\nline', 'src/multi\nline/info.txt'];
  for (let i = 0; i < 75; i++) files.push('elsewhere/unchanged-' + i);
  const expected = findImpact(modules, files);
  assert.deepEqual(findUnmatched(modules, files), expected.unmatched);
  assert.ok(expected.modules.find(m => m.name === 'unicode').files.includes('色/ς/x'));
  assert.ok(expected.unmatched.includes('K/file'));
  assert.ok(expected.modules.find(m => m.name === 'orders').files.includes('src/Orders/multi\nline'));
  assert.ok(expected.modules.find(m => m.name === 'shared').files.includes('src/multi\nline/info.txt'));
  const unrelated = Array.from({ length: 120 }, (_, i) => ({ name: 'extra-' + i, paths: ['src/extra-' + i + '/**'] }));
  let tests = 0;
  const testRegex = RegExp.prototype.test;
  t.mock.method(RegExp.prototype, 'test', function (value) {
    if (this.ignoreCase) tests++;
    return testRegex.call(this, value);
  });
  assert.deepEqual(findImpact([...modules, ...unrelated], files), expected);
  assert.ok(tests < unrelated.length * files.length / 2, 'tested ' + tests + ' glob candidates');
  const wide = Array.from({ length: 300 }, (_, i) => ({ name: String(i), paths: ['src/' + i + '/**'] }));
  tests = 0;
  assert.deepEqual(findImpact(wide, ['src/42/a.js']), { modules: [{ name: '42', files: ['src/42/a.js'] }], unmatched: [] });
  assert.equal(tests, 0, 'a matching ASCII directory already establishes a whole-subtree glob');
  assert.deepEqual(findUnmatched([...modules, ...unrelated], files), expected.unmatched);
  const repeated = Array.from({ length: 100 }, (_, i) => ({ name: String(i), paths: ['src/**'] }));
  tests = 0;
  assert.deepEqual(findUnmatched(repeated, ['unmapped.js']), ['unmapped.js']);
  assert.equal(tests, 1);
  tests = 0;
  const hits = findImpact(repeated, ['src/one', 'src/two', 'missing']);
  assert.equal(hits.modules.length, repeated.length);
  assert.ok(hits.modules.every(row => row.files.join(',') === 'src/one,src/two'));
  assert.deepEqual(hits.unmatched, ['missing']);
  assert.equal(tests, 3);
  for (const count of [8, 300]) {
    const overlap = Array.from({ length: count }, (_, i) => ({ name: String(i), paths: ['src/**', 'src/file' + i + '*'] }));
    tests = 0;
    assert.deepEqual(findUnmatched(overlap, ['src/file0', '.bdd/artifact']), []);
    assert.equal(tests, count < 256 ? 1 : 0);
  }
});

test('module impact and quality plans include both rename endpoints and staged-only content', async t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-module-move-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  const cli = fileURLToPath(new URL('../scripts/bdd.mjs', import.meta.url));
  async function query(...args) {
    const result = await invokeCli(t, [...args, '--repo', repo]);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  initModuleRepo(repo);
  for (const [name, prefix] of [['orders', 'OR'], ['news', 'NW']]) {
    const mod = path.join(repo, '.bdd/modules/api', name);
    fs.mkdirSync(mod, { recursive: true });
    const glob = name === 'news' ? 'src/news/*.js' : 'src/orders/**';
    fs.writeFileSync(path.join(mod, 'MODULE.md'), '---\nprefix: ' + prefix + '\npaths:\n  - ' + glob + '\n---\n');
    fs.writeFileSync(path.join(mod, 'read.feature'), '@' + prefix + '-01 @#1 @API\nScenario: read');
    fs.mkdirSync(path.join(repo, 'src', name), { recursive: true });
  }
  const oldPath = 'src/orders/entry.js', newPath = 'src/news/entry.js', stagedPath = 'src/orders/settings.js';
  fs.writeFileSync(path.join(repo, oldPath), 'moved content');
  fs.writeFileSync(path.join(repo, stagedPath), 'original settings');
  git('add', '-f', '--', 'src', '.bdd/modules');
  git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'baseline');
  const base = git('rev-parse', 'HEAD');
  git('mv', oldPath, newPath);
  git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'move entry');
  fs.writeFileSync(path.join(repo, stagedPath), 'staged settings');
  git('add', '--', stagedPath);
  fs.writeFileSync(path.join(repo, stagedPath), 'original settings');
  const paths = [newPath, oldPath, stagedPath];
  const trace = path.join(repo, '.git', 'module-impact.trace');
  async function impact(ref, expectedGitCommands, cliSmoke = false) {
    fs.writeFileSync(trace, '');
    const args = ['modules', '--base', ref];
    const subdir = path.join(repo, 'src');
    const result = cliSmoke
      ? spawnSync(process.execPath, [cli, ...args], { cwd: subdir, encoding: 'utf8', env: { ...process.env, GIT_TRACE2_EVENT: trace } })
      : await invokeCli(t, [...args, '--repo', subdir], trace);
    assert.equal(result.status, 0, result.stderr);
    const starts = fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      .filter(event => event.event === 'start');
    const commands = starts.flatMap(({ argv }) => argv.filter(arg => ['rev-parse', 'diff', 'status', 'ls-files'].includes(arg)));
    assert.deepEqual(commands, expectedGitCommands);
    return JSON.parse(result.stdout);
  }
  const current = await impact('HEAD', ['rev-parse', 'status'], true);
  assert.deepEqual(current.modules, [{ name: 'api/orders', files: [stagedPath] }]);
  assert.deepEqual(await impact(git('rev-parse', 'HEAD'), ['rev-parse', 'status']), current);
  const modules = await impact(base, ['rev-parse', 'diff', 'status']);
  assert.deepEqual(modules.modules, [{ name: 'api/news', files: [newPath] }, { name: 'api/orders', files: [oldPath, stagedPath] }]);
  const byPath = await query('modules', '--path', 'SRC/ORDERS/nested/entry.js', '--path', newPath,
    '--path', '.bdd/42-run/REPORT.md', '--path', 'src/news/deep/entry.js', '--path', 'other.txt');
  assert.deepEqual(byPath.modules.map(m => m.name), ['api/news', 'api/orders']);
  assert.deepEqual(byPath.unmatched, ['other.txt', 'src/news/deep/entry.js']);
  const plan = await query('quality-plan', '--base', base, '--review-risk', 'MEDIUM', '--review-reason', 'reviewed callers', '--impact-complete', '--static-passed');
  assert.deepEqual(plan.paths, paths);
  assert.deepEqual(plan.selected.map(row => row.module), modules.modules.map(row => row.name));
  const intent = 'src/news/pending.js';
  fs.writeFileSync(path.join(repo, intent), 'draft');
  git('add', '-N', '--', intent);
  fs.unlinkSync(path.join(repo, intent));
  assert.deepEqual(await impact('HEAD', ['rev-parse', 'status', 'diff', 'diff', 'ls-files']), current);

  async function assertRangeError(ref) {
    const failed = await invokeCli(t, ['modules', '--repo', repo, '--base', ref]);
    assert.equal(failed.status, 2);
    assert.equal(failed.stdout, '');
    assert.ok(JSON.parse(failed.stderr).error.includes(ref + '...HEAD'));
  }
  const unrelated = git('-c', 'commit.gpgsign=false', 'commit-tree', 'HEAD^{tree}', '-m', 'unrelated root');
  await assertRangeError(unrelated);
  git('symbolic-ref', 'HEAD', 'refs/heads/unborn');
  await assertRangeError(base);
});

test('module impact skips the index when the resolved paths contain only BDD artifacts', t => {
  const repo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-empty-impact-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
  initModuleRepo(repo);
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'baseline');
  const dir = path.join(repo, '.bdd/modules/orders');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'MODULE.md'), '---\nprefix: OR\npaths:\n  - src/**\n---\n');
  let visits = 0, result;
  const list = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (...args) => { visits++; return list(...args); });
  t.mock.method(console, 'log', value => { result = JSON.parse(value); });
  const run = (...args) => modulesCommand(['--repo', repo, ...args]);
  for (const args of [['--path', '.\\.bdd\\run\\REPORT.md'], ['--base', 'HEAD']]) {
    assert.equal(run(...args), 0);
    assert.deepEqual(result, { repo, modules: [], unmatched: [] });
    assert.equal(visits, 0);
  }
  assert.equal(run('--base', 'HEAD', '--brief'), 0);
  assert.deepEqual(result, { repo, modules: [], unmatched: [] });
  assert.equal(visits, 0);
  for (const mode of ['--lint', '--next-id']) {
    assert.throws(() => run(mode, '--brief'), /--brief.*--base.*--path/);
  }
  assert.throws(() => run('--base', '', '--path', 'src/order.js'), /--base/);
  assert.throws(() => run('--path', 'src/order.js', '--path', ''), /--path/);
  for (const args of [['--lint'], ['--path', 'src/order.js']]) {
    assert.throws(() => run(...args, '--module', 'orders'), /--module.*--next-id/);
  }
  assert.throws(() => run('--base', 'missing-commit', '--path', '.bdd/artifact'));
  assert.equal(run('--path', '.bdd/run', '--path', './src/order.js', '--path', '.BDD/case'), 0);
  assert.deepEqual(result, { repo, modules: [{ name: 'orders', files: ['src/order.js'] }], unmatched: ['.BDD/case'] });
  assert.ok(visits > 0);
  const shared = path.join(repo, '.bdd/modules/shared');
  fs.mkdirSync(shared);
  fs.writeFileSync(path.join(shared, 'MODULE.md'), '---\nprefix: SH\npaths:\n  - src/shared.*\n---\n');
  fs.mkdirSync(path.join(repo, 'src'));
  fs.writeFileSync(path.join(repo, 'src', 'shared.js'), '');
  const paths = ['--path', 'src/shared.js', '--path', './src/shared.js', '--path', 'src/order.js',
    '--path', 'unknown.js', '--path', 'notes.md'];
  for (const args of [paths, ['--base', 'HEAD', ...paths]]) {
    assert.equal(run(...args, '--brief'), 0);
    assert.deepEqual(result, { repo, modules: [{ name: 'orders', fileCount: 2 }, { name: 'shared', fileCount: 1 }],
      unmatched: ['notes.md', 'unknown.js'] });
  }
});

test('grouped unmatched module paths round-trip base and explicit path queries in order', t => {
  const repo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-group-unmatched-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  initModuleRepo(repo);
  execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'baseline']);
  const mod = path.join(repo, '.bdd/modules/orders');
  fs.mkdirSync(mod, { recursive: true });
  fs.writeFileSync(path.join(mod, 'MODULE.md'), '---\nprefix: OR\npaths:\n  - src/**\n---');
  let output;
  t.mock.method(console, 'log', value => { output = JSON.parse(value); });
  const query = (...args) => {
    assert.equal(modulesCommand(['--repo', repo, ...args]), 0);
    return output;
  };
  assert.deepEqual(query('--base', 'HEAD', '--group-unmatched'), { repo, modules: [], unmatchedCount: 0, unmatchedGroups: [] });
  assert.deepEqual(query('--base', 'HEAD', '--count-unmatched'), { repo, modules: [], unmatchedCount: 0 });
  assert.throws(() => query('--lint', '--count-unmatched'), /--count-unmatched.*--base.*--path/);
  assert.throws(() => query('--base', 'HEAD', '--count-unmatched', '--group-unmatched'), /--count-unmatched.*--group-unmatched/);
  assert.throws(() => query('--lint', '--group-unmatched'), /--group-unmatched.*--base.*--path/);
  const directory = 'reports/歷史資料/十二月/';
  const files = ['a.txt', 'z.txt', 'archive/同名.txt', directory + '同名.txt', 'src/match.js',
    ...Array.from({ length: 32 }, (_, i) => directory + i + '.txt')];
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), '');
  }
  for (const options of [['--base', 'HEAD', '--brief'], files.flatMap(file => ['--path', file])]) {
    const flat = query(...options);
    const grouped = query(...options, '--group-unmatched');
    const counted = query(...options, '--count-unmatched');
    assert.deepEqual(counted, { repo, modules: flat.modules, unmatchedCount: flat.unmatched.length });
    assert.ok(JSON.stringify(counted).length < JSON.stringify(flat).length / 2);
    assert.deepEqual(grouped.modules, flat.modules);
    assert.equal(grouped.unmatched, undefined);
    assert.equal(grouped.unmatchedCount, files.length - 1);
    assert.deepEqual(grouped.unmatchedGroups.map(group => group.directory), ['', 'archive/', directory, '']);
    assert.deepEqual(grouped.unmatchedGroups.flatMap(({ directory, files }) =>
      files.map(file => directory + file)), flat.unmatched);
    assert.ok(Buffer.byteLength(JSON.stringify(grouped)) < Buffer.byteLength(JSON.stringify(flat)));
  }
});

test('module metadata reads a bounded prefix and preserves long UTF-8 headers', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-metadata-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const dir = path.join(repo, '.bdd', 'modules', 'shop');
  fs.mkdirSync(dir, { recursive: true });
  const manifest = path.join(dir, 'MODULE.md');
  const read = fs.readSync;
  let bytes = 0;
  t.mock.method(fs, 'readSync', (...args) => {
    const count = read(...args);
    bytes += count;
    return count;
  });
  fs.writeFileSync(manifest, '---\r\nprefix: SH\r\npaths:\r\n  - src/**\r\n---\r\n' + 'notes\n'.repeat(50000));
  assert.deepEqual(moduleIndex(repo).modules[0].paths, ['src/**']);
  assert.ok(bytes > 0 && bytes < 64 * 1024);
  const header = '---\nprefix: SH\npaths:\n  - ';
  const large = 'x'.repeat(8191 - Buffer.byteLength(header)) + '訂單/**';
  fs.writeFileSync(manifest, header + large + '\r\n---');
  assert.deepEqual(moduleIndex(repo).modules[0].paths, [large]);

  // Put CR and LF in separate reads after a complete second block of header data.
  const pathPrefix = '---\r\npaths:\r\n  - ';
  const split = 'a'.repeat(16383 - Buffer.byteLength(pathPrefix));
  bytes = 0;
  fs.writeFileSync(manifest, pathPrefix + split + '\r\nprefix: SH\r\n---\n' + 'notes\n'.repeat(50000));
  const result = moduleIndex(repo).modules[0];
  assert.equal(result.prefix, 'SH');
  assert.deepEqual(result.paths, [split]);
  assert.ok(bytes <= 3 * 8192);
  const sibling = path.join(repo, '.bdd', 'modules', 'other');
  fs.mkdirSync(sibling);
  fs.writeFileSync(path.join(sibling, 'MODULE.md'), '---\nprefix: OT\n---');
  const buffers = new Set();
  t.mock.method(fs, 'readSync', (fd, buffer, ...args) => {
    buffers.add(buffer);
    return read(fd, buffer, ...args);
  });
  assert.equal(moduleIndex(repo).modules.length, 2);
  assert.equal(buffers.size, 1);
  fs.writeFileSync(manifest, '---\nprefix: SH\nremoved:\n' +
    Array.from({ length: 4096 }, (_, i) => '  - SH-' + i + ' archived').join('\n') + '\npaths:\n  - src/**\n---\n');
  const projected = moduleIndex(repo, { pathsOnly: true }).modules.find(m => m.name === 'shop');
  assert.deepEqual(projected.paths, ['src/**']);
  assert.deepEqual(projected.removed, []);
  assert.equal(moduleIndex(repo, { manifestsOnly: true }).modules.find(m => m.name === 'shop').removed.length, 4096);
  fs.writeFileSync(manifest, '---\nremoved:\n  - SH-01\ninvalid syntax\npaths: src/**\n---\n');
  assert.match(moduleIndex(repo, { pathsOnly: true }).modules.find(m => m.name === 'shop').error, /第 4 行/);
  fs.writeFileSync(manifest, '---\nremoved: SH-09\nREMOVED: SH-04\npaths: src/**\n---\n');
  for (const pathsOnly of [true, false]) {
    assert.match(moduleIndex(repo, { pathsOnly }).modules.find(m => m.name === 'shop').error, /第 3 行.*removed/);
  }
  const invalid = Buffer.from([0xff]);
  fs.writeFileSync(manifest, Buffer.concat([Buffer.from('---\npaths: src/'), invalid, Buffer.from('\n---\n')]));
  assert.match(moduleIndex(repo).modules.find(m => m.name === 'shop').error, /UTF-8.*MODULE\.md/);
  fs.writeFileSync(manifest, Buffer.concat([Buffer.from('---\npaths: src/\uFFFD\n---\n'), invalid]));
  assert.deepEqual(moduleIndex(repo).modules.find(m => m.name === 'shop').paths, ['src/\uFFFD']);
});

test('next-id reads only the requested module and preserves removed and reserved IDs', t => {
  const repo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-next-id-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  initModuleRepo(repo);
  const root = path.join(repo, '.bdd', 'modules');
  const selected = path.join(root, 'API', 'Orders');
  const manifest = '---\nprefix: OR\nremoved:\n  - or-12\n---';
  for (const dir of [root, selected, path.join(selected, 'Nested'), path.join(root, 'Other', 'Orders')]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'module.MD'), manifest);
    fs.writeFileSync(path.join(dir, 'orders.feature'), dir === selected
      ? ['@OR-13 @#7', 'Scénario: valid', '  """text', '@OR-99', '  """', 'Given @OR-88',
        '  ```', '@OR-77', '  ```', '# @OR-66', ' @OR-15 unrelated', 'background: stray'].join('\r')
      : '@OR-02');
  }
  const reads = [], visits = [], output = [];
  const open = fs.openSync, list = fs.readdirSync;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (typeof file === 'string' && /module\.md$|\.feature$/i.test(file)) reads.push(file);
    return open(file, ...args);
  });
  const stats = t.mock.method(fs, 'statSync');
  const read = t.mock.method(fs, 'readSync');
  t.mock.method(fs, 'readdirSync', (dir, ...args) => { visits.push(dir); return list(dir, ...args); });
  t.mock.method(console, 'log', value => output.push(JSON.parse(value)));
  const run = name => modulesCommand(['--repo', repo, '--next-id', '--module', name]);
  assert.equal(run('api\\ORDERS'), 0);
  assert.deepEqual(output[0], { module: 'API/Orders', prefix: 'OR', next: 'OR-16' });
  assert.deepEqual(reads.map(file => path.relative(selected, file)), ['module.MD', 'orders.feature']);
  assert.ok(!stats.mock.calls.some(call => call.arguments[0] === root));
  assert.deepEqual(visits.map(dir => path.relative(root, dir)), ['', 'API', path.join('API', 'Orders')]);
  assert.equal(run('.'), 0);
  assert.deepEqual(output[1], { module: '.', prefix: 'OR', next: 'OR-13' });
  assert.throws(() => run('../Other/Orders'), /找不到模組/);
  fs.writeFileSync(path.join(selected, 'orders.feature'), 'Given step\r\n'.repeat(17000) +
    '  """\n@OR-999\n"""\n@OR-017 @noise\nScenario: tagged');
  read.mock.resetCalls();
  assert.equal(run('api/orders'), 0);
  assert.equal(output.at(-1).next, 'OR-18');
  assert.ok(read.mock.calls.filter(call => call.arguments[3] === 64 * 1024).length >= 4);
  for (const prefix of ['', 'or', 'ABCD']) {
    fs.writeFileSync(path.join(selected, 'module.MD'), manifest.replace('prefix: OR', 'prefix: ' + prefix));
    reads.length = 0;
    assert.throws(() => run('api/orders'), /前綴/);
    assert.deepEqual(reads.map(file => path.basename(file)), ['module.MD']);
  }
});

test('native module queries and quality plans share the same scenario index', async t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-module-cli-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', repo, ...args]);
  initModuleRepo(repo);
  const dir = path.join(repo, '.bdd/modules/api/shared/orders');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'MODULE.md'), [
    '---', 'prefix: OR', 'paths:', '  - src/**/訂單?.js', 'removed:', '  - OR-09 已移除', '---',
  ].join('\n'));
  const feature = path.join(dir, 'read.feature');
  fs.writeFileSync(feature, [
    '@OR', '功能：查詢', '@OR-01 @#8 @API', '場景：訂單', '@OR-02 @#1 @core @DB @UI',
    '場景大綱：core', '@OR-03 @#80 @UI', 'Scenario Outline: unrelated',
  ].join('\r\n'));
  git('add', '.');
  git('-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'baseline');
  async function checkStatus(code, command, ...args) {
    const result = await invokeCli(t, [command, '--repo', repo, ...args]);
    assert.equal(result.status, code, result.stderr);
    return result.stdout && JSON.parse(result.stdout);
  }
  const readme = path.join(repo, 'README.md');
  fs.writeFileSync(readme, 'documentation only');
  const fastCli = await checkStatus(0, 'quality-plan', '--base', 'HEAD', '--review-risk', 'LOW', '--review-reason', 'docs only', '--static-passed');
  assert.deepEqual([fastCli.level, fastCli.bddStatus, fastCli.selected], ['FAST', 'SKIPPED', []]);
  const hash = t.mock.method(crypto, 'createHash');
  syncBuiltinESMExports();
  try {
    const options = { repo, base: 'HEAD', 'review-reason': 'docs', 'review-risk': 'LOW', 'static-passed': true };
    const fast = buildQualityPlan(options);
    assert.equal(fast.level, 'FAST');
    assert.deepEqual(fast.selected, []);
    assert.equal(hash.mock.callCount(), 0);
    const full = buildQualityPlan({ ...options, full: true });
    assert.equal(full.level, 'FULL');
    assert.match(full.selected[0].sha256, /^[A-F\d]{64}$/);
    assert.equal(hash.mock.callCount(), 1);
  } finally {
    hash.mock.restore();
    syncBuiltinESMExports();
    fs.unlinkSync(readme);
  }
  const output = t.mock.method(console, 'log', () => {});
  function query(command, ...args) {
    output.mock.resetCalls();
    assert.equal(command(['--repo', repo, ...args]), 0);
    return JSON.parse(output.mock.calls[0].arguments[0]);
  }
  assert.deepEqual((await checkStatus(0, 'modules', '--lint')).problems, []);
  await checkStatus(2, 'modules');
  await checkStatus(2, 'modules', '--next-id', '--module', 'missing');
  assert.equal(query(modulesCommand, '--next-id', '--module', 'api/shared/orders').next, 'OR-10');
  const brief = query(modulesCommand, '--path', 'src/訂單1.js', '--path', 'new file', '--brief');
  assert.deepEqual(brief.modules, [{ name: 'api/shared/orders', fileCount: 1 }]);
  assert.deepEqual(brief.unmatched, ['new file']);
  fs.mkdirSync(path.join(repo, 'src'));
  fs.writeFileSync(path.join(repo, 'src/訂單1.js'), 'test');
  git('config', 'core.quotepath', 'true');
  assert.deepEqual(query(modulesCommand, '--base', 'HEAD').modules[0].files, ['src/訂單1.js']);
  const plan = (...extra) => query(qualityPlan, '--base', 'HEAD', '--review-risk', 'MEDIUM',
    '--review-reason', 'reviewed', '--static-passed', '--impact-complete', '--issue', '8', '--issue-scope', 'issue', ...extra);
  const targeted = plan();
  assert.equal(targeted.level, 'TARGETED');
  assert.deepEqual(targeted.selected[0].scenarios, [
    { line: 4, title: '訂單', tags: ['@OR-01', '@API'], ids: ['OR-01'], methods: ['API'] },
    { line: 6, title: 'core', tags: ['@OR-02', '@core', '@DB', '@UI'], ids: ['OR-02'], methods: ['DB', 'UI'] },
  ]);
  assert.doesNotMatch(JSON.stringify(targeted.selected), /@#\d+/);
  const original = fs.readFileSync(feature, 'utf8');
  fs.appendFileSync(feature, '\n@OR-04 @P2 @UI流程 @UI @樣式驗證\n場景：檢查字級');
  assert.deepEqual(plan().selected[0].scenarios.flatMap(s => s.ids), ['OR-01', 'OR-02', 'OR-04']);
  fs.writeFileSync(feature, original);
  assert.equal(plan('--full').selected[0].scenarios.length, 3);
  const normal = (risk, options = {}) => buildQualityPlan({ repo, base: 'HEAD', 'review-reason': 'reviewed',
    'static-passed': true, 'impact-complete': true, 'review-risk': risk, ...options });
  assert.equal(normal('MEDIUM').level, 'TARGETED');
  assert.equal(normal('MEDIUM', { issue: '99', 'issue-scope': 'issue' }).selected[0].scenarios.length, 3);
  assert.equal(normal('HIGH').level, 'FULL');
  const config = path.join(repo, '.bdd/config.json');
  fs.writeFileSync(config, '{}');
  assert.equal(normal('MEDIUM').level, 'FULL');
  fs.unlinkSync(config);
  fs.appendFileSync(feature, '\n# Reviewed the changed order handler and existing feature');
  const sharedPlan = plan();
  assert.equal(sharedPlan.level, 'TARGETED');
  assert.deepEqual(sharedPlan.selected[0].scenarios.flatMap(s => s.ids), ['OR-01', 'OR-02']);
  fs.appendFileSync(feature, '\n@OR-09 @#8 @API\n場景：已移除');
  assert.deepEqual((await checkStatus(1, 'modules', '--lint')).problems.map(p => p.rule), ['reused-id']);
  assert.equal(plan().bddStatus, 'BLOCKED');
  await checkStatus(2, 'modules', '--lint', '--next-id');
  await checkStatus(1, 'quality-plan', '--base', 'HEAD');
  const emptyModule = path.join(repo, '.bdd/modules/empty');
  fs.mkdirSync(emptyModule);
  fs.writeFileSync(path.join(emptyModule, 'MODULE.md'), '---\nprefix: MT\npaths:\n  - other/**\n---\n');
  assert.equal(query(modulesCommand, '--next-id', '--module', 'empty').next, 'MT-01');
});

test('stored preview exposes the exact reviewed path scope independently of feature rows', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-preview-paths-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'preview.json');
  const header = { bddStatus: 'BLOCKED', staticPassed: false };
  const log = t.mock.method(console, 'log', () => {});
  const run = paths => {
    const bytes = JSON.stringify({ ...header, selected: [], lint: [], unmatched: [], paths });
    fs.writeFileSync(file, bytes);
    qualityPlan(['--read-preview', file, '--sha256', createHash('sha256').update(bytes).digest('hex'), '--section', 'paths']);
  };
  for (const paths of [[], ['退貨/A B.ts', 'old.ts', 'rename.ts', 'old.ts', ' ']]) {
    run(paths);
    assert.deepEqual(JSON.parse(log.mock.calls.at(-1).arguments[0]), { ...header, paths });
  }
  for (const invalid of [undefined, null, 'file', [''], [1]]) assert.throws(() => run(invalid), /paths/);
});

test('mixed preview selects Feature scenarios and engineering sources in one verified read', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-mixed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'plan.json');
  const selected = ['a', 'b'].map(feature => ({ feature, scenarios: [{ ids: ['A-1'] }, { ids: ['B-2'] }] }));
  const bytes = JSON.stringify({ selected, bddStatus: 'BLOCKED', staticPassed: false, lint: [], unmatched: ['src/a.js'],
    paths: ['a','b'], scenarioImpact: ['source'], blockers: ['stop'], engineeringChecks: [{ id: 'E1' }, { id: 'E2' }] });
  fs.writeFileSync(file, bytes);
  const args = ['--read-preview', file, '--sha256', createHash('sha256').update(bytes).digest('hex'),
    '--feature', 'b', '--scenario', 'B-2', '--section', 'engineering-checks', '--check', 'E2'];
  const reads = t.mock.method(fs, 'readFileSync');
  const log = t.mock.method(console, 'log', () => {});
  qualityPlan([...args, '--feature', 'a', '--scenario', 'A-1', '--section', 'blockers']);
  assert.equal(reads.mock.callCount(), 1);
  const got = JSON.parse(log.mock.calls[0].arguments[0]);
  assert.deepEqual(got.selected, [{ feature: 'b', scenarios: [selected[1].scenarios[1]] },
    { feature: 'a', scenarios: [selected[0].scenarios[0]] }]);
  assert.deepEqual(got.engineeringChecks, [{ id: 'E2' }]);
  assert.deepEqual(got.blockers, ['stop']);
  assert.equal(got.bddStatus, 'BLOCKED');
  qualityPlan(args);
  assert.equal(JSON.parse(log.mock.calls[1].arguments[0]).selected.length, 1);
  const scope = args.slice(0, -4);
  qualityPlan([...scope, '--section', 'blockers', '--section', 'paths', '--section', 'mappings',
    '--section', 'unmatched', '--group-unmatched', '--compact']);
  const mixed = JSON.parse(log.mock.calls[2].arguments[0]);
  assert.equal(reads.mock.callCount(), 3);
  assert.equal(mixed.selected.length, 1);
  assert.equal(mixed.unmatchedCount, 1);
  assert.deepEqual(mixed.paths, ['a','b']);
  assert.deepEqual(mixed.scenarioImpact, ['source']);
  assert.deepEqual(mixed.blockers, ['stop']);
  assert.ok(!('engineeringChecks' in mixed));
  assert.throws(() => qualityPlan([...scope, '--group-unmatched']), /group-unmatched/);
    assert.throws(() => qualityPlan([...args, '--check', 'absent']), /absent/);
  assert.throws(() => qualityPlan([...args, '--scenario', 'X-1']), /X-1/);
  assert.equal(log.mock.callCount(), 3);
});

test('preview counts remain plan-wide with a selected Feature and diagnostics', t => {
  const data = { selected: [{feature:'a',scenarios:[{ids:['A']},{ids:['B']}],requiresFullFeature:true,unindexedScenarios:[{}]}],
    paths:['p'], lint:[], blockers:['stop'], unmatched:[], staticPassed:false, bddStatus:'BLOCKED' };
  const reads = t.mock.method(fs,'readFileSync',()=>Buffer.from(JSON.stringify(data)));
  const log = t.mock.method(console,'log',()=>{});
  const read = (...args) => qualityPlan(['--read-preview','x','--sha256',createHash('sha256').update(JSON.stringify(data)).digest('hex'),'--section','counts',...args]);
  read();
  const header = JSON.parse(log.mock.calls[0].arguments[0]);
  assert.deepEqual(header, {bddStatus:'BLOCKED',staticPassed:false,counts:{features:1,indexedScenarios:2,unindexedScenarios:1,
    requiresFullFeature:1,engineeringChecks:0,paths:1,lint:0,blockers:1,unmatched:0}});
  read('--feature','a','--section','blockers');
  assert.deepEqual(JSON.parse(log.mock.calls[1].arguments[0]).counts,header.counts);
  assert.equal(reads.mock.callCount(),2);
  read('--section','features','--section','requires-full-feature');
  assert.deepEqual(JSON.parse(log.mock.calls[2].arguments[0]),{...header,features:['a'],requiresFullFeature:['a']});
  read('--section','requires-full-feature');
  assert.deepEqual(JSON.parse(log.mock.calls[3].arguments[0]),{...header,requiresFullFeature:['a']});
  data.selected[0].feature = '';
  assert.throws(()=>read(),/Feature/);
  data.selected[0].feature = 'a';
  data.selected[0].scenarios = null;
  assert.throws(()=>read(),/計數來源/);
});

test('preview rejects duplicate receipt options before reading even when identical', t => {
  const read = t.mock.method(fs,'readFileSync',()=>assert.fail());
  for (const key of ['read-preview','sha256']) assert.throws(()=>qualityPlan(['--'+key,'x','--'+key+'=x']),/不可重複/);
  assert.equal(read.mock.callCount(),0);
});

test('preview counts scan beyond matches while standalone reads stop early', t => {
  const rows = [{feature:'a',scenarios:[{ids:['A']}]},{feature:'a',scenarios:[]},{feature:'z',scenarios:[]}];
  t.mock.method(fs,'readFileSync',()=>Buffer.from(bytes));
  const log=t.mock.method(console,'log',()=>{});
  let bytes;
  const query=(...extra)=>{
    bytes=JSON.stringify({selected:rows,bddStatus:'PENDING',staticPassed:true,lint:[],unmatched:[]});
    return qualityPlan(['--read-preview','p','--sha256',createHash('sha256').update(bytes).digest('hex'),
      '--feature','a','--scenario','A',...extra]);
  };
  query('--section','counts');
  const page=JSON.parse(log.mock.calls[0].arguments[0]);
  assert.equal(page.counts.features,3);
  assert.equal(page.selected[0].scenarios.length,1);
  rows[2].scenarios=null;
  assert.equal(query(),0);
  assert.throws(()=>query('--section','counts'),/計數來源/);
  assert.equal(log.mock.callCount(),2);
});

test('preview feature counts give dispatch sizes without leaking scenario text', t => {
  const secret = 'not-in-inventory';
  const data = {selected:[{feature:'b',scenarios:[{title:secret}],unindexedScenarios:[{}],requiresFullFeature:true},
    {feature:'a',scenarios:[]}],lint:[],unmatched:[],staticPassed:true,bddStatus:'BLOCKED',blockers:['hold']};
  const bytes = Buffer.from(JSON.stringify(data));
  const reads=t.mock.method(fs,'readFileSync',()=>bytes);
  const log=t.mock.method(console,'log',()=>{});
  qualityPlan(['--read-preview','p','--sha256',createHash('sha256').update(bytes).digest('hex'),'--section','feature-counts']);
  const out=log.mock.calls[0].arguments[0];
  assert.ok(!out.includes(secret));
  const result=JSON.parse(out);
  assert.deepEqual(result.featureCounts,[{feature:'b',indexed:1,unindexed:1,requiresFullFeature:true},{feature:'a',indexed:0,unindexed:0}]);
  assert.equal(result.bddStatus,'BLOCKED');
  assert.equal(result.counts.blockers,1);
  assert.equal(reads.mock.callCount(),1);
});

test('preview binds expected revision independently of a correct digest', t => {
  const data={selected:[],staticPassed:true,bddStatus:'PENDING',lint:[],unmatched:[]};
  const reads=t.mock.method(fs,'readFileSync',()=>Buffer.from(JSON.stringify(data)));
  const log=t.mock.method(console,'log',()=>{});
  const read=head=>qualityPlan(['--read-preview','p','--sha256',createHash('sha256').update(JSON.stringify(data)).digest('hex'),
    '--expect-head',head,'--section','counts']);
  for(const key of ['expect-head','preview-output','output','run-id','previous-verification','engineering-checks']) {
    assert.throws(()=>qualityPlan(['--'+key,'a','--'+key+'=b']),/不可重複/);
  }
  assert.throws(()=>read('abc'),/完整/);
  assert.equal(reads.mock.callCount(),0);
  assert.throws(()=>read('a'.repeat(40)),/HEAD/);
  for (const length of [40,64]) {
    data.head='a'.repeat(length);
    assert.throws(()=>read('b'.repeat(length)),/HEAD/);
    assert.equal(read(data.head.toUpperCase()),0);
  }
  assert.equal(log.mock.callCount(),2);
});


test('D5 module repos preserve prewritten files and disable implicit commit signing', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-module-copy-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true, maxRetries: 3 }));
  fs.writeFileSync(path.join(repo, 'existing'), 'keep');
  initModuleRepo(repo);
  assert.equal(fs.readFileSync(path.join(repo, 'existing'), 'utf8'), 'keep');
  const config = execFileSync('git', ['-C', repo, 'config', '--local', '--list'], { encoding: 'utf8' });
  for (const line of ['commit.gpgsign=false', 'maintenance.auto=false', 'core.autocrlf=false', 'user.name=Fixture']) {
    assert.ok(config.split(/\r?\n/).includes(line));
  }
});
