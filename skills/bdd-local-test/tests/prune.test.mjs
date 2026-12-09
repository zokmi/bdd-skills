import assert from 'node:assert/strict';
import childProcess, { execFile, execFileSync } from 'node:child_process';
import crypto, { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { copyEmptyGitDir } from './empty-git-fixture.mjs';
import { archiveCommandJson } from './archive-command-fixture.mjs';
import { pruneCommand } from '../scripts/lib/prune.mjs';
import { writeZip } from '../scripts/lib/zip-io.mjs';
import { openReader } from '../scripts/lib/zip-runtime.mjs';

const cli = fileURLToPath(new URL('../scripts/bdd.mjs', import.meta.url));
const run = promisify(execFile);
const sha = data => createHash('sha256').update(data).digest('hex').toUpperCase();
const payload = Buffer.from('已封存的證據');
const payloadDigest = sha(payload);
const topic = '123-[測試]';

const fixtureArchives = new Map();
async function writeFixtureArchive(zip, key, makeEntries) {
  let stored = fixtureArchives.get(key);
  if (stored) {
    fs.writeFileSync(zip, stored.bytes, { flag: 'wx' });
  } else {
    await writeZip(zip, makeEntries());
    const bytes = fs.readFileSync(zip);
    stored = { bytes, sha256: sha(bytes) };
    fixtureArchives.set(key, stored);
  }
  return stored;
}

async function fixture(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-prune-test-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 }));
  const repo = path.join(base, 'repo'), root = path.join(base, 'archives');
  const output = path.join(repo, '.bdd', topic);
  const evidence = path.join(output, 'evidence'), zip = path.join(root, 'copy.zip');
  fs.mkdirSync(evidence, { recursive: true });
  fs.mkdirSync(root);
  copyEmptyGitDir(repo);
  fs.writeFileSync(path.join(evidence, 'a.txt'), payload);
  fs.writeFileSync(path.join(output, 'REPORT.md'), 'keep');
  const index = path.join(root, 'index.jsonl');
  async function publish({ owner = repo, archiveTopic = topic, omit = false } = {}) {
    const { bytes, sha256 } = await writeFixtureArchive(zip, JSON.stringify([archiveTopic, omit]), () => {
      const manifest = { schema: 2, topic: archiveTopic, aliases: { 'evidence/b.txt': 'evidence/a.txt' },
        files: Object.fromEntries(['evidence/a.txt', 'evidence/b.txt'].map(name => [name, { sha256: payloadDigest, size: payload.length }])) };
      const entries = [{ name: archiveTopic + '/bdd-manifest.json', data: Buffer.from(JSON.stringify(manifest)) }];
      if (!omit) entries.push({ name: archiveTopic + '/evidence/a.txt', data: payload });
      return entries;
    });
    const created = { event: 'created', archive: zip, repo: owner, topic, sha256, bytes: bytes.length };
    const status = { event: 'status', archive: zip, status: 'uploaded-verified', attachments: ['1'] };
    fs.writeFileSync(index, JSON.stringify(created) + '\n' + JSON.stringify(status) + '\n');
  }
  const args = ['--repo', repo, '--archive-root', root];
  async function command(...flags) {
    const { stdout } = await run(process.execPath, [cli, 'prune', ...args, ...flags], { windowsHide: true });
    return JSON.parse(stdout);
  }
  const pruneInProcess = (...flags) => archiveCommandJson(t, pruneCommand, [...args, ...flags]);
  return { base, repo, root, output, evidence, zip, index, args, publish, command, pruneInProcess };
}

test('prune validates the actual archive and repository before removing loose and legacy evidence', async t => {
  const f = await fixture(t);
  const { pruneInProcess } = f;
  await writeZip(path.join(f.output, 'evidence.zip'), [{ name: 'b.txt', data: payload }]);
  await f.publish({ owner: path.join(f.base, 'other-repo') });
  assert.equal((await pruneInProcess('--apply')).items[0].action, 'keep');
  fs.unlinkSync(f.zip);
  await f.publish({ omit: true });
  assert.equal((await pruneInProcess('--apply')).items[0].action, 'keep');
  fs.unlinkSync(f.zip);
  await f.publish({ archiveTopic: 'different-topic' });
  assert.equal((await pruneInProcess('--apply')).items[0].action, 'keep');
  fs.unlinkSync(f.zip);
  await f.publish();
  const indexLines = fs.readFileSync(f.index, 'utf8').trim().split('\n');
  const verified = JSON.parse(indexLines[1]);
  fs.writeFileSync(f.index, indexLines[0] + '\n' + JSON.stringify({ ...verified, attachments: ['   '] }) + '\n');
  assert.equal((await pruneInProcess('--apply')).items[0].action, 'keep');
  const raw = await openReader(f.zip);
  let decodeTime;
  for await (const entry of raw.eachEntry()) decodeTime ??= t.mock.method(Object.getPrototypeOf(entry), 'getLastModDate');
  assert.equal((await pruneInProcess('--allow-local-only')).items[0].action, 'prune');
  assert.equal(decodeTime.mock.callCount(), 0, 'archive and evidence ZIP coverage only need contents');
  fs.writeFileSync(f.index, indexLines.join('\n') + '\n');
  const plan = await f.command();
  assert.equal(plan.items[0].action, 'prune');
  assert.deepEqual(plan.items[0].coveredBy, [f.zip]);
  assert.equal(fs.readFileSync(path.join(f.evidence, 'a.txt')).equals(payload), true);
  assert.equal((await f.command('--apply')).items[0].action, 'pruned');
  assert.deepEqual(fs.readdirSync(f.output), ['REPORT.md']);
  assert.equal((await pruneInProcess('--apply')).items.length, 0);
});

test('prune keeps evidence without opening an archive whose index lacks a valid digest', async t => {
  const f = await fixture(t);
  await f.publish();
  const rows = fs.readFileSync(f.index, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  rows[0].sha256 = 'unknown';
  fs.writeFileSync(f.index, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const reads = t.mock.method(fs, 'createReadStream');
  let report;
  t.mock.method(console, 'log', text => { report = JSON.parse(text); });
  await pruneCommand(f.args);
  assert.equal(report.items[0].action, 'keep');
  assert.ok(report.items[0].reason.includes(f.zip));
  assert.match(report.items[0].reason, /SHA-256/);
  assert.equal(reads.mock.calls.filter(({ arguments: [file] }) => file === f.zip).length, 0);
  assert.deepEqual(fs.readFileSync(path.join(f.evidence, 'a.txt')), payload);
});

test('partial manifests verify an alias target and CRC-check unattested payloads', async t => {
  const f = await fixture(t);
  const unlisted = Buffer.from('unlisted payload with an independent CRC');
  const manifest = { topic, aliases: { 'copy.txt': 'raw.txt' }, files: { 'copy.txt': { sha256: sha(payload) } } };
  await writeZip(f.zip, [
    { name: topic + '/raw.txt', data: payload },
    { name: topic + '/extra.bin', data: unlisted, compress: false },
    { name: topic + '/bdd-manifest.json', data: Buffer.from(JSON.stringify(manifest)) },
  ]);
  function indexArchive(bytes) {
    const created = { archive: f.zip, event: 'created', repo: f.repo, topic, sha256: sha(bytes) };
    fs.writeFileSync(f.index, JSON.stringify(created) + '\n');
  }
  const bytes = fs.readFileSync(f.zip);
  indexArchive(bytes);
  const digest = t.mock.method(crypto, 'createHash');
  syncBuiltinESMExports();
  try {
    assert.equal((await f.pruneInProcess('--allow-local-only')).items[0].action, 'prune');
    assert.equal(digest.mock.callCount(), 3, 'archive, alias target and loose evidence');
    const offset = bytes.indexOf(unlisted);
    assert.notEqual(offset, -1);
    bytes[offset] ^= 1;
    fs.writeFileSync(f.zip, bytes);
    indexArchive(bytes);
    assert.equal((await f.pruneInProcess('--apply', '--allow-local-only')).items[0].action, 'keep');
    assert.deepEqual(fs.readFileSync(path.join(f.evidence, 'a.txt')), payload);
  } finally { digest.mock.restore(); syncBuiltinESMExports(); }
});

test('a failed streamed preflight falls back to Git before declaring a root untracked', async t => {
  const f = await fixture(t);
  await f.publish();
  execFileSync('git', ['-C', f.repo, '--literal-pathspecs', 'add', '-f', '--', path.relative(f.repo, f.evidence)]);
  const native = childProcess.spawn;
  const broken = t.mock.method(childProcess, 'spawn', (_command, _args, options) =>
    native(process.execPath, ['-e', 'process.exitCode = 1'], options));
  syncBuiltinESMExports();
  try {
    const [item] = (await f.pruneInProcess('--apply')).items;
    assert.equal(item.action, 'keep');
    assert.match(item.reason, /git 追蹤/);
    assert.deepEqual(fs.readFileSync(path.join(f.evidence, 'a.txt')), payload);
  } finally { broken.mock.restore(); syncBuiltinESMExports(); }
});

test('a positive Git witness for every prune root closes the listing and keeps the evidence', async t => {
  const f = await fixture(t);
  await f.publish();
  const file = '.bdd/' + topic + '/evidence/a.txt';
  let stopped = 0, indexProbes = 0;
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.kill = () => {
    stopped++;
    child.stdout.end();
    queueMicrotask(() => child.emit('close', null));
  };
  const listing = t.mock.method(childProcess, 'spawn', () => {
    setImmediate(() => child.stdout.end(file + '\0' + file + '\0'));
    child.stdout.once('end', () => setImmediate(() => child.emit('close', 0)));
    return child;
  });
  const nativeStat = fs.promises.lstat;
  const stat = t.mock.method(fs.promises, 'lstat', (name, ...options) => {
    if (name === f.index) indexProbes++;
    return nativeStat(name, ...options);
  });
  syncBuiltinESMExports();
  try {
    const [item] = (await f.pruneInProcess('--apply')).items;
    assert.equal(item.action, 'keep');
    assert.ok(item.reason.endsWith(file));
    assert.equal(stopped, 1);
    const version = fs.lstatSync(f.index, { bigint: true });
    if (version.dev > 0n && version.ino > 0n) assert.equal(indexProbes, 0, 'the initial regular index stat is reused');
    assert.deepEqual(fs.readFileSync(path.join(f.evidence, 'a.txt')), payload);
  } finally { listing.mock.restore(); stat.mock.restore(); syncBuiltinESMExports(); }
});

test('a prune application builds each literal pathspec once and compares identical physical paths directly', async t => {
  const f = await fixture(t);
  await f.publish();
  const relative = t.mock.method(path, 'relative');
  const [item] = (await f.pruneInProcess('--apply')).items;
  assert.equal(item.action, 'pruned');
  const calls = relative.mock.calls.map(call => call.arguments);
  assert.equal(calls.filter(([from, to]) => from === f.repo && to === f.evidence).length, 1);
  const loose = path.join(f.evidence, 'a.txt');
  assert.ok(!calls.some(([from, to]) => from === loose && to === loose));
});

test('a prune snapshot checks each evidence root type at the point of traversal', async t => {
  const f = await fixture(t);
  const other = path.join(f.output, 'coordination', 'attempt-1');
  fs.mkdirSync(other, { recursive: true });
  const files = ['assignment.json', 'result.json'].map(name => path.join(other, name));
  for (const file of files) fs.writeFileSync(file, '{}');
  const stat = fs.lstatSync;
  let probes = 0, collateral = 0, report;
  t.mock.method(fs, 'lstatSync', (file, ...options) => {
    if (file === f.evidence) probes++;
    if (files.includes(file)) collateral++;
    return stat(file, ...options);
  });
  t.mock.method(console, 'log', text => { report = JSON.parse(text); });
  await pruneCommand(f.args);
  assert.equal(probes, 1);
  assert.equal(collateral, 0);
  const junction = path.join(other, 'link');
  fs.symlinkSync(f.root, junction, process.platform === 'win32' ? 'junction' : 'dir');
  await pruneCommand(f.args);
  assert.match(report.items[0].reason, /符號連結或 junction/);
  fs.unlinkSync(junction);
  fs.renameSync(f.evidence, f.evidence + '-saved');
  fs.writeFileSync(f.evidence, 'not a directory');
  await pruneCommand(f.args);
  assert.equal(report.items[0].action, 'keep');
  assert.match(report.items[0].reason, /證據入口類型異常/);
});

test('retains a tracked evidence file whose topic contains git pathspec characters', async t => {
  const f = await fixture(t);
  await f.publish();
  execFileSync('git', ['-C', f.repo, '--literal-pathspecs', 'add', '--', path.relative(f.repo, path.join(f.evidence, 'a.txt'))]);
  const item = (await f.pruneInProcess('--apply')).items[0];
  assert.equal(item.action, 'keep');
  assert.match(item.reason, /git 追蹤/);
  assert.deepEqual(fs.readFileSync(path.join(f.evidence, 'a.txt')), payload);
});

test('only an active local archive can be explicitly trusted without upload verification', async t => {
  const f = await fixture(t);
  await f.publish();
  const [created] = fs.readFileSync(f.index, 'utf8').split('\n');
  fs.writeFileSync(f.index, created + '\n');
  assert.equal((await f.pruneInProcess('--apply')).items[0].action, 'keep');
  assert.equal((await f.pruneInProcess('--allow-local-only')).items[0].action, 'prune');
  fs.appendFileSync(f.index, JSON.stringify({ event: 'status', archive: f.zip, status: 'superseded' }) + '\n');
  assert.equal((await f.pruneInProcess('--allow-local-only', '--apply')).items[0].action, 'keep');
  assert.deepEqual(fs.readFileSync(path.join(f.evidence, 'a.txt')), payload);
});

test('keeps evidence added while the original directory is being staged', async t => {
  const f = await fixture(t);
  await f.publish();
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (source, target) => {
    rename(source, target);
    if (source === f.evidence) fs.writeFileSync(path.join(target, 'new.txt'), 'new evidence');
  });
  let output;
  t.mock.method(console, 'log', value => { output = JSON.parse(value); });
  assert.equal(await pruneCommand([...f.args, '--apply']), 0);
  assert.equal(output.items[0].action, 'keep');
  assert.deepEqual(fs.readdirSync(f.evidence).sort(), ['a.txt', 'new.txt']);
  assert.deepEqual(fs.readdirSync(f.output).sort(), ['REPORT.md', 'evidence']);
});

async function writeBatchArchive(zip, name) {
  const file = 'evidence/a.txt';
  const { sha256 } = await writeFixtureArchive(zip, name, () => {
    const manifest = { schema: 2, topic: name, files: { [file]: { sha256: payloadDigest } } };
    return [{ name: name + '/' + file, data: payload },
      { name: name + '/bdd-manifest.json', data: Buffer.from(JSON.stringify(manifest)) }];
  });
  return sha256;
}

async function batchFixture(t, count) {
  const f = await fixture(t);
  await f.publish();
  const items = new Map([[topic, { zip: f.zip, evidence: f.evidence }]]);
  const events = [];
  for (let i = 1; i < count; i++) {
    const name = 'batch-' + i;
    const zip = path.join(f.root, name + '.zip'), evidence = path.join(f.repo, '.bdd', name, 'evidence');
    fs.mkdirSync(evidence, { recursive: true });
    fs.writeFileSync(path.join(evidence, 'a.txt'), payload);
    const sha256 = await writeBatchArchive(zip, name);
    const created = { event: 'created', archive: zip, repo: f.repo, topic: name, sha256 };
    const status = { event: 'status', archive: zip, status: 'uploaded-verified', attachments: ['1'] };
    events.push(created, status);
    items.set(name, { zip, evidence });
  }
  if (events.length) fs.appendFileSync(f.index, events.map(event => JSON.stringify(event)).join('\n') + '\n');
  const ordered = fs.readdirSync(path.join(f.repo, '.bdd')).filter(name => items.has(name)).map(name => items.get(name));
  return { ...f, ordered };
}

test('an exact prune topic previews the same decision and applies only to the selected evidence', async t => {
  const f = await batchFixture(t, 3);
  const anotherFile = path.join(f.repo, '.bdd', 'batch-1', 'evidence', 'a.txt');
  const changedFile = path.join(f.repo, '.bdd', 'batch-2', 'evidence', 'a.txt');
  fs.writeFileSync(changedFile, 'updated after archiving');
  const unarchived = path.join(f.repo, '.bdd', '待封存', 'evidence');
  fs.mkdirSync(unarchived, { recursive: true });
  fs.writeFileSync(path.join(unarchived, 'a.txt'), payload);
  const full = await f.pruneInProcess();
  assert.equal(full.items.find(item => item.topic === 'batch-1').action, 'prune');
  const { reasons, items, ...header } = await f.pruneInProcess('--compact');
  assert.deepEqual(reasons, [...new Set(full.items.map(item => item.reason))]);
  assert.ok(reasons.length > 1 && reasons.length < items.length);
  const restored = items.map(({ topic, action, bytes, reasonIndex, coveredBy, ...extra }) => {
    assert.deepEqual(extra, {});
    assert.ok(Number.isInteger(reasonIndex));
    assert.ok(coveredBy === undefined || coveredBy.length > 0);
    return { topic, path: path.join(header.repo, '.bdd', topic), action, bytes, reason: reasons[reasonIndex], coveredBy: coveredBy ?? [] };
  });
  assert.deepEqual({ ...header, items: restored }, full);
  const reads = t.mock.method(fs, 'createReadStream');
  let scoped;
  t.mock.method(console, 'log', text => { scoped = JSON.parse(text); });
  for (const [name, action] of [[topic, 'prune'], ['batch-2', 'keep']]) {
    const item = full.items.find(row => row.topic === name);
    assert.equal(item.action, action);
    await pruneCommand([...f.args, '--topic', name]);
    assert.deepEqual(scoped.items, [item]);
    assert.equal(scoped.prunableBytes, action === 'prune' ? item.bytes : 0);
  }
  const opened = reads.mock.calls.map(call => call.arguments[0]);
  assert.ok(!opened.includes(anotherFile) && !opened.includes(path.join(f.root, 'batch-1.zip')),
    'a scoped preview must not hash an unrelated topic or its archive');
  const applied = await f.command('--topic', topic, '--apply', '--compact');
  assert.deepEqual(applied.items.map(item => [item.topic, item.action]), [[topic, 'pruned']]);
  assert.equal(applied.applied, true);
  assert.equal(applied.reasons[applied.items[0].reasonIndex], full.items.find(item => item.topic === topic).reason);
  assert.equal(applied.prunableBytes, payload.length);
  assert.deepEqual(fs.readdirSync(f.output), ['REPORT.md']);
  assert.deepEqual(fs.readFileSync(anotherFile), payload);
  assert.equal(fs.readFileSync(changedFile, 'utf8'), 'updated after archiving');
  const clean = await f.pruneInProcess('--topic', topic, '--compact');
  assert.deepEqual(clean.items, []);
  assert.deepEqual(clean.reasons, []);
  assert.equal(clean.prunableBytes, 0);
});

test('prune groups one index replay by topic with platform casing and keeps archive order', async t => {
  const f = await batchFixture(t, 3);
  const original = path.join(f.root, 'batch-1.zip');
  const [created, status] = fs.readFileSync(f.index, 'utf8').trim().split('\n')
    .map(line => JSON.parse(line)).filter(event => event.archive === original);
  const unrelatedRepo = path.join(f.base, 'other-repo');
  function addCopy(file, topic, repo = f.repo) {
    const archive = path.join(f.root, file);
    fs.copyFileSync(original, archive);
    const events = [{ ...created, archive, topic, repo }, { ...status, archive }];
    fs.appendFileSync(f.index, events.map(event => JSON.stringify(event)).join('\n') + '\n');
    return archive;
  }
  const upper = addCopy('upper.zip', 'BATCH-1');
  const corrupt = addCopy('corrupt.zip', 'batch-1');
  fs.writeFileSync(corrupt, 'changed after registration');
  const last = addCopy('also-valid.zip', 'batch-1');
  addCopy('wrong-path.zip', 'nested/../batch-1');
  addCopy('other-repo.zip', 'batch-1', unrelatedRepo);

  const relative = path.relative;
  let repoComparisons = 0, summary;
  t.mock.method(path, 'relative', (a, b) => {
    if (a === unrelatedRepo && b === f.repo) repoComparisons++;
    return relative(a, b);
  });
  t.mock.method(console, 'log', value => { summary = JSON.parse(value); });
  await pruneCommand(f.args);
  const matched = summary.items.find(item => item.topic === 'batch-1');
  assert.deepEqual(matched.coveredBy, process.platform === 'win32' ? [original, upper, last] : [original, last]);
  assert.ok(repoComparisons <= 1, 'an unrelated repository was checked again for each topic');
  await pruneCommand([...f.args, '--topic', 'batch-1', '--apply']);
  assert.equal(summary.items[0].action, 'pruned');
  assert.deepEqual(summary.items[0].coveredBy, matched.coveredBy);
});

test('a scoped prune builds only matching archive states in preview and locked replays', async t => {
  const f = await batchFixture(t, 3);
  const events = Array.from({ length: 80 }, (_, n) => JSON.stringify({
    event: 'created', archive: path.join(f.root, 'old-' + n + '.zip'), repo: f.repo, topic: 'old-' + n,
  }));
  fs.appendFileSync(f.index, events.join('\n') + '\n');
  const set = Map.prototype.set;
  let fullStates = 0, unrelatedLists = 0, summary;
  t.mock.method(Map.prototype, 'set', function (key, value) {
    if (value?.archive && value.verifiedOriginalSha256 !== undefined) fullStates++;
    if (typeof key === 'string' && /^old-\d+$/.test(path.basename(key)) && Array.isArray(value)) unrelatedLists++;
    return set.call(this, key, value);
  });
  t.mock.method(console, 'log', value => { summary = JSON.parse(value); });
  await pruneCommand(f.args);
  assert.equal(fullStates, 3, 'a multi-topic preview only expands the three topics with evidence');
  fullStates = 0;
  const args = [...f.args, '--topic', topic, '--allow-local-only'];
  await pruneCommand(args);
  assert.equal(summary.items[0].action, 'prune');
  assert.equal(fullStates, 1);
  mockIndexStat(t, f.index, stat => { stat.ino = 0n; });
  fullStates = 0;
  await pruneCommand([...args, '--apply']);
  assert.deepEqual(summary.items.map(item => item.action), ['pruned']);
  assert.equal(fullStates, 2, 'the preflight and fresh locked replay each expand one archive');
  assert.equal(unrelatedLists, 0);
  fullStates = 0;
  fs.appendFileSync(f.index, '{');
  await assert.rejects(pruneCommand(args), SyntaxError);
  assert.equal(fullStates, 1, 'the selected topic stays scoped even after its evidence was removed');
});

test('invalid prune topics fail without cleaning an eligible topic', async t => {
  const f = await fixture(t);
  await f.publish();
  const bdd = path.dirname(f.output);
  fs.mkdirSync(path.join(bdd, 'modules'));
  fs.writeFileSync(path.join(bdd, 'config.json'), '{}');
  const rejectsCli = (message, ...flags) => assert.rejects(f.command(...flags, '--apply'), error =>
    error.code === 1 && error.stdout === '' && message.test(JSON.parse(error.stderr).error), JSON.stringify(flags));
  const missing = /找不到 --topic 指定的 \.bdd 主題目錄/;
  await rejectsCli(missing, '--topic', 'missing');
  await rejectsCli(/--topic 只能指定一個主題目錄/, '--topic', 'missing', '--topic', topic);
  for (const name of ['', '.', '..', 'modules', 'config.json', '123-*', '../.bdd/' + topic, f.output]) {
    await assert.rejects(pruneCommand([...f.args, '--topic', name, '--apply']), missing, name);
  }
  assert.deepEqual(fs.readFileSync(path.join(f.evidence, 'a.txt')), payload);
  fs.renameSync(bdd, path.join(f.repo, 'saved-bdd'));
  await assert.rejects(pruneCommand([...f.args, '--topic', topic, '--apply']), /找不到 \.bdd 目錄/);
});

function mockIndexStat(t, index, change) {
  const modify = (file, options, stat) => {
    if (file === index && options?.bigint && stat) change(stat);
    return stat;
  };
  const sync = fs.lstatSync, asyncStat = fs.promises.lstat;
  t.mock.method(fs, 'lstatSync', (file, options) => modify(file, options, sync(file, options)));
  const locked = t.mock.method(fs.promises, 'lstat', async (file, options) => modify(file, options, await asyncStat(file, options)));
  syncBuiltinESMExports();
  t.after(() => { locked.mock.restore(); syncBuiltinESMExports(); });
}

test('apply reuses a stable archive index across batches', async t => {
  const f = await batchFixture(t, 8);
  // Exercise high-resolution metadata regardless of the fixture filesystem's timestamps.
  mockIndexStat(t, f.index, stat => { stat.ctimeNs |= 1n; });
  const parse = JSON.parse;
  const firstEvent = fs.readFileSync(f.index, 'utf8').split('\n', 1)[0];
  let replays = 0, summary;
  t.mock.method(JSON, 'parse', (text, ...args) => {
    if (text === firstEvent) replays++;
    return parse(text, ...args);
  });
  t.mock.method(performance, 'now', () => 0);
  t.mock.method(console, 'log', value => { summary = parse(value); });
  await pruneCommand([...f.args, '--apply']);
  assert.deepEqual(summary.items.map(i => i.action), Array(8).fill('pruned'));
  assert.equal(replays, 1);
  assert.equal(summary.prunableBytes, payload.length * 8);
});

for (const change of ['replacement', 'replacement without file identity', 'in-place edit']) {
  test('apply observes a same-size index ' + change + ' between batches', async t => {
    const f = await batchFixture(t, 5);
    const last = f.ordered.at(-1);
    const replacement = f.index + '.new';
    const rows = fs.readFileSync(f.index, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
    rows.find(row => row.event === 'status' && row.archive === last.zip).attachments = [' '];
    fs.writeFileSync(replacement, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    for (const file of [f.index, replacement]) fs.utimesSync(file, 1700000000, 1700000000);
    const original = fs.statSync(f.index, { bigint: true });
    const updated = fs.statSync(replacement, { bigint: true });
    assert.equal(updated.size, original.size);
    assert.equal(updated.mtimeNs, original.mtimeNs);

    // Rapid, equal-size writes can share the same observed timestamps even on NTFS.
    mockIndexStat(t, f.index, stat => {
      stat.ctimeNs = original.ctimeNs | 1n;
      if (change === 'replacement without file identity') stat.ino = 0n;
    });
    const open = fs.createReadStream;
    t.mock.method(fs, 'createReadStream', (file, options) => {
      if (file === last.zip) {
        assert.equal(fs.existsSync(f.ordered[3].evidence), false);
        assert.equal(fs.existsSync(f.index + '.lock'), false);
        if (change === 'in-place edit') {
          const before = fs.lstatSync(f.index, { bigint: true });
          fs.writeFileSync(f.index, fs.readFileSync(replacement));
          fs.utimesSync(f.index, 1700000000, 1700000000);
          fs.unlinkSync(replacement);
          const after = fs.lstatSync(f.index, { bigint: true });
          for (const key of ['dev', 'ino', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs']) {
            assert.equal(after[key], before[key], key);
          }
        } else {
          fs.renameSync(replacement, f.index);
        }
      }
      return open(file, options);
    });
    let summary;
    t.mock.method(console, 'log', text => { summary = JSON.parse(text); });
    assert.equal(await pruneCommand([...f.args, '--apply']), 0);
    assert.equal(fs.existsSync(replacement), false);
    assert.deepEqual(summary.items.map(i => i.action), ['pruned', 'pruned', 'pruned', 'pruned', 'keep']);
    assert.match(summary.items.at(-1).reason, /索引狀態已變動/);
    assert.deepEqual(fs.readFileSync(path.join(last.evidence, 'a.txt')), payload);
  });
}

test('an oversized tracked-evidence listing streams all topics in one Git process', async t => {
  const f = await batchFixture(t, 6);
  const blob = execFileSync('git', ['-C', f.repo, 'hash-object', '-w', '--stdin'], { input: '', encoding: 'utf8' }).trim();
  const rows = [];
  // Long index-only paths reach the streaming threshold with fewer rows.
  const directory = Array(5).fill('x'.repeat(180)).join('/');
  let listingBytes = 0;
  for (const item of f.ordered) {
    const prefix = path.relative(f.repo, item.evidence).split(path.sep).join('/');
    for (let i = 0; i < 200; i++) {
      const file = prefix + '/' + directory + '/' + i;
      rows.push('100644 ' + blob + '\t' + file);
      listingBytes += Buffer.byteLength(file) + 1;
    }
  }
  assert.ok(listingBytes > 1024 ** 2);
  execFileSync('git', ['-C', f.repo, 'update-index', '-z', '--index-info'], { input: rows.join('\0') + '\0' });
  const trace = path.join(f.base, 'oversized-index.trace');
  const { stdout } = await run(process.execPath, [cli, 'prune', ...f.args], {
    windowsHide: true, env: { ...process.env, GIT_TRACE2_EVENT: trace },
  });
  const items = JSON.parse(stdout).items;
  assert.equal(items.length, 6);
  assert.ok(items.every(item => item.action === 'keep' && item.reason.includes('被 git 追蹤')));
  const commands = fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(commands.filter(row => row.event === 'start' && row.argv.includes('ls-files')).length, 1);
});

test('prune batches the literal Git preflight and reports tracked evidence per topic', async t => {
  const f = await batchFixture(t, 5);
  copyEmptyGitDir(f.root);
  const tracked = ['.bdd/' + topic + '/evidence/a.txt', '.bdd/batch-2/evidence.zip'];
  fs.writeFileSync(path.join(f.repo, tracked[1]), 'tracked ZIP');
  execFileSync('git', ['-C', f.repo, '--literal-pathspecs', 'add', '-f', '--', ...tracked]);
  const trace = path.join(f.base, 'trace.jsonl');
  const { stdout } = await run(process.execPath, [cli, 'prune', ...f.args], {
    windowsHide: true, env: { ...process.env, GIT_TRACE2_EVENT: trace },
  });
  const { items } = JSON.parse(stdout);
  assert.deepEqual(items.map(i => i.path), f.ordered.map(i => path.dirname(i.evidence)));
  for (const file of tracked) {
    const item = items.find(i => i.topic === file.split('/')[1]);
    assert.equal(item.action, 'keep');
    assert.ok(item.reason.endsWith(file));
  }
  assert.equal(items.filter(i => i.action === 'prune').length, 3);
  const starts = fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(e => e.event === 'start');
  const preflight = starts.filter(e => e.argv.includes('ls-files'));
  assert.equal(preflight.length, 1);
  assert.ok(preflight[0].argv.includes('--literal-pathspecs'));
  assert.equal(starts.filter(e => e.argv.includes('rev-parse')).length, 1);
  assert.equal(starts.filter(e => e.argv.includes('check-ignore')).length, 0);
});

test('changes during a batch retain revoked, edited or replaced evidence and allow other topics to finish', async t => {
  const f = await batchFixture(t, 5);
  const [first, revoked, edited, replaced, last] = f.ordered;
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (source, target) => {
    rename(source, target);
    if (source !== first.evidence) return;
    fs.appendFileSync(f.index, JSON.stringify({ event: 'status', archive: revoked.zip, status: 'superseded' }) + '\n');
    fs.writeFileSync(path.join(edited.evidence, 'a.txt'), 'new evidence');
    fs.writeFileSync(replaced.zip, 'replacement');
  });
  let summary;
  t.mock.method(console, 'log', value => { summary = JSON.parse(value); });
  await pruneCommand([...f.args, '--apply']);
  assert.deepEqual(summary.items.map(i => i.action), ['pruned', 'keep', 'keep', 'keep', 'pruned']);
  assert.deepEqual(fs.readFileSync(path.join(revoked.evidence, 'a.txt')), payload);
  assert.equal(fs.readFileSync(path.join(edited.evidence, 'a.txt'), 'utf8'), 'new evidence');
  assert.deepEqual(fs.readFileSync(path.join(replaced.evidence, 'a.txt')), payload);
  assert.equal(fs.existsSync(last.evidence), false);
  assert.equal(summary.prunableBytes, payload.length * 2);
});

test('apply retains files added to the Git index after the shared prune preflight', async t => {
  const f = await batchFixture(t, 3);
  const [moving, next, last] = f.ordered;
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (source, target) => {
    if (source === moving.evidence) {
      const files = [moving, next].map(i => path.relative(f.repo, path.join(i.evidence, 'a.txt')));
      execFileSync('git', ['-C', f.repo, '--literal-pathspecs', 'add', '-f', '--', ...files]);
    }
    rename(source, target);
  });
  let summary;
  t.mock.method(console, 'log', value => { summary = JSON.parse(value); });
  await pruneCommand([...f.args, '--apply']);
  assert.deepEqual(summary.items.map(i => i.action), ['keep', 'keep', 'pruned']);
  for (const [i, entry] of [moving, next].entries()) {
    assert.match(summary.items[i].reason, /git 追蹤/);
    assert.deepEqual(fs.readFileSync(path.join(entry.evidence, 'a.txt')), payload);
  }
  assert.equal(fs.existsSync(last.evidence), false);
});

test('a partially completed deletion stops the batch and leaves later topics untouched', async t => {
  const f = await batchFixture(t, 4);
  const [first, partial, ...later] = f.ordered;
  fs.writeFileSync(path.join(partial.evidence, 'b.txt'), payload);
  let attempted = 0;
  const unlink = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', file => {
    const relative = path.relative(path.dirname(partial.evidence), file);
    if (relative.startsWith('.bdd-prune-') && ++attempted === 2) throw new Error('fixture deletion interrupted');
    return unlink(file);
  });
  await assert.rejects(pruneCommand([...f.args, '--apply']), /已清理 1 個.*fixture deletion interrupted/);
  assert.equal(fs.existsSync(first.evidence), false);
  assert.equal(fs.readdirSync(partial.evidence).length, 1);
  for (const item of later) assert.deepEqual(fs.readFileSync(path.join(item.evidence, 'a.txt')), payload);
  assert.equal(fs.existsSync(f.index + '.lock'), false);
});

test('an imported WebP needs a verified local conversion to cover its original image', async t => {
  const f = await fixture(t);
  // These are matching 16×16 lossless images in their original and converted formats.
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAI0lEQVR4nGOs1nVmIAUwkaSaYVQDcYCJSHVwMKqBGEByKAEAAk8BC72JhXYAAAAASUVORK5CYII=', 'base64');
  const webp = Buffer.from('UklGRh4AAABXRUJQVlA4TBEAAAAvD8ADAAfQlu51qP+BiOh/AAA=', 'base64');
  fs.unlinkSync(path.join(f.evidence, 'a.txt'));
  fs.writeFileSync(path.join(f.evidence, 's.png'), png);
  const entry = { size: webp.length, sha256: sha(webp), originalSha256: sha(png), originalName: 'evidence/s.png',
    encoder: 'pillow', lossless: true };
  const manifest = { schema: 2, topic, files: { 'evidence/s.webp': entry } };
  async function zipWithFolder(folder) {
    await writeZip(f.zip, [
      { name: folder + '/evidence/s.webp', data: webp },
      { name: folder + '/bdd-manifest.json', data: Buffer.from(JSON.stringify({ ...manifest, topic: folder, legacy: true })) },
    ]);
    return sha(fs.readFileSync(f.zip));
  }
  const originalArchive = await zipWithFolder(topic);
  const created = { event: 'created', archive: f.zip, legacy: true, repo: f.repo, topic, sha256: originalArchive };
  const status = { event: 'status', status: 'uploaded-verified', attachments: ['1'], archive: f.zip };
  const setIndex = (...events) => fs.writeFileSync(f.index, events.map(e => JSON.stringify(e)).join('\n') + '\n');
  setIndex(created, status);
  assert.equal((await f.pruneInProcess('--apply')).items[0].action, 'keep');
  fs.unlinkSync(f.zip);
  const changed = await zipWithFolder('older-folder');
  const recompressed = { event: 'recompressed', archive: f.zip, previousSha256: originalArchive, sha256: changed };
  setIndex(created, status, recompressed);
  assert.equal((await f.pruneInProcess('--apply')).items[0].action, 'keep');
  setIndex(created, status, { ...recompressed, verifiedOriginalSha256: [sha(png)] });
  assert.equal((await f.pruneInProcess('--apply')).items[0].action, 'pruned');
  assert.deepEqual(fs.readdirSync(f.output), ['REPORT.md']);
});

test('a linked evidence directory preserves the linked target', async t => {
  const f = await fixture(t);
  await f.publish();
  const detached = path.join(f.base, 'detached');
  fs.renameSync(f.evidence, detached);
  fs.symlinkSync(detached, f.evidence, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await f.pruneInProcess('--apply')).items[0].action, 'keep');
  assert.deepEqual(fs.readFileSync(path.join(detached, 'a.txt')), payload);
});

test('selecting a linked prune topic keeps its evidence outside the worktree', async t => {
  const f = await fixture(t);
  await f.publish();
  const detached = path.join(f.base, 'outside-topic');
  fs.renameSync(f.output, detached);
  fs.symlinkSync(detached, f.output, process.platform === 'win32' ? 'junction' : 'dir');
  const full = await f.pruneInProcess();
  assert.equal(full.items[0].action, 'keep');
  assert.deepEqual((await f.pruneInProcess('--topic', topic, '--apply')).items, full.items);
  assert.deepEqual(fs.readFileSync(path.join(detached, 'evidence', 'a.txt')), payload);

  // Even when the real path compares equal, the directory entry still identifies a link.
  const realpath = fs.realpathSync.native;
  t.mock.method(fs.realpathSync, 'native', file => file === f.output ? file : realpath(file));
  const reads = t.mock.method(fs, 'readdirSync');
  let scoped;
  t.mock.method(console, 'log', text => { scoped = JSON.parse(text); });
  await pruneCommand([...f.args, '--topic', topic]);
  assert.equal(scoped.items[0].action, 'keep');
  assert.ok(!reads.mock.calls.some(call => call.arguments[0] === f.output));
});

test('apply rejects archive roots that enter or leave the worktree through a directory link', async t => {
  const f = await fixture(t);
  await f.publish();
  const outside = path.join(f.base, 'into-repo'), inside = path.join(f.repo, 'into-archives');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(f.repo, outside, linkType);
  fs.symlinkSync(f.root, inside, linkType);
  for (const root of [path.join(outside, 'missing'), inside]) {
    await assert.rejects(pruneCommand(['--repo', f.repo, '--archive-root', root, '--apply']), /worktree 內/);
  }
  assert.deepEqual(fs.readFileSync(path.join(f.evidence, 'a.txt')), payload);
  assert.equal(fs.existsSync(f.zip), true);
});
