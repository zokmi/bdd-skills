import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { snapshotFixture } from './fixture-snapshot.mjs';
import { captureApprovedRevision } from '../scripts/lib/approved-revision.mjs';
import { checkoutMetadata, dirtyPaths } from '../scripts/lib/verification-git.mjs';
import { captureWorktreeSnapshot, pinWorktreeSnapshot, previousWorktreeChanges } from '../scripts/lib/worktree-snapshot.mjs';
import { fixture as verificationFixture, localVerification } from './verification-fixture.mjs';

let seed;
const removeDirectory = dir => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });


function runGit(repo, ...args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-approved-revision-'));
  t.after(() => removeDirectory(root));
  const repo = path.join(root, 'repo');
  if (seed) seed.restore(repo);
  else {
    fs.mkdirSync(repo);
    const source = repo;
    runGit(source, 'init', '-q', '--template=');
    // A detached maintenance task can remove objects/maintenance.lock mid-copy.
    fs.appendFileSync(path.join(source, '.git/config'), [
      '[maintenance]', '\tauto = false',
      '[user]', '\tname = Fixture', '\temail = bdd@example.invalid',
      '[commit]', '\tgpgsign = false', '[core]', '\tautocrlf = false', '',
    ].join('\n'));
    fs.writeFileSync(path.join(source, '.gitignore'), '/.bdd/output/\n');
    fs.writeFileSync(path.join(source, 'source'), 'committed');
    runGit(source, 'add', '.');
    runGit(source, 'commit', '-qm', 'initial revision');
    seed = { restore: snapshotFixture(repo), head: runGit(repo, 'rev-parse', 'HEAD') };
  }
  const git = (...args) => runGit(repo, ...args);
  const write = (name, data) => fs.writeFileSync(path.join(repo, name), data);
  return { repo, git, write, head: seed.head, capture: () => captureApprovedRevision(repo) };
}

test('captures HEAD and ignores generated output without refreshing the Git index', t => {
  const { repo, git, write, capture, head } = fixture(t);
  fs.mkdirSync(path.join(repo, '.bdd/output'), { recursive: true });
  write('.bdd/output/report.json', 'first');
  const index = path.join(repo, '.git/index');
  const stamp = fs.statSync(index, { bigint: true }).mtimeNs;
  assert.deepEqual(capture(), { head, dirtySha256: null });
  write('.bdd/output/report.json', 'second');
  assert.deepEqual(capture(), { head, dirtySha256: null });
  assert.equal(fs.statSync(index, { bigint: true }).mtimeNs, stamp);
  git('commit', '--allow-empty', '-qm', 'next');
  assert.deepEqual(capture(), { head: git('rev-parse', 'HEAD'), dirtySha256: null });
  assert.throws(() => captureApprovedRevision(path.join(repo, '.bdd')), /root/i);
});

test('a verification snapshot uses staged modes and the current worktree bytes when Git emulates them', t => {
  const { repo, git, write, head } = fixture(t);
  const record = path.join(repo, '.git', 'verification.json');
  git('config', 'core.fileMode', 'false');
  git('config', 'core.symlinks', 'false');
  git('update-index', '--chmod=+x', '--', 'source');
  write('source', 'current executable');
  const capture = () => captureWorktreeSnapshot(repo, head, record).tree;
  const executable = capture();
  assert.match(git('ls-tree', executable, '--', 'source'), /^100755 blob /);
  assert.equal(git('show', executable + ':source'), 'current executable');
  const oid = git('rev-parse', 'HEAD:source');
  git('update-index', '--cacheinfo', '120000,' + oid + ',source');
  write('source', 'destination.txt');
  const link = capture();
  assert.match(git('ls-tree', link, '--', 'source'), /^120000 blob /);
  assert.equal(git('show', link + ':source'), 'destination.txt');
  assert.equal(git('rev-parse', ':source'), oid);
  const inspect = fs.lstatSync, source = path.join(fs.realpathSync.native(repo), 'source');
  let samples = 0;
  t.mock.method(fs, 'lstatSync', function (file, ...args) {
    if (file === source && ++samples === 2) write('source', 'changed target after staging');
    return inspect(file, ...args);
  });
  assert.throws(capture, /工作樹在快照擷取期間變更/);
  assert.equal(samples, 2);
});

test('index flags introduced during worktree capture cannot hide an untested product file', t => {
  const { repo, git, write } = fixture(t);
  write('hidden-source', 'initial');
  git('add', '--', 'hidden-source');
  git('commit', '-qm', 'additional tracked file');
  const head = git('rev-parse', 'HEAD');
  const file = path.join(repo, '.git', 'verification.json');
  const getStat = fs.statSync, realIndex = path.join(fs.realpathSync.native(repo), '.git', 'index');
  let reads = 0, folded = 0, visibleNamesCopied = 0;
  const slice = String.prototype.slice;
  t.mock.method(String.prototype, 'slice', function (...args) {
    const result = slice.apply(this, args);
    if (result === 'hidden-source' && String(this).includes('H hidden-source\0')) visibleNamesCopied++;
    return result;
  });
  const lower = String.prototype.toLowerCase;
  t.mock.method(String.prototype, 'toLowerCase', function() {
    if (String(this) === 'hidden-source') folded++;
    return lower.call(this);
  });
  t.mock.method(fs, 'statSync', function(name, ...args) {
    if (name === realIndex && ++reads === 2) {
      git('update-index', '--skip-worktree', '--', 'hidden-source');
      write('hidden-source', 'unrecorded');
    }
    return getStat.call(this, name, ...args);
  });
  assert.throws(() => captureWorktreeSnapshot(repo, head, file), /工作樹在快照擷取期間變更/);
  assert.equal(reads, 2);
  assert.equal(folded, 0, 'ordinary product paths in the Git index need no lowercase copy');
  assert.equal(visibleNamesCopied, 0, 'ordinary visible product paths need no separate index pathname');
});

test('snapshots infer the issue from the output inside the checkout', t => {
  const { repo, git } = fixture(t);
  const root = path.join(repo, '.bdd', '999-parent', 'nested-repo');
  fs.mkdirSync(root, { recursive: true });
  fs.cpSync(path.join(repo, '.git'), path.join(root, '.git'), { recursive: true });
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const parentAlias = path.join(repo, '.bdd', '999-alias');
  fs.symlinkSync(path.dirname(root), parentAlias, linkType);
  const namedRoot = path.join(parentAlias, 'nested-repo');
  const checkout = fs.realpathSync.native(root), head = git('rev-parse', 'HEAD');
  const resolve = t.mock.method(fs.realpathSync, 'native');
  for (const [dir, expected] of [['results/deep/batch/output', null], ['.bdd/42-orders', '42']]) {
    const output = path.join(namedRoot, dir);
    fs.mkdirSync(output, { recursive: true });
    const snapshot = captureWorktreeSnapshot(checkout, head, path.join(output, 'verification.json'));
    assert.equal(snapshot.issue, expected);
    assert.equal(snapshot.outputDir, dir);
    if (!expected) assert.deepEqual(resolve.mock.calls.map(call => call.arguments[0]).filter(file => file.startsWith(namedRoot)),
      [output, namedRoot]);
  }
  const target = path.join(root, '.bdd', '42-orders'), alias = path.join(namedRoot, '.bdd', '77-alias');
  fs.symlinkSync(target, alias, linkType);
  assert.throws(() => captureWorktreeSnapshot(checkout, head, path.join(alias, 'verification.json')), /單號不同/);
  const external = path.join(repo, '.bdd', '88-external');
  fs.mkdirSync(external);
  const snapshot = captureWorktreeSnapshot(checkout, head, path.join(external, 'verification.json'));
  assert.equal(snapshot.issue, '88');
  assert.equal(snapshot.outputDir, null);
});

test('snapshot refs survive a checkout where the ref lock path exceeds 260 characters', t => {
  const { repo, head } = fixture(t);
  const deep = repo.padEnd(174, 'x');
  if (repo !== deep) fs.renameSync(repo, deep);
  runGit(deep, 'config', 'core.longpaths', 'false');
  const file = path.join(deep, '.git', 'verification.json');
  const worktreeSnapshot = captureWorktreeSnapshot(deep, head, file);
  assert.ok(path.join(deep, '.git', worktreeSnapshot.ref + '.lock').length > 260);
  pinWorktreeSnapshot(deep, worktreeSnapshot);
  fs.writeFileSync(file, JSON.stringify({ rounds: [{ head, repo: { url: '' }, worktreeSnapshot }] }));
  fs.writeFileSync(path.join(deep, 'source'), 'edited');
  assert.deepEqual(previousWorktreeChanges(deep, head, file).paths, ['source']);
  assert.equal(runGit(deep, 'config', '--local', 'core.longpaths'), 'false');
});

test('previous batch snapshots bind the exact remote path and preserve invalid input bytes', async t => {
  const { repo, git, base, output } = verificationFixture(t);
  const alias = path.join(output, '.bdd', '999-checkout');
  fs.mkdirSync(path.dirname(alias));
  fs.symlinkSync(repo, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const directory = path.join(alias, 'results');
  fs.mkdirSync(directory);
  const file = path.join(directory, 'verification.json');
  git('remote', 'add', 'origin', 'https://EXAMPLE.invalid/Team/Repo.git');
  await localVerification(t, repo, directory)(0, '--record', '--base', base);
  git('remote', 'set-url', 'origin', 'https://example.invalid/Team/Repo');
  assert.deepEqual(previousWorktreeChanges(repo, base, file).paths, []);
  git('remote', 'set-url', 'origin', 'https://example.invalid/team/Repo');
  assert.throws(() => previousWorktreeChanges(repo, base, file), /Git 儲存庫/);
  git('remote', 'set-url', 'origin', 'https://example.invalid/Team/Repo');
  const old = fs.readFileSync(file);
  const prior = JSON.parse(old);
  const trace = path.join(output, 'malformed-trace');
  const previousTrace = process.env.GIT_TRACE2_EVENT;
  try {
    process.env.GIT_TRACE2_EVENT = trace;
    const malformed = structuredClone(prior);
    malformed.rounds[0].worktreeSnapshot.tree = [malformed.rounds[0].worktreeSnapshot.tree];
    fs.writeFileSync(file, JSON.stringify(malformed));
    assert.throws(() => previousWorktreeChanges(repo, base, file), /有效的工作樹快照/);
    prior.rounds[0].repo.url = null;
    fs.writeFileSync(file, JSON.stringify(prior));
    assert.throws(() => previousWorktreeChanges(repo, base, file), /Git 儲存庫/);
    assert.equal(fs.existsSync(trace), false);
  } finally {
    if (previousTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = previousTrace;
  }
  const corrupt = Buffer.concat([Buffer.from('{"unused":"'), Buffer.from([0xff]), Buffer.from('",'), old.subarray(1)]);
  fs.writeFileSync(file, corrupt);
  assert.throws(() => previousWorktreeChanges(repo, base, file), /utf-8/i);
});

test('a newly staged report reuses the HEAD tree without a private index', async t => {
  const { repo, git, output } = verificationFixture(t);
  fs.mkdirSync(path.join(repo, '.bdd', 'reports'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.bdd', 'reports', 'REPORT.md'), 'current report');
  git('add', '-f', '.bdd/reports/REPORT.md');
  const trace = path.join(output, 'snapshot.ndjson');
  const round = await localVerification(t, repo, output, trace)(0, '--record', '--base', 'HEAD');
  assert.equal(round.worktreeSnapshot.tree, git('rev-parse', 'HEAD^{tree}'));
  const commands = fs.readFileSync(trace, 'utf8').trim().split(/\r?\n/).map(JSON.parse)
    .filter(row => row.event === 'start').map(row => row.argv);
  assert.ok(!commands.some(argv => argv.includes('read-tree') || argv.includes('write-tree')));
});

test('a clean verification record samples raw status twice and pins only after the final checkout check', async t => {
  const { repo, output, git } = verificationFixture(t);
  fs.writeFileSync(path.join(repo, 'story.feature'), 'Feature: Story\n@ST-01\nScenario: Saved\n');
  git('add', 'story.feature');
  git('commit', '-qm', 'story');
  const trace = path.join(output, 'capture.ndjson');
  const result = await localVerification(t, repo, output, trace)(0, '--record', '--brief', '--capture-revision',
    '--base', 'HEAD', '--changed-scenarios', 'story.feature', '--passed', '1');
  assert.equal(result.dirtySha256, null);
  const [round] = JSON.parse(fs.readFileSync(result.verificationPath, 'utf8')).rounds;
  const [head, snapshot, tree] = git('rev-parse', 'HEAD', round.worktreeSnapshot.ref, 'HEAD^{tree}').split(/\r?\n/);
  assert.deepEqual(round.revision, { head, dirtySha256: null });
  assert.equal(snapshot, tree);

  const calls = fs.readFileSync(trace, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line))
    .filter(event => event.event === 'start').map(event => event.argv);
  const statuses = calls.flatMap((args, i) => args.includes('--porcelain=v2') ? [i] : []);
  assert.equal(statuses.length, 2, JSON.stringify(calls));
  const checkout = calls.findIndex(args => args.includes('--show-prefix') && args.includes('HEAD'));
  const files = calls.findIndex(args => args.includes('ls-files'));
  const pin = calls.findIndex(args => args.includes('update-ref'));
  assert.ok(statuses[0] < files && files < checkout && checkout < statuses[1] && statuses[1] < pin);
});

test('untracked BDD reports remain part of approval even when the product tree is clean', t => {
  const { repo, write, capture } = fixture(t);
  const dir = path.join(repo, '.bdd', 'run');
  fs.mkdirSync(dir, { recursive: true });
  const checkout = () => checkoutMetadata(repo, { forWorktreeSnapshot: true });
  const snapshot = (start, approval) => captureWorktreeSnapshot(repo, start.head,
    path.join(dir, 'verification.json'), undefined, start, approval);
  const clean = checkout();
  const approved = capture();
  write('.bdd/run/report', 'first');
  assert.throws(() => snapshot(clean, approved), /受測版本在工作樹快照擷取期間變更/);

  const dirty = checkout();
  const withReport = capture();
  assert.match(withReport.dirtySha256, /^[0-9a-f]{64}$/);
  assert.equal(snapshot(dirty, withReport).tree, clean.tree);
  write('.bdd/run/report', 'other');
  assert.throws(() => snapshot(dirty, withReport), /受測版本在工作樹快照擷取期間變更/);
});

test('hashes untracked, staged and unstaged bytes even with identical names and status codes', t => {
  const { repo, git, write, capture } = fixture(t);
  const untracked = process.platform === 'win32' ? '[新 檔].bin' : 'line\n[新 檔].bin';
  write(untracked, Buffer.from([0x00, 0xfd]));
  const first = capture().dirtySha256;
  assert.match(first, /^[0-9a-f]{64}$/);
  write(untracked, Buffer.from([0x00, 0xfe]));
  assert.notEqual(capture().dirtySha256, first);
  write(untracked, Buffer.from([0x00, 0xfd]));
  assert.equal(capture().dirtySha256, first);
  if (process.platform !== 'win32') {
    fs.chmodSync(path.join(repo, untracked), 0o755);
    assert.notEqual(capture().dirtySha256, first);
    const link = path.join(repo, 'link');
    fs.symlinkSync('first-dangling-target', link);
    const withLink = capture().dirtySha256;
    fs.unlinkSync(link);
    fs.symlinkSync('second-dangling-target', link);
    assert.notEqual(capture().dirtySha256, withLink);
    fs.unlinkSync(link);
  }
  fs.unlinkSync(path.join(repo, untracked));
  write('source', 'staged one');
  git('add', 'source');
  write('source', 'committed');
  const stagedOne = capture().dirtySha256;
  assert.match(stagedOne, /^[0-9a-f]{64}$/);
  write('source', 'staged two');
  git('add', 'source');
  write('source', 'committed');
  assert.notEqual(capture().dirtySha256, stagedOne);
  write('source', 'working 1');
  const changed = capture().dirtySha256;
  write('source', 'working 2');
  assert.notEqual(capture().dirtySha256, changed);
  fs.unlinkSync(path.join(repo, 'source'));
  assert.match(capture().dirtySha256, /^[0-9a-f]{64}$/);
  git('restore', '--staged', '--worktree', 'source');
  assert.equal(capture().dirtySha256, null);
});

test('captures a large dirty file in bounded sequential reads, including the last byte', t => {
  const { repo, write, capture } = fixture(t);
  const size = 8 * 1024 * 1024 + 1;
  const file = path.join(repo, 'large.bin');
  write('large.bin', '');
  fs.truncateSync(file, size);
  const reads = t.mock.method(fs, 'readSync');
  const first = capture().dirtySha256;
  assert.equal(reads.mock.callCount(), 9, 'read each chunk once including the one-byte tail');
  assert.ok(reads.mock.calls.every(call => call.arguments[3] <= 1024 * 1024));
  const fd = fs.openSync(file, 'r+');
  try { fs.writeSync(fd, Buffer.from([1]), 0, 1, size - 1); }
  finally { fs.closeSync(fd); }
  assert.notEqual(capture().dirtySha256, first);
});

test('dirty snapshots read each small file once and detect truncation during capture', t => {
  const { repo, write, capture } = fixture(t);
  write('first', 'one');
  write('second', 'two');
  write('empty', '');
  const read = fs.readSync;
  let calls = 0;
  const reads = t.mock.method(fs, 'readSync', function (...args) {
    calls++;
    return read.apply(this, args);
  });
  assert.match(capture().dirtySha256, /^[0-9a-f]{64}$/);
  assert.equal(calls, 3, 'one read per nonempty file and a probe for the reported empty file');
  let truncated = false;
  reads.mock.mockImplementation(function (...args) {
    const count = read.apply(this, args);
    if (!truncated && count && args[1].subarray(0, count).toString() === 'one') {
      truncated = true;
      fs.truncateSync(path.join(repo, 'first'), 0);
    }
    return count;
  });
  assert.throws(capture, /changed while capturing/);
  assert.equal(truncated, true);
});

test('approval hashes hard-linked siblings once and rechecks their shared directory', t => {
  const { repo, capture } = fixture(t);
  const folder = path.join(repo, 'siblings');
  fs.mkdirSync(folder);
  const first = path.join(folder, '0');
  fs.writeFileSync(first, 'shared');
  for (let i = 1; i < 8; i++) fs.linkSync(first, path.join(folder, String(i)));
  const physical = fs.realpathSync.native(folder);
  const resolve = t.mock.method(fs.realpathSync, 'native');
  const read = t.mock.method(fs, 'readSync');
  const before = capture();
  assert.equal(read.mock.callCount(), 1);
  assert.equal(resolve.mock.calls.filter(call => call.arguments[0] === physical).length, 2);
  const ino = fs.lstatSync(first, { bigint: true }).ino;
  const nominal = ['lstatSync', 'fstatSync'].map(method => {
    const inspect = fs[method];
    return t.mock.method(fs, method, function (...args) {
      const stat = inspect.apply(this, args);
      if (stat.ino === ino) stat.ino = 0n;
      return stat;
    });
  });
  read.mock.resetCalls();
  assert.deepEqual(capture(), before);
  assert.equal(read.mock.callCount(), 8);
  nominal.forEach(mock => mock.mock.restore());
  const last = path.join(folder, '7');
  fs.unlinkSync(last);
  fs.copyFileSync(first, last);
  assert.deepEqual(capture(), before);
  fs.writeFileSync(last, 'independent');
  assert.notEqual(capture().dirtySha256, before.dirtySha256);
  const alias = path.join(physical, '1'), inspect = fs.lstatSync;
  let samples = 0;
  t.mock.method(fs, 'lstatSync', function (file, options) {
    if (file === alias && ++samples === 2) {
      fs.unlinkSync(file);
      fs.copyFileSync(first, file);
    }
    return inspect(file, options);
  });
  assert.throws(capture, /changed while capturing/);
});

test('scoped index flag scans keep hidden descendants when a directory becomes an untracked file', t => {
  const { repo, git, write } = fixture(t);
  fs.mkdirSync(path.join(repo, '.bdd/output'), { recursive: true });
  write('.bdd/output/ignored', 'output');
  write('untracked', 'new');
  const folder = path.join(repo, 'replaced');
  fs.mkdirSync(folder);
  write('replaced/selected', 'tracked');
  git('add', 'replaced/selected');
  git('commit', '-qm', 'selected descendant');
  git('update-index', '--skip-worktree', 'replaced/selected');
  git('update-index', '--assume-unchanged', 'source');
  fs.unlinkSync(path.join(folder, 'selected'));
  fs.rmdirSync(folder);
  write('replaced', 'new file');
  const hidden = new Set(), unindexed = ['.bdd/output/ignored', 'untracked'];
  assert.deepEqual(dirtyPaths(repo, unindexed, hidden).sort(), unindexed);
  const splits = t.mock.method(String.prototype, 'split');
  assert.deepEqual(dirtyPaths(repo, ['.gitignore', 'source', 'untracked'], hidden), ['untracked']);
  assert.ok(!splits.mock.calls.some(call => call.arguments[0] === '\0' && String(call.this).includes('h source\0')));
  assert.deepEqual([...hidden], ['source']);
  dirtyPaths(repo, ['replaced'], hidden);
  assert.ok(hidden.has('replaced/selected'));
});

test('dirty snapshots hash actual contents when the filesystem reports a nominal size', t => {
  const { repo, write, capture } = fixture(t);
  const file = path.join(repo, 'virtual');
  const data = Buffer.alloc(64 * 1024 + 17, 0x51);
  write('virtual', data);
  const original = capture();
  const actual = fs.lstatSync(file, { bigint: true });
  let reported = 0n;
  for (const method of ['lstatSync', 'fstatSync']) {
    const inspect = fs[method];
    t.mock.method(fs, method, function (...args) {
      const stat = inspect.apply(this, args);
      if (stat.dev === actual.dev && stat.ino === actual.ino) stat.size = reported;
      return stat;
    });
  }
  assert.deepEqual(capture(), original);
  reported = 1n;
  assert.deepEqual(capture(), original);
  reported = BigInt(data.length + 4096);
  assert.deepEqual(capture(), original);
  reported = 0n;
  data[data.length - 1]++;
  write('virtual', data);
  assert.notEqual(capture().dirtySha256, original.dirtySha256);
});

test('binds the checked-out submodule revision and its actual dirty content', t => {
  const { repo, git, write, capture } = fixture(t);
  seed.restore(path.join(repo, 'nested'));
  write('.gitmodules', '[submodule "nested"]\n\tpath = nested\n\turl = ./nested\n');
  git('add', '.gitmodules', 'nested');
  git('commit', '-qm', 'submodule');
  git('config', 'submodule.nested.ignore', 'all');
  assert.equal(capture().dirtySha256, null);
  const draft = path.join(repo, 'nested', 'draft');
  fs.writeFileSync(draft, 'uncommitted');
  const first = capture().dirtySha256;
  assert.match(first, /^[0-9a-f]{64}$/);
  const linked = path.join(repo, 'linked-draft');
  fs.linkSync(draft, linked);
  const reads = t.mock.method(fs, 'readSync');
  capture();
  assert.equal(reads.mock.callCount(), 1, 'the parent and submodule share the same dirty inode');
  reads.mock.restore();
  fs.unlinkSync(linked);
  fs.writeFileSync(draft, 'different');
  assert.notEqual(capture().dirtySha256, first);
  fs.unlinkSync(draft);
  assert.equal(capture().dirtySha256, null);
  const advance = () => git('-C', 'nested', 'commit', '--allow-empty', '-qm', 'next nested revision');
  advance();
  const newHead = capture().dirtySha256;
  assert.match(newHead, /^[0-9a-f]{64}$/);
  const head = git('rev-parse', 'HEAD');
  const file = path.join(repo, '.bdd', 'output', 'verification.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const worktreeSnapshot = captureWorktreeSnapshot(repo, head, file);
  git('add', 'nested');
  assert.match(git('status', '--porcelain=v2', '--ignore-submodules=none'), /1 M\. S\.\.\. /);
  const trace = path.join(repo, '.git', 'staged-submodule.ndjson'), saved = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = trace;
  try {
    assert.equal(captureWorktreeSnapshot(repo, head, file).tree, worktreeSnapshot.tree);
  } finally {
    if (saved === undefined) delete process.env.GIT_TRACE2_EVENT; else process.env.GIT_TRACE2_EVENT = saved;
  }
  const nested = fs.realpathSync.native(path.join(repo, 'nested'));
  const starts = fs.readFileSync(trace, 'utf8').trim().split(/\r?\n/).map(JSON.parse)
    .filter(event => event.event === 'start').map(event => event.argv);
  assert.ok(!starts.some(args => args.includes('-C') && path.resolve(args[args.indexOf('-C') + 1]) === nested &&
    args.includes('rev-parse') && args.at(-1) === 'HEAD'));
  pinWorktreeSnapshot(repo, worktreeSnapshot);
  fs.writeFileSync(file, JSON.stringify({ rounds: [{ head, repo: { url: '' }, worktreeSnapshot }] }));
  advance();
  assert.notEqual(capture().dirtySha256, newHead);
  git('config', 'diff.ignoreSubmodules', 'all');
  assert.deepEqual(previousWorktreeChanges(repo, head, file).paths, ['nested']);
});


test('D4 approved revision copies isolate staged changes and ignored evidence', t => {
  const a = fixture(t);
  a.write('source', 'updated');
  a.git('add', 'source');
  const b = fixture(t);
  assert.equal(a.head, b.head);
  assert.equal(b.git('show', ':source'), 'committed');
  assert.equal(b.git('check-ignore', '.bdd/output/local'), '.bdd/output/local');
  assert.deepEqual(b.capture(), { head: b.head, dirtySha256: null });
});
