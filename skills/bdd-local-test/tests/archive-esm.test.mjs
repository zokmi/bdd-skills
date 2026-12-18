import { contractExample } from './contract-example.mjs';
import assert from 'node:assert/strict';
import childProcess, { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { addSnapshots, fileEntry, readArchiveEntries, sourceFiles } from '../scripts/lib/archive-pack.mjs';
import { archiveCommand } from '../scripts/lib/archive.mjs';
import { maskCommand } from '../scripts/lib/mask-evidence.mjs';
import { archiveCommandJson } from './archive-command-fixture.mjs';
import { parallelSummary } from '../scripts/lib/parallel-summary.mjs';
import { runParallelCommand } from './parallel-command-fixture.mjs';
import { loadBddOutputConfig } from '../scripts/lib/bdd-output-config.mjs';
import { verifyReportEvidence } from '../scripts/lib/archive-report.mjs';
import { archiveLocation, copyVerifiedFile, outsideWorktrees, repository, resolveArchiveRoot, storeArchive, writeVerifiedArchive } from '../scripts/lib/archive-store.mjs';
import { byteLimit, manifestLimit } from '../scripts/lib/archive-limits.mjs';
import { expandArchive } from '../scripts/lib/extract.mjs';
import { openZip, writeZip } from '../scripts/lib/zip-io.mjs';

const exec = promisify(execFile);

test('archive readers refill free slots while preserving input order', async () => {
  let release;
  const slow = new Promise(resolve => { release = resolve; });
  const started = [];
  const items = [0, 1, 2, 3, 4, 5];
  const reading = readArchiveEntries(items, async item => {
    started.push(item);
    if (item === 0) await slow;
    return item * 2;
  });
  assert.deepEqual(started, [0, 1, 2, 3]);
  await new Promise(resolve => setImmediate(resolve));
  release();
  assert.deepEqual(started, items);
  assert.deepEqual(await reading, [0, 2, 4, 6, 8, 10]);
});

test('archive readers stop scheduling after failure and drain earlier errors in order', async () => {
  let release;
  const slow = new Promise(resolve => { release = resolve; });
  const started = [];
  const reading = readArchiveEntries([0, 1, 2, 3, 4], async item => {
    started.push(item);
    if (item === 0) {
      await slow;
      throw new Error('earlier entry');
    }
    if (item === 1) throw new Error('faster failure');
  });
  await new Promise(resolve => setImmediate(resolve));
  release();
  await assert.rejects(reading, /earlier entry/);
  assert.deepEqual(started, [0, 1, 2, 3]);
});

test('compact archives fit the manifest byte limit without dropping metadata', async t => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bdd-manifest-limit-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'near.zip'), plan = { files: {}, stored: [] };
  const manifest = { schema: 2, topic: 'large', files: {}, aliases: {}, note: '' };
  const free = manifestLimit - Buffer.byteLength(JSON.stringify(manifest));
  manifest.note = '證'.repeat(Math.floor(free / 3)) + 'x'.repeat(free % 3);
  assert.equal(Buffer.byteLength(JSON.stringify(manifest)), manifestLimit);
  assert.ok(Buffer.byteLength(JSON.stringify(manifest, null, 2)) > manifestLimit);
  await writeVerifiedArchive(target, plan, manifest);
  const restored = await expandArchive({ archive: target, to: path.join(dir, 'restored') });
  assert.deepEqual(restored.manifest, manifest);
  manifest.note += 'x';
  const over = path.join(dir, 'over.zip');
  await assert.rejects(writeVerifiedArchive(over, plan, manifest), /manifest 超出 8 MiB/);
  assert.equal(fs.existsSync(over), false);
});

test('archive size preflight stops at the first oversized payload', async () => {
  const files = { first: { size: byteLimit + 1 }, get later() { throw new Error('unnecessary read'); } };
  await assert.rejects(writeVerifiedArchive('unused.zip', { files, stored: [] }, {}), /位元組上限/);
});

async function publication(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bdd-publish-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = path.join(root, 'saved.zip'), index = path.join(root, 'index.jsonl');
  const run = () => storeArchive({ index, target }, { files: {}, stored: [] },
    { topic: 'round', files: {} }, { event: 'created', archive: target, topic: 'round', repo: root });
  return { root, target, index, run };
}

test('publication rejects a switched staging file and leaves the replacement in place', async t => {
  const { root, index, target, run } = await publication(t);
  const open = fs.promises.open;
  let staged;
  const hook = t.mock.method(fs.promises, 'open', async (file, ...args) => {
    if (file === index + '.lock') {
      staged = path.join(root, (await readdir(root)).find(name => name.endsWith('.zip.tmp')));
      await rename(staged, staged + '.original');
      await writeFile(staged, 'another writer');
    }
    return open(file, ...args);
  });
  syncBuiltinESMExports();
  try { await assert.rejects(run(), /變動/); }
  finally { hook.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(await readFile(staged, 'utf8'), 'another writer');
  for (const file of [index, target, index + '.lock']) await assert.rejects(readFile(file), { code: 'ENOENT' });
});

test('a hard-link limit falls back to an exclusive, digest-checked archive copy', async t => {
  const { index, target, run } = await publication(t);
  const link = t.mock.method(fs.promises, 'link', () => { throw Object.assign(Error('limit'), { code: 'EMLINK' }); });
  const open = fs.promises.open;
  let fault = 'corrupt';
  const intercept = t.mock.method(fs.promises, 'open', async (file, ...args) => {
    const handle = await open(file, ...args);
    if (file === target && fault) {
      const write = handle.writeFile.bind(handle);
      handle.writeFile = async input => {
        const chunks = [];
        if (!Buffer.isBuffer(input)) for await (const chunk of input) chunks.push(chunk);
        const bytes = Buffer.isBuffer(input) ? Buffer.from(input) : Buffer.concat(chunks);
        if (fault === 'corrupt') {
          bytes[0] ^= 1;
          await write(bytes);
          return;
        }
        await write(bytes.subarray(0, 4));
        if (fault === 'foreign') await writeFile(file, 'other writer');
        throw new Error('partial copy');
      };
    }
    return handle;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(run(), /SHA-256/);
    for (const file of [index, target]) await assert.rejects(readFile(file), { code: 'ENOENT' });
    fault = 'partial';
    await assert.rejects(run(), /partial copy/);
    await assert.rejects(readFile(target), { code: 'ENOENT' });
    fault = 'foreign';
    await assert.rejects(run(), /partial copy/);
    assert.equal(await readFile(target, 'utf8'), 'other writer');
    await rm(target);
    fault = null;
    const result = await run();
    assert.equal(result.sha256, createHash('sha256').update(await readFile(target)).digest('hex').toUpperCase());
    assert.equal(JSON.parse(await readFile(index, 'utf8')).sha256, result.sha256);
  } finally { intercept.mock.restore(); link.mock.restore(); syncBuiltinESMExports(); }
});

test('verified copy rejects a replaced source even when its content and timestamp match', async t => {
  const { root, target } = await publication(t);
  const source = path.join(root, 'source');
  for (const size of [8192, 512 * 1024]) {
    const bytes = Buffer.alloc(size, 5);
    await writeFile(source, bytes);
    const version = await fs.promises.stat(source, { bigint: true });
    const sha256 = createHash('sha256').update(bytes).digest('hex').toUpperCase();
    await rename(source, source + size);
    await writeFile(source, bytes);
    await fs.promises.utimes(source, version.mtime, version.mtime);
    await assert.rejects(copyVerifiedFile(source, target, { version, sha256 }), /變動/);
    assert.equal(fs.existsSync(target), false);
  }
});

test('large fallback copies stop after one extra byte if a verified source grows', async t => {
  const { root, target } = await publication(t);
  const source = path.join(root, 'source'), size = 512 * 1024;
  const bytes = Buffer.alloc(size, 5);
  await writeFile(source, bytes);
  const version = await fs.promises.stat(source, { bigint: true });
  const sha256 = createHash('sha256').update(bytes).digest('hex').toUpperCase();
  const read = fs.createReadStream;
  let consumed = 0;
  const intercept = t.mock.method(fs, 'createReadStream', (file, options) => {
    if (file === source) fs.appendFileSync(source, bytes);
    const stream = read(file, options);
    if (file === source) stream.on('close', () => { consumed = stream.bytesRead; });
    return stream;
  });
  syncBuiltinESMExports();
  try { await assert.rejects(copyVerifiedFile(source, target, { version, sha256 }), /SHA-256/); }
  finally { intercept.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(consumed, size + 1);
  assert.equal(fs.existsSync(target), false);
});

test('restoring archived timestamps checks the actual bytes after stamping and preserves a concurrent edit', async t => {
  const { root, target } = await publication(t);
  const source = path.join(root, 'source');
  const bytes = Buffer.from('original'), edit = Buffer.from('external');
  await writeFile(source, bytes);
  const version = await fs.promises.stat(source, { bigint: true });
  const sha256 = createHash('sha256').update(bytes).digest('hex').toUpperCase();
  const open = fs.promises.open;
  const intercept = t.mock.method(fs.promises, 'open', async (file, ...options) => {
    const handle = await open(file, ...options);
    if (file === target) {
      const stamp = handle.utimes.bind(handle);
      handle.utimes = async (...times) => {
        await stamp(...times);
        await writeFile(target, edit);
      };
    }
    return handle;
  });
  syncBuiltinESMExports();
  try { await assert.rejects(copyVerifiedFile(source, target, { version, sha256 }, new Date(2020, 1, 1)), /SHA-256|變動/); }
  finally { intercept.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(await readFile(target), edit);
});

test('an index failure leaves a replacement at the published path intact', async t => {
  const { index, target, run } = await publication(t);
  const open = fs.promises.open;
  const hook = t.mock.method(fs.promises, 'open', async (file, ...args) => {
    if (file === index) {
      await rename(target, target + '.original');
      await writeFile(target, 'independent replacement');
      throw new Error('index write failed');
    }
    return open(file, ...args);
  });
  syncBuiltinESMExports();
  try { await assert.rejects(run(), /index write failed/); }
  finally { hook.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(await readFile(target, 'utf8'), 'independent replacement');
  await assert.rejects(readFile(index), { code: 'ENOENT' });
});

test('a fallback copy retains an independent in-place write during sync', async t => {
  const { index, target, run } = await publication(t);
  const link = t.mock.method(fs.promises, 'link', () => { throw Object.assign(Error('limit'), { code: 'EMLINK' }); });
  const open = fs.promises.open;
  const hook = t.mock.method(fs.promises, 'open', async (file, ...args) => {
    const handle = await open(file, ...args);
    if (file === target) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => { await sync(); await writeFile(file, 'independent writer'); };
    }
    return handle;
  });
  syncBuiltinESMExports();
  try { await assert.rejects(run(), /SHA-256|變動/); }
  finally { hook.mock.restore(); link.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(await readFile(target, 'utf8'), 'independent writer');
  await assert.rejects(readFile(index), { code: 'ENOENT' });
});

test('reads a present archive config without a separate existence query', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'bdd-output-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const checkout = path.join(dir, 'main');
  const fallback = path.join(checkout, '.bdd', 'config.json');
  const output = path.join(dir, 'work', 'topic');
  const local = path.join(path.dirname(output), 'config.json');
  await mkdir(path.dirname(fallback), { recursive: true });
  await mkdir(output, { recursive: true });
  await writeFile(fallback, '{"location":"main"}');
  const exists = t.mock.method(fs, 'existsSync');
  assert.deepEqual(loadBddOutputConfig(output, checkout), { file: fallback, config: { location: 'main' } });
  await writeFile(local, '\uFEFF{"location":"local"}');
  assert.deepEqual(loadBddOutputConfig(output, checkout), { file: local, config: { location: 'local' } });
  assert.equal(exists.mock.callCount(), 0);
  await writeFile(local, 'private-fixture-string');
  assert.throws(() => loadBddOutputConfig(output, checkout),
    error => error instanceof SyntaxError && error.message.includes(local) && !error.message.includes('private-fixture-string'));
  await writeFile(local, Buffer.from([123, 34, 255, 34, 58, 48, 125]));
  assert.throws(() => loadBddOutputConfig(output, checkout), SyntaxError);
  await writeFile(local, '[]');
  assert.throws(() => loadBddOutputConfig(output, checkout), /configuration object/);
  const read = t.mock.method(fs, 'readFileSync', () => { throw Object.assign(Error('denied'), { code: 'EACCES' }); });
  exists.mock.mockImplementation(() => false);
  assert.throws(() => loadBddOutputConfig(output, checkout), { code: 'EACCES' });
  assert.equal(read.mock.callCount(), 1);
  read.mock.mockImplementation(() => { throw Object.assign(Error('missing'), { code: 'ENOENT' }); });
  read.mock.resetCalls();
  assert.deepEqual(loadBddOutputConfig(path.join(checkout, '.bdd', 'topic'), checkout), { file: null, config: {} });
  assert.equal(read.mock.callCount(), 1);
});

test('archive location resolves live worktrees directly and rejects dangling links', async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bdd-location-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tree = path.join(root, 'tree'), missing = path.join(root, 'missing');
  await mkdir(tree);
  const target = path.join(root, 'outside.zip');
  const stat = fs.promises.lstat;
  let liveProbes = 0, ancestorProbes = 0;
  const hook = t.mock.method(fs.promises, 'lstat', (file, ...options) => {
    if (file === tree) liveProbes++;
    if (file === root) ancestorProbes++;
    return stat(file, ...options);
  });
  syncBuiltinESMExports();
  try {
    await outsideWorktrees(target, [tree, missing], []);
    assert.equal(liveProbes, 0);
    assert.equal(ancestorProbes, 1, 'the Git warning probe reuses the observed ancestor type');
    const probes = hook.mock.callCount();
    await assert.rejects(outsideWorktrees(path.join(tree, 'inside.zip'), [tree]), /worktree/);
    assert.equal(hook.mock.callCount(), probes, 'a lexical conflict needs no filesystem probes');
    await mkdir(missing);
    await fs.promises.symlink(missing, path.join(root, 'dangling'), process.platform === 'win32' ? 'junction' : 'dir');
    await fs.promises.rmdir(missing);
    await assert.rejects(outsideWorktrees(target, [path.join(root, 'dangling')]), { code: 'ENOENT' });
  } finally { hook.mock.restore(); syncBuiltinESMExports(); }
});

test('archive Git locations preserve directory whitespace and explicit roots skip default discovery', async t => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bdd-git-location-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const top = path.join(dir, 'repo with trailing space '), linked = path.join(dir, 'linked');
  const lineEnd = process.platform === 'win32' ? '\r\n' : '\n';
  let ignoreChecks = 0;
  const hook = t.mock.method(childProcess, 'spawnSync', (command, args) => {
    assert.equal(command, 'git');
    if (args.includes('worktree')) return { status: 0, stdout: 'worktree ' + top + '\0HEAD abc\0\0worktree ' + linked + '\0locked extra\0\0' };
    if (args.includes('check-ignore')) { ignoreChecks++; return { status: 1 }; }
    assert.ok(args.includes('--show-toplevel'));
    return { status: 0, stdout: top + lineEnd };
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(repository(dir), { repo: top, worktrees: [top, linked] });
    const warnings = [], probes = new Map();
    for (const name of ['one.zip', 'two.zip']) await outsideWorktrees(path.join(dir, name), [], warnings, probes);
    assert.equal(ignoreChecks, 2);
    assert.deepEqual(warnings, ['封存位置位於另一個 git 工作區 ' + top + '，且未被忽略']);
    const home = t.mock.method(os, 'homedir');
    assert.deepEqual(resolveArchiveRoot({ archiveRoot: dir, worktrees: [top] }), { root: dir, rootSource: 'parameter' });
    assert.equal(home.mock.callCount(), 0);
  } finally { hook.mock.restore(); syncBuiltinESMExports(); }
});

test('archive inventory checks mandatory root files using their existing directory entries', async t => {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'bdd-inventory-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const required = ['REPORT.md', 'verification.json'];
  await Promise.all(required.map(name => writeFile(path.join(folder, name), '{}')));
  const stats = t.mock.method(fs.promises, 'lstat');
  syncBuiltinESMExports();
  try {
    assert.deepEqual((await sourceFiles(folder, required)).map(entry => entry.name).sort(), required);
    assert.equal(stats.mock.callCount(), 0);
    await rm(path.join(folder, 'REPORT.md'));
    await assert.rejects(sourceFiles(folder, required), /缺少 REPORT\.md/);
    await mkdir(path.join(folder, 'REPORT.md'));
    await assert.rejects(sourceFiles(folder, required), /缺少 REPORT\.md/);
  } finally { stats.mock.restore(); syncBuiltinESMExports(); }
});
const cli = fileURLToPath(new URL('../scripts/bdd.mjs', import.meta.url));
const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true }).trim();
const commitFixture = (repo, ...args) => git(repo, '-c', 'user.name=bdd-test', '-c', 'user.email=test@example.test',
  '-c', 'commit.gpgsign=false', 'commit', ...args);
const bluePng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAN0lEQVR4nO3RMQ0AMAzEQLf8OacQ3CWbD8BHcg4Mm+7qOh340A9UiVSJVIlUiVSJVIlUiVSJVIlUiVSJMA+hxgE/8m7SpQAAAABJRU5ErkJggg==', 'base64');

const topic = '123-中文';
let seed;
after(() => { if (seed) return rm(seed.repo, { recursive: true, force: true, maxRetries: 3 }); });

async function prepareSeed(repo) {
  const dir = path.join(repo, '.bdd', topic);
  const evidence = path.join(dir, 'evidence');
  await mkdir(evidence, { recursive: true });
  git(repo, 'init', '-q', '--template=');
  git(repo, 'config', 'core.autocrlf', 'false');
  const scenario = '.bdd/modules/reports/01.feature';
  await mkdir(path.dirname(path.join(repo, scenario)), { recursive: true });
  const feature = Buffer.from('Feature: 訂單匯出\n');
  await writeFile(path.join(repo, scenario), feature);
  git(repo, 'add', '-f', '--', scenario);
  commitFixture(repo, '-qm', 'fixture');
  const [head, blob] = git(repo, 'rev-parse', 'HEAD', 'HEAD:' + scenario).split(/\r?\n/);
  await writeFile(path.join(repo, scenario), 'working tree has diverged');
  await writeFile(path.join(dir, 'verification.json'), JSON.stringify({ rounds: [{ head, scenarios: [{ path: scenario, blob, role: 'changed' }] }] }));
  await writeFile(path.join(dir, 'REPORT.md'), '報告');
  await writeFile(path.join(evidence, '輪次.txt'), 'same evidence');
  await writeFile(path.join(evidence, '輪次-2.txt'), 'same evidence');
  return { head, feature, blob };
}

async function fixture(t) {
  if (!seed) {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-native-archive-seed-'));
    seed = { repo, ready: prepareSeed(repo) };
  }
  const { head, feature, blob } = await seed.ready;
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bdd-native-archive-')));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 3 }));
  const repo = path.join(base, 'repo');
  await cp(seed.repo, repo, { recursive: true, verbatimSymlinks: true });
  const dir = path.join(repo, '.bdd', topic);
  const root = path.join(base, 'store');
  const evidence = path.join(dir, 'evidence');
  const command = async (...args) => {
    const { stdout } = await exec(process.execPath, [cli, 'archive', '--dir', dir, '--archive-root', root, ...args],
      { windowsHide: true, env: { ...process.env, BDD_WEBP_ENCODER: 'none' } });
    return JSON.parse(stdout);
  };
  const archive = (...args) => archiveCommandJson(t, archiveCommand, ['--dir', dir, '--archive-root', root, ...args]);
  return { base, repo, dir, root, evidence, feature, head, blob, command, archive };
}

test('CLI snapshots the committed Git blob and restores logical duplicates from the verified archive', async t => {
  const f = await fixture(t);
  const r = await f.command();
  assert.equal(r.commit, f.head);
  assert.equal(r.aliasCount, 1);
  assert.equal(r.webpEncoder, null);
  assert.equal(r.sha256, createHash('sha256').update(await readFile(r.archive)).digest('hex').toUpperCase());
  const to = path.join(f.base, 'restored');
  await exec(process.execPath, [cli, 'extract', '--archive', r.archive, '--to', to], { windowsHide: true });
  const folder = path.join(to, path.basename(f.dir));
  const restored = ['features/reports/01.feature', 'REPORT.md', 'verification.json', 'evidence/輪次.txt', 'evidence/輪次-2.txt'];
  const sizes = await Promise.all(restored.map(file => fs.promises.stat(path.join(folder, file))));
  assert.equal(r.sourceBytes, sizes.reduce((sum, file) => sum + file.size, 0));
  assert.equal(r.aliasCount, restored.length - r.storedFileCount);
  assert.deepEqual(await readFile(path.join(folder, 'features/reports/01.feature')), f.feature);
  for (const name of ['輪次.txt', '輪次-2.txt']) {
    assert.equal(await readFile(path.join(folder, 'evidence', name), 'utf8'), 'same evidence');
  }
});

test('archive drains bounded independent source reads and returns failures in source name order', async t => {
  const f = await fixture(t);
  const names = Array.from({ length: 8 }, (_, i) => path.join(f.evidence, 'parallel-' + i));
  await Promise.all(names.map(file => writeFile(file, 'evidence')));
  const original = fs.createReadStream;
  let active = 0, peak = 0, release, rejectWait, timeout;
  // Only another reader may release the first one; Git setup can finish much later under load.
  const secondRead = new Promise((resolve, reject) => { release = resolve; rejectWait = reject; });
  t.after(() => clearTimeout(timeout));
  const hook = t.mock.method(fs, 'createReadStream', (file, ...args) => {
    if (!names.includes(file)) return original(file, ...args);
    return (async function* () {
      peak = Math.max(peak, ++active);
      if (!timeout) timeout = setTimeout(() => rejectWait(new Error('No overlapping archive source read')), 5000);
      if (active === 2) {
        clearTimeout(timeout);
        release();
      }
      try {
        await secondRead;
        throw new Error('unreadable ' + path.basename(file));
      } finally { active--; }
    })();
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(archiveCommand(['--dir', f.dir, '--archive-root', f.root]), /unreadable parallel-0/);
    assert.ok(peak >= 2 && peak <= 4, 'concurrent reads: ' + peak);
    assert.equal(active, 0);
    assert.equal(fs.existsSync(f.root), false);
  } finally { hook.mock.restore(); syncBuiltinESMExports(); }
});

test('concurrent archives preserve both index events and supersede exactly one predecessor', async t => {
  const f = await fixture(t);
  const items = await Promise.all(['one', 'two'].map(name => f.command('--destination', path.join(f.root, name + '.zip'))));
  const events = (await readFile(items[0].index, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(events.map(e => e.event), ['created', 'created', 'status']);
  assert.equal(events[2].archive, events[0].archive);
  assert.equal(events[2].by, events[1].archive);
  assert.deepEqual(items.flatMap(i => i.superseded), [events[0].archive]);
  assert.deepEqual((await readdir(f.root)).sort(), ['index.jsonl', 'one.zip', 'two.zip']);
});

test('a small text-only report is read once for validation and again from disk for the ZIP', async t => {
  const f = await fixture(t);
  await rm(f.evidence, { recursive: true });
  const report = path.join(f.dir, 'REPORT.md'), contents = '## CHECK-1\nObserved 42\n';
  await writeFile(report, contents);
  await writeFile(path.join(f.dir, 'verification.json'), JSON.stringify({ rounds: [{ head: f.head, engineeringChecks: ['CHECK-1'] }] }));
  const archive = name => archiveCommand(['--dir', f.dir, '--archive-root', f.root, '--destination', path.join(f.root, name)]);
  const stream = fs.createReadStream, read = fs.promises.readFile;
  let reads = 0, changeOnZip = false;
  const temporary = t.mock.method(fs.promises, 'mkdtemp');
  const streamed = t.mock.method(fs, 'createReadStream', (file, ...args) => {
    if (file === report && ++reads === 2 && changeOnZip) fs.writeFileSync(report, contents.replace('42', '43'));
    return stream(file, ...args);
  });
  const buffered = t.mock.method(fs.promises, 'readFile', (file, ...args) => {
    if (file === report) reads++;
    return read(file, ...args);
  });
  t.mock.method(console, 'log', () => {});
  syncBuiltinESMExports();
  try {
    await archive('first.zip');
    assert.equal(temporary.mock.callCount(), 0, 'a text-only archive does not need a payload staging directory');
    assert.equal(reads, 2);
    reads = 0;
    changeOnZip = true;
    await assert.rejects(archive('changed.zip'), /封存內容不符.*REPORT\.md/);
    assert.equal(fs.existsSync(path.join(f.root, 'changed.zip')), false);
  } finally {
    streamed.mock.restore();
    buffered.mock.restore();
    temporary.mock.restore();
    syncBuiltinESMExports();
  }
});

test('text-only archives require populated report sections for the selected round and retain their exact bytes', async t => {
  const f = await fixture(t);
  await rm(f.evidence, { recursive: true });
  const verification = path.join(f.dir, 'verification.json'), report = path.join(f.dir, 'REPORT.md');
  const history = JSON.parse(await readFile(verification, 'utf8'));
  history.rounds[0].scenarios[0].ids = ['OR-01', 'OR-02'];
  await writeFile(verification, JSON.stringify(history));
  const content = '### OR-01 儲存\n送出訂單後顯示 42。\n\n<a id="or-02"></a>\n查詢相同訂單，回傳金額 42。\n';
  await writeFile(report, content);
  const archive = await f.archive();
  const { folder, manifest } = await expandArchive({ archive: archive.archive, to: path.join(f.base, 'restored-report') });
  assert.equal(await readFile(path.join(folder, 'REPORT.md'), 'utf8'), content);
  assert.equal(manifest.masked, true);
  assert.deepEqual(manifest.unmasked, []);
  await mkdir(f.evidence);
  const checkArchive = (...args) => archiveCommand(['--dir', f.dir, '--archive-root', f.root, ...args]);
  for (const [value, problem] of [
    ['### OR-01\n操作後讀回 42。\n### OR-02\n\n## Notes\nUnrelated text.', /OR-02/i],
    [content + '\n[附件](evidence/missing.csv)', /missing\.csv/],
  ]) {
    await writeFile(report, value);
    await assert.rejects(checkArchive(), problem);
  }
  await writeFile(report, content);
  await writeFile(path.join(f.dir, 'masking.json'), JSON.stringify({ files: { 'evidence/lost.png': { sha256: '0'.repeat(64) } } }));
  await assert.rejects(checkArchive('--allow-unmasked-reason', 'fixture'), /lost\.png/);
  await rm(path.join(f.dir, 'masking.json'));
  await writeFile(path.join(f.dir, 'screenshot.png'), bluePng);
  await assert.rejects(checkArchive(), /screenshot\.png/);
  await rm(path.join(f.dir, 'screenshot.png'));
  const subgroup = path.join(f.dir, 'batch', 'groups', 'ui', 'coordination', 'attempt-1');
  await mkdir(subgroup, { recursive: true });
  await writeFile(path.join(subgroup, 'result.json'), '{}');
  await assert.rejects(f.archive(), /各組|groups/);
});

test('dispatch text evidence binds custom report anchors and all referenced files to the recorded result', async t => {
  const f = await fixture(t);
  await rm(f.evidence, { recursive: true });
  const file = path.join(f.dir, 'verification.json');
  const history = JSON.parse(await readFile(file, 'utf8'));
  const scenario = history.rounds[0].scenarios[0];
  scenario.ids = ['SS-13'];
  await writeFile(file, JSON.stringify(history));
  const result = contractExample('result');
  result.artifacts.masking = null;
  result.scenarios[0].feature = scenario.path;
  result.scenarios[0].evidence = ['REPORT.md#%E9%87%91%E9%A1%8D'];
  const coord = path.join(f.dir, 'coordination', 'attempt-1');
  await mkdir(coord, { recursive: true });
  const persist = () => writeFile(path.join(coord, 'result.json'), JSON.stringify(result));
  async function verifyEvidence() {
    const files = await sourceFiles(f.dir);
    const entries = await Promise.all(files.map(({ name, path }) => fileEntry(name, path)));
    const { rounds } = JSON.parse(await readFile(file, 'utf8'));
    await verifyReportEvidence(entries, { files: {} }, rounds);
  }
  await persist();
  await writeFile(path.join(f.dir, 'REPORT.md'), '### 金額\n送出訂單後顯示 42。\n');
  assert.equal((await f.archive('--destination', path.join(f.root, 'scenario.zip'))).masked, true);
  result.scenarios[0].evidence.push('evidence/lost.log');
  await persist();
  await assert.rejects(verifyEvidence(), /lost\.log/);
  result.scenarios[0].evidence.pop();
  result.artifacts.masking = 'masking.json';
  await persist();
  await assert.rejects(verifyEvidence(), /masking\.json/);
  result.artifacts.masking = null;
  result.verification.roundIndex = 1;
  await persist();
  await assert.rejects(verifyEvidence(), /輪次|round/i);

  history.rounds[0].engineeringChecks = ['build-matrix'];
  history.rounds[0].scenarios = [];
  await writeFile(file, JSON.stringify(history));
  result.verification.roundIndex = 0;
  result.scenarios = [];
  result.engineeringChecks = [{ id: 'build-matrix', status: 'passed', expected: 'Generated matrix', actual: 'windows-build',
    evidence: ['REPORT.md#jobs'], reason: null }];
  await writeFile(path.join(f.dir, 'REPORT.md'), '## Jobs\nGenerated the matrix and found windows-build.\n');
  await persist();
  await verifyEvidence();
  await rename(path.join(coord, 'result.json'), path.join(f.dir, 'result.json'));
  const assignment = contractExample('assignment');
  assignment.scenarios = [];
  assignment.engineeringChecks = [{ id: 'build-matrix', path: 'build.yml', action: 'Run matrix',
    expected: 'Generated matrix', evidence: 'REPORT.md#jobs' }];
  const assigned = path.join(f.dir, 'assignment.json');
  await writeFile(assigned, JSON.stringify(assignment));
  assert.equal((await f.archive('--destination', path.join(f.root, 'engineering-root.zip'))).masked, true);
  assignment.engineeringChecks[0].evidence = 'evidence/build.log';
  await writeFile(assigned, JSON.stringify(assignment));
  await assert.rejects(verifyEvidence(), /build\.log/);
  assignment.engineeringChecks[0].evidence = 'REPORT.md#jobs';
  assignment.groupId = 'other-group';
  await writeFile(assigned, JSON.stringify(assignment));
  await assert.rejects(verifyEvidence(), /identity|身分/);
  await rm(assigned);
  const next = path.join(f.dir, 'coordination', 'attempt-2');
  await mkdir(next);
  await writeFile(path.join(next, 'result.json'), JSON.stringify({
    ...result, attempt: 2, taskStatus: 'blocked', verification: null,
    blockers: [{ reason: 'No environment', scenarioIds: [], resolution: null }],
  }));
  await assert.rejects(verifyEvidence(), /最新派工未指向最後驗證輪次/);
});

test('text evidence respects explicit screenshot retention and conditional or external evidence', async t => {
  const [plan, result] = ['assignment', 'result'].map(contractExample);
  result.artifacts.masking = null;
  const scenario = result.scenarios[0];
  const rounds = [{ scenarios: [{ path: scenario.feature, ids: [scenario.id], role: scenario.kind }] }];
  const check = async evidence => {
    plan.scenarios[0].assertions = [{ evidence }];
    const files = {
      'REPORT.md': '### SS-13\n開啟賽事後列表顯示測試名稱。',
      'verification.json': JSON.stringify({ rounds }),
      'assignment.json': JSON.stringify(plan), 'result.json': JSON.stringify(result),
    };
    const entries = Object.entries(files).map(([name, text]) => {
      const data = Buffer.from(text);
      return { name, data, sha256: createHash('sha256').update(data).digest('hex').toUpperCase() };
    });
    await verifyReportEvidence(entries, { files: {} }, rounds);
  };
  for (const evidence of ['保留含該賽事與名稱的遮罩截圖', '請附上本輪手機版遮罩截圖', 'Attach the mobile screenshot']) {
    await assert.rejects(check(evidence), /指定保留截圖/);
  }
  for (const evidence of ['不需要保留截圖，報告記錄金額', '必要時才保留遮罩截圖', '保留已回讀的 Redmine 附件截圖連結']) {
    await check(evidence);
  }
  const normalize = t.mock.method(path.posix, 'normalize');
  await check('核對金額與訂單編號');
  assert.equal(normalize.mock.calls.filter(({ arguments: [name] }) => name === 'REPORT.md').length, 0);
  scenario.evidence = ['./REPORT.md#ss-13', './REPORT.md#ss-13'];
  await check('核對金額與訂單編號');
  assert.equal(normalize.mock.calls.filter(({ arguments: [name] }) => name === './REPORT.md').length, 1);
  await assert.rejects(check(String.raw`[receipt][log\]2026]
[log\]2026]: evidence/missing.csv`), /evidence\/missing\.csv/);
  for (const separator of ['\u2028', '\u2029']) {
    const label = 'log\\' + separator + '2026';
    await assert.rejects(check('![' + label + ']\n[' + label + ']: evidence/missing.png'), /evidence\/missing\.png/);
  }
  await check(String.raw`\[label](evidence/ignored.csv) and ` + 'a long observation '.repeat(1000) + '[report](REPORT.md)');
});

let pillowSupport;
function pillowAvailable() {
  const helper = fileURLToPath(new URL('../scripts/lib/bdd_webp.py', import.meta.url));
  return pillowSupport ??= [['python'], ['python3'], ['py', '-3']].some(([exe, ...args]) => {
    const probe = spawnSync(exe, [...args, helper, 'check'], { encoding: 'utf8', windowsHide: true });
    return probe.status === 0 && JSON.parse(probe.stdout).ok;
  });
}

test('archive and recompress validate matching image bytes by extension before writing ZIP aliases', async t => {
  if (!pillowAvailable()) return t.skip('Requires Python with Pillow WebP support');
  const f = await fixture(t);
  const second = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAI0lEQVR4nGOs1nVmIAUwkaSaYVQDcYCJSHVwMKqBGEByKAEAAk8BC72JhXYAAAAASUVORK5CYII=', 'base64');
  const samples = { 'a-wrong.jpg': bluePng, 'b-first.png': bluePng, 'c-second.png': second, 'd-first-copy.png': bluePng, 'z-wrong.jpg': second };
  for (const [name, bytes] of Object.entries(samples)) await writeFile(path.join(f.evidence, name), bytes);
  const sha = bytes => createHash('sha256').update(bytes).digest('hex').toUpperCase();
  const run = async (...args) => JSON.parse((await exec(process.execPath, [cli, ...args], {
    windowsHide: true, env: { ...process.env, BDD_WEBP_ENCODER: 'pillow' },
  })).stdout);
  await archiveCommandJson(t, maskCommand, ['--dir', f.dir, '--mark', '--method', 'exempt', '--note', 'synthetic images']);
  for (const operation of ['archive', 'recompress']) {
    await t.test(operation, async () => {
      const archive = path.join(f.root, operation + '.zip');
      if (operation === 'archive') {
        const save = file => run('archive', '--dir', f.dir, '--archive-root', f.root, '--destination', file);
        const first = await save(archive);
        assert.equal(first.webpCacheHits, 0);
        const second = await save(path.join(f.root, 'cached.zip'));
        assert.equal(second.webpCacheHits, 3);
        assert.equal(second.webpConverted, 3);
        assert.ok(second.webpWorkers >= 1 && second.webpWorkers <= 4);
      } else {
        await f.command('--destination', archive); // Original ZIP deduplicates the PNG and JPEG names before conversion.
        const original = await expandArchive({ archive, to: path.join(f.base, 'original') });
        assert.equal(original.manifest.aliases['evidence/b-first.png'], 'evidence/a-wrong.jpg');
        assert.equal(original.manifest.aliases['evidence/z-wrong.jpg'], 'evidence/c-second.png');
        assert.equal((await run('recompress', '--archive', archive)).changed, true);
      }
      const { manifest, folder } = await expandArchive({ archive, to: path.join(f.base, 'restore-' + operation) });
      assert.equal(manifest.webp.encoder, 'pillow');
      assert.equal(manifest.webp.converted, 3);
      assert.deepEqual(manifest.webp.skipped, ['a-wrong.jpg', 'z-wrong.jpg'].map(name => ({ file: 'evidence/' + name, reason: 'encoder-failed' })));
      for (const [name, original] of Object.entries(samples)) {
        const saved = 'evidence/' + name.replace(/\.png$/, '.webp');
        const bytes = await readFile(path.join(folder, saved));
        const record = manifest.files[saved];
        assert.equal(record.sha256, sha(bytes));
        if (name.endsWith('.jpg')) {
          assert.equal(record.sha256, sha(original));
          assert.deepEqual(bytes, original);
        } else {
          assert.equal(record.originalName, 'evidence/' + name);
          assert.equal(record.originalSha256, sha(original));
          assert.equal(record.lossless, true);
          assert.equal(bytes.toString('ascii', 8, 12), 'WEBP');
        }
      }
      assert.equal(manifest.aliases['evidence/d-first-copy.webp'], 'evidence/b-first.webp');
      const zip = await openZip(archive);
      try {
        const physical = zip.entries.map(entry => entry.name).filter(name => /\.(jpg|png|webp)$/.test(name)).map(name => path.posix.basename(name));
        assert.deepEqual(physical.sort(), ['a-wrong.jpg', 'b-first.webp', 'c-second.webp', 'z-wrong.jpg']);
      } finally { await zip.close(); }
    });
  }
});

test('archiving the same group for different issues keeps each issue independently active', async t => {
  const f = await fixture(t);
  const archive = async (issue, label, batch, ...args) => {
    const source = path.join(f.repo, '.bdd', issue + '-topic', batch, 'groups', 'api');
    await cp(f.dir, source, { recursive: true });
    const options = ['--dir', source, '--archive-root', f.root, '--destination', path.join(f.root, label + '.zip'), ...args];
    return archiveCommandJson(t, archiveCommand, options);
  };
  const first = await archive('101', 'first', '', '--issue', '101');
  const other = await archive('202', 'other', '', '--issue', '202');
  assert.deepEqual(other.superseded, []);
  // Earlier group archives could have an empty issue, but kept the original source directory.
  const events = (await readFile(first.index, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  events[0].issue = '';
  await writeFile(first.index, events.map(event => JSON.stringify(event)).join('\n') + '\n');
  const next = await archive('101', 'next', 'release-round');
  assert.deepEqual(next.superseded, [first.archive]);
  const published = (await readFile(first.index, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(published.find(event => event.archive === next.archive && event.event === 'created').issue, '101');
});

test('restored parallel results retain usable masked evidence after WebP conversion', async t => {
  if (!pillowAvailable()) return t.skip('Requires Python with Pillow WebP support');
  const previousEncoder = process.env.BDD_WEBP_ENCODER;
  process.env.BDD_WEBP_ENCODER = 'pillow';
  t.after(() => {
    if (previousEncoder === undefined) delete process.env.BDD_WEBP_ENCODER;
    else process.env.BDD_WEBP_ENCODER = previousEncoder;
  });
  const f = await fixture(t);
  const run = async (...args) => JSON.parse((await exec(process.execPath, [cli, ...args], { cwd: f.repo })).stdout);
  const [assignment, result] = ['assignment', 'result'].map(contractExample);
  const feature = '.bdd/modules/reports/01.feature';
  for (const s of [assignment.scenarios[0], result.scenarios[0]]) s.feature = feature;
  await writeFile(path.join(f.repo, feature), 'Feature: Report\n@' + assignment.scenarios[0].id + '\nScenario: View report\n');
  commitFixture(f.repo, '-qm', 'report scenario', '--', feature);
  const head = git(f.repo, 'rev-parse', 'HEAD');
  Object.assign(assignment.target, { repo: f.repo, workDir: f.repo, head });
  assignment.outputDir = f.dir;
  await run('verification', '--dir', f.dir, '--record', '--commits', head,
    '--changed-scenarios', feature + '::' + assignment.scenarios[0].id, '--passed', '1');
  result.verification.roundIndex = 1;
  const recordedPath = 'evidence/原圖.png';
  result.scenarios[0].evidence = [recordedPath];
  result.scenarios[0].actual = 'Observed ' + recordedPath;
  await writeFile(path.join(f.dir, recordedPath), bluePng);
  await archiveCommandJson(t, maskCommand, ['--dir', f.dir, '--mark', '--pattern', '原圖.png', '--method', 'exempt', '--note', 'Solid blue fixture']);
  const attempt = path.join(f.dir, 'coordination', 'attempt-1');
  await mkdir(attempt, { recursive: true });
  const assignmentFile = path.join(attempt, 'assignment.json');
  const resultFile = path.join(attempt, 'result.json');
  await writeFile(assignmentFile, JSON.stringify(assignment));
  await writeFile(resultFile, JSON.stringify(result));
  const zip = await f.archive('--destination', path.join(f.root, 'converted.zip'));
  if (!zip.webpEncoder) return t.skip('Requires Python with Pillow WebP support');
  assert.equal(zip.webpConverted, 1);
  await rename(f.dir, path.join(f.base, 'before-extraction'));
  await expandArchive({ archive: zip.archive, to: path.dirname(f.dir) });
  const restored = JSON.parse(await readFile(resultFile, 'utf8'));
  assert.deepEqual(restored.scenarios[0].evidence, ['evidence/原圖.webp']);
  assert.equal(restored.scenarios[0].actual, result.scenarios[0].actual);
  function summary(name, expectedStatus = 0) {
    const { status, stdout } = runParallelCommand(t, parallelSummary,
      ['--assignment', assignmentFile, '--output-dir', path.join(f.base, name)]);
    assert.equal(status, expectedStatus);
    return JSON.parse(stdout);
  }
  assert.equal(summary('restored').eligibleForReview, true);
  const existingWebp = await f.archive('--destination', path.join(f.root, 'webp-only.zip'));
  assert.equal(existingWebp.webpEncoder, null);
  assert.doesNotMatch(existingWebp.warnings.join(' '), /webpUnavailable/);
  await writeFile(path.join(f.evidence, 'next.png'), bluePng);
  await archiveCommandJson(t, maskCommand, ['--dir', f.dir, '--mark', '--pattern', 'next.png', '--method', 'css']);
  const next = await f.archive('--destination', path.join(f.root, 'next.zip'));
  assert.equal(next.masked, true);
  assert.equal(next.webpConverted, 1);
  const validated = await expandArchive({ archive: next.archive, to: path.join(f.base, 'next-round') });
  assert.equal(validated.manifest.aliases['evidence/原圖.webp'], 'evidence/next.webp');
  // Older converted archives kept the original path in the result and the mapping in masking.json.
  await writeFile(resultFile, JSON.stringify(result));
  assert.equal(summary('historical').eligibleForReview, true);
  const ledgerFile = path.join(f.dir, 'masking.json');
  const ledger = JSON.parse(await readFile(ledgerFile, 'utf8'));
  const webpRecord = ledger.files['evidence/原圖.webp'];
  webpRecord.derivedFrom.name = 'evidence/unrelated.png';
  await writeFile(ledgerFile, JSON.stringify(ledger));
  function expectIssue(name, pattern) {
    assert.ok(summary(name, 1).issues.some(message => pattern.test(message)));
  }
  expectIssue('wrong-source', /Missing artifact/);
  webpRecord.derivedFrom.name = recordedPath;
  await writeFile(ledgerFile, JSON.stringify(ledger));
  await writeFile(path.join(f.evidence, '原圖.webp'), 'changed bytes');
  expectIssue('changed', /Invalid image masking/);
});

test('a malformed index or unfinished mask operation leaves the archive unpublished', async t => {
  const f = await fixture(t);
  await mkdir(f.root);
  const index = path.join(f.root, 'index.jsonl');
  const archive = path.join(f.root, 'test.zip');
  const publish = () => archiveCommand(['--dir', f.dir, '--archive-root', f.root, '--destination', archive]);
  await writeFile(index, 'bad index');
  await assert.rejects(publish(), SyntaxError);
  assert.deepEqual(await readdir(f.root), ['index.jsonl']);
  assert.equal(await readFile(index, 'utf8'), 'bad index');
  await writeFile(path.join(f.dir, 'masking.json.lock'), 'pending');
  await assert.rejects(publish(), /稍後重試/);
  assert.deepEqual(await readdir(f.root), ['index.jsonl']);
});

test('archive locations share Git discovery while checking each destination and junction', async t => {
  const f = await fixture(t);
  await mkdir(f.root);
  git(f.root, 'init', '-q', '--template=');
  await writeFile(path.join(f.root, '.gitignore'), '*.zip\n');
  const trace = path.join(f.base, 'locations.jsonl');
  const previous = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = trace;
  t.after(() => {
    if (previous === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = previous;
  });
  const check = (destination, warnings = []) => archiveLocation({
    options: { 'archive-root': f.root, destination }, worktrees: [f.repo], topic, commit: f.head, issue: '123', warnings,
  });
  const calls = async () => (await readFile(trace, 'utf8')).trim().split('\n')
    .map(s => JSON.parse(s)).filter(e => e.event === 'start').map(e => e.argv);
  const warnings = [];
  const { target } = await check(undefined, warnings);
  const first = await calls();
  assert.equal(first.filter(args => args.includes('--show-toplevel')).length, 1);
  assert.deepEqual(first.filter(args => args.includes('check-ignore')).map(args => path.resolve(args.at(-1))), [f.root, target]);
  assert.equal(warnings.length, 1);

  await mkdir(path.join(f.base, 'separate'));
  await check(path.join(f.base, 'separate', 'custom.zip'));
  assert.equal((await calls()).slice(first.length).filter(args => args.includes('--show-toplevel')).length, 2);
  const alias = path.join(f.root, 'linked');
  await fs.promises.symlink(f.repo, alias, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(check(path.join(alias, 'custom.zip')), /worktree/);
});

test('archive honors root precedence, rejects every worktree and preserves existing destinations', async t => {
  const f = await fixture(t);
  const secondary = path.join(f.base, 'other-checkout');
  git(f.repo, 'worktree', 'add', '--quiet', '--detach', secondary);
  const missing = path.join(secondary, '.bdd/missing/nested');
  const { repo, worktrees } = repository(missing);
  assert.equal(repo, secondary);
  assert.deepEqual(worktrees, [f.repo, secondary]);
  const configRoot = path.join(f.base, 'from-config');
  const envRoot = path.join(f.base, 'from-env');
  const inherited = process.env.BDD_ARCHIVE_ROOT;
  t.after(() => {
    if (inherited === undefined) delete process.env.BDD_ARCHIVE_ROOT;
    else process.env.BDD_ARCHIVE_ROOT = inherited;
  });
  delete process.env.BDD_ARCHIVE_ROOT;
  assert.equal(resolveArchiveRoot({ worktrees, outputDir: missing }).root, path.join(os.homedir(), 'bdd-archives', path.basename(f.repo)));
  const settings = { config: { archiveRoot: configRoot } };
  assert.equal(resolveArchiveRoot({ settings, worktrees }).root, configRoot);
  process.env.BDD_ARCHIVE_ROOT = envRoot;
  assert.equal(resolveArchiveRoot({ settings, worktrees }).root, envRoot);
  assert.equal(resolveArchiveRoot({ archiveRoot: f.root, settings, worktrees }).root, f.root);
  for (const tree of worktrees) {
    const destination = path.join(tree, 'sub/archive.zip');
    await assert.rejects(archiveCommand(['--dir', f.dir, '--archive-root', f.root, '--destination', destination]), /worktree/);
    assert.equal(fs.existsSync(destination), false);
  }
  const dest = path.join(f.root, 'existing.zip');
  const archiveAt = destination => archiveLocation({ options: { 'archive-root': f.root, destination }, worktrees });
  for (const name of ['', 'index.jsonl/save.zip', 'index.jsonl.lock/save.zip']) {
    await assert.rejects(archiveAt(path.join(f.root, name)), /索引/);
  }
  assert.equal(fs.existsSync(f.root), false);
  await mkdir(f.root, { recursive: true });
  const alias = path.join(f.base, 'alias');
  await fs.promises.symlink(f.root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(archiveAt(path.join(alias, 'index.jsonl', 'save.zip')), /索引/);
  await writeFile(dest, 'preserve');
  await assert.rejects(f.command('--destination', dest), /已存在/);
  assert.equal(await readFile(dest, 'utf8'), 'preserve');
});

test('archive validates masking, encoder settings and explicit exceptions before publication', async t => {
  const f = await fixture(t);
  const previousEncoder = process.env.BDD_WEBP_ENCODER;
  process.env.BDD_WEBP_ENCODER = 'none';
  t.after(() => {
    if (previousEncoder === undefined) delete process.env.BDD_WEBP_ENCODER;
    else process.env.BDD_WEBP_ENCODER = previousEncoder;
  });
  const image = 'evidence/chart.png', imagePath = path.join(f.dir, image);
  const settings = path.join(f.repo, '.bdd/config.json');
  await writeFile(imagePath, 'original');
  await assert.rejects(f.archive(), /遮罩/);
  await archiveCommandJson(t, maskCommand, ['--dir', f.dir, '--mark', '--pattern', '*.png', '--method', 'exempt', '--note', 'synthetic chart']);
  await writeFile(imagePath, 'changed');
  const args = ['--dir', f.dir, '--archive-root', f.root];
  await assert.rejects(archiveCommand(args), /遮罩/);
  const legacy = path.join(f.dir, 'evidence.zip');
  await writeFile(legacy, 'invalid ZIP to catch premature source reads');
  await assert.rejects(archiveCommand([...args, '--allow-unmasked-reason', ' ']), /理由/);
  await writeFile(settings, JSON.stringify({ webp: 'wrong' }));
  await assert.rejects(archiveCommand(args), /webp/);
  await rm(legacy);
  await rm(settings);
  assert.deepEqual(await readdir(f.base), ['repo']);
  const unmasked = await f.archive('--allow-unmasked-reason', 'local review');
  const restored = await expandArchive({ archive: unmasked.archive, to: path.join(f.base, 'restored') });
  assert.equal(restored.manifest.unmaskedReason, 'local review');
  assert.deepEqual(restored.manifest.unmasked, [image]);
  assert.match(unmasked.warnings.join('\n'), /webpUnavailable/);
  assert.match(path.basename(unmasked.archive), new RegExp('123-.*-' + f.head.slice(0, 7) + '-'));
  await writeFile(settings, JSON.stringify({ mask: { required: false }, webp: 'off', maxAttachmentBytes: 10 }));
  const off = await f.archive('--destination', path.join(f.root, 'off.zip'));
  assert.equal(off.masked, false);
  assert.equal(off.exceedsAttachmentLimit, true);
  assert.match(off.warnings.join('\n'), /未登記遮罩/);
  assert.doesNotMatch(off.warnings.join('\n'), /webpUnavailable/);
});

test('archive snapshots checked versioned features once and supports historical issue-local features', async t => {
  const f = await fixture(t);
  const record = path.join(f.dir, 'verification.json');
  const doc = JSON.parse(await readFile(record));
  const [scenario] = doc.rounds[0].scenarios;
  const save = scenarios => writeFile(record, JSON.stringify({ rounds: [{ head: f.head, scenarios }] }));
  const archive = () => archiveCommand(['--dir', f.dir, '--archive-root', f.root]);
  for (const [blob, error] of [[null, /尚未提交/], ['0'.repeat(40), /不符/]]) {
    await save([{ ...scenario, blob }]);
    await assert.rejects(archive(), error);
  }
  await save([scenario, { ...scenario, role: 'regression' }, { ...scenario, role: 'regression' }]);
  const saved = await f.archive();
  const r = await expandArchive({ archive: saved.archive, to: path.join(f.base, 'snapshots') });
  assert.deepEqual(await readdir(path.join(r.folder, 'features/reports')), ['01.feature']);
  assert.equal(r.manifest.files['features/reports/01.feature'].role, 'regression');
  assert.deepEqual(r.manifest.files['features/reports/01.feature'].roles, ['changed', 'regression']);
  const spawn = t.mock.method(childProcess, 'spawn');
  syncBuiltinESMExports();
  try {
    await assert.rejects(addSnapshots([], f.repo, f.head, [scenario, { ...scenario, blob: '0'.repeat(40) }], f.base), /版本與紀錄不符/);
    assert.equal(spawn.mock.callCount(), 0);
  } finally { spawn.mock.restore(); syncBuiltinESMExports(); }
  await save([]);
  await assert.rejects(archive(), /情境/);
  const engineeringRound = ids => writeFile(record, JSON.stringify({ rounds: [{ head: f.head, engineeringChecks: ids }] }));
  await engineeringRound([' ']);
  await assert.rejects(archive(), /工程檢查/);
  await engineeringRound(['BUILD-1']);
  const engineering = await f.archive('--destination', path.join(f.root, 'build.zip'));
  const built = await expandArchive({ archive: engineering.archive, to: path.join(f.base, 'build') });
  assert.deepEqual(built.manifest.features, []);
  assert.equal(await readFile(path.join(built.folder, 'evidence', '輪次.txt'), 'utf8'), 'same evidence');
  await save([]);
  await writeFile(path.join(f.dir, 'scenario.feature'), 'Feature: historical');
  const old = await f.archive('--destination', path.join(f.root, 'historical.zip'));
  const restored = await expandArchive({ archive: old.archive, to: path.join(f.base, 'old') });
  assert.deepEqual(restored.manifest.features, []);
  assert.equal(await readFile(path.join(restored.folder, 'scenario.feature'), 'utf8'), 'Feature: historical');
  await rm(record);
  await assert.rejects(f.archive(), /verification\.json/);
});

test('archive batches Git lookups and restores exact bytes and roles for paths sharing a blob', async t => {
  const f = await fixture(t);
  const large = Buffer.alloc(384 * 1024, 0xab);
  large.write('\n\0\n', 65535);
  const scenarios = [];
  const contents = new Map();
  for (const [i, name] of ['a', '含 空格', 'z-empty', 'z-empty-copy'].entries()) {
    const feature = '.bdd/modules/reports/' + name + '.feature';
    const bytes = i < 2 ? large : Buffer.alloc(0);
    await writeFile(path.join(f.repo, feature), bytes);
    scenarios.push({ path: feature, role: i % 2 ? 'regression' : 'changed' });
    contents.set(feature, bytes);
  }
  git(f.repo, 'add', '-f', '--', ...scenarios.map(s => s.path));
  commitFixture(f.repo, '-qm', 'shared blobs');
  const [head, ...blobs] = git(f.repo, 'rev-parse', 'HEAD', ...scenarios.map(s => 'HEAD:' + s.path)).split(/\r?\n/);
  scenarios.forEach((scenario, i) => { scenario.blob = blobs[i]; });
  const verification = path.join(f.dir, 'verification.json');
  const save = () => writeFile(verification, JSON.stringify({ rounds: [{ head, scenarios }] }));
  await save();
  const trace = path.join(f.base, 'git-trace.jsonl');
  const { stdout } = await exec(process.execPath, [cli, 'archive', '--dir', f.dir, '--archive-root', f.root], {
    windowsHide: true, env: { ...process.env, GIT_TRACE2_EVENT: trace },
  });
  const events = (await readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const calls = events.filter(event => event.event === 'start').map(event => event.argv);
  const batchCommand = events.find(event => event.event === 'start' && event.argv.includes('--batch-command'));
  const oldGit = events.some(event => event.sid === batchCommand?.sid && event.event === 'exit' && event.code === 129);
  assert.deepEqual(calls.filter(args => args.includes('cat-file')).map(args => args.slice(args.indexOf('cat-file'))),
    [['cat-file', '--batch-command', '--buffer'], ...(oldGit ? [['cat-file', '--batch-check'], ['cat-file', '--batch']] : [])]);
  assert.equal(calls.filter(args => args.includes('rev-parse') && args.includes('--verify')).length, 0);
  const { manifest, folder } = await expandArchive({ archive: JSON.parse(stdout).archive, to: path.join(f.base, 'restore-batch') });
  for (const { path: feature, blob, role } of scenarios) {
    const name = feature.replace('.bdd/modules/', 'features/');
    assert.equal(manifest.files[name].role, role);
    assert.equal(manifest.files[name].blob, blob);
    assert.deepEqual(await readFile(path.join(folder, name)), contents.get(feature));
  }
  // A failed staging write must stop the producer even when more bytes are waiting on stdout.
  const staging = path.join(f.base, 'failed-stage');
  await mkdir(staging);
  const occupied = path.join(staging, 'snapshot-' + scenarios[0].blob);
  await writeFile(occupied, 'existing file');
  await assert.rejects(addSnapshots([], f.repo, head, scenarios, staging), { code: 'EEXIST' });
  assert.equal(await readFile(occupied, 'utf8'), 'existing file');
  const occupiedSmall = path.join(staging, 'snapshot-' + scenarios[2].blob);
  await writeFile(occupiedSmall, 'existing small file');
  const stageWrite = t.mock.method(fs.promises, 'writeFile');
  syncBuiltinESMExports();
  try {
    await assert.rejects(addSnapshots([], f.repo, head, [scenarios[2]], staging), { code: 'EEXIST' });
    assert.ok(Buffer.isBuffer(stageWrite.mock.calls[0].arguments[1]), 'a complete frame is written as bytes');
  } finally { stageWrite.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(await readFile(occupiedSmall, 'utf8'), 'existing small file');
  for (const revision of ['absent-revision', head + '\n' + head, head + '\r' + head, head + '\0' + head]) {
    await assert.rejects(addSnapshots([], f.repo, revision, scenarios, staging), /受測 commit/);
  }
  scenarios[2].blob = scenarios[0].blob;
  await save();
  await assert.rejects(f.command('--destination', path.join(f.root, 'wrong.zip')), /z-empty\.feature/);
  assert.equal((await readdir(f.root)).includes('wrong.zip'), false);
});

test('archive falls back for an unknown batch command and rejects truncated blob responses', async t => {
  const f = await fixture(t);
  const { rounds } = JSON.parse(await readFile(path.join(f.dir, 'verification.json')));
  const { scenarios } = rounds[0];
  const spawn = childProcess.spawn;
  let script = 'process.stderr.write("error: unknown option \'batch-command\'\\n"); process.exitCode = 129';
  const modes = [];
  const mock = t.mock.method(childProcess, 'spawn', (file, args, options) => {
    modes.push(args.slice(args.indexOf('cat-file') + 1));
    if (args.includes('--batch-command')) return spawn(process.execPath, ['-e', script], options);
    return spawn(file, args, options);
  });
  syncBuiltinESMExports();
  try {
    const entries = [];
    await addSnapshots(entries, f.repo, f.head, scenarios, f.base, { privateStaging: true });
    assert.deepEqual(entries[0].data, f.feature);
    assert.deepEqual(modes, [['--batch-command', '--buffer'], ['--batch']]);
    modes.length = 0;
    const header = JSON.stringify(scenarios[0].blob + ' blob ' + f.feature.length + '\n');
    script = `const input = require('node:readline').createInterface({ input: process.stdin });
      input.on('line', line => {
        if (line.startsWith('info ')) process.stdout.write(${header});
        if (line.startsWith('contents ')) { process.stdout.write(${header} + 'x'); process.exitCode = 1; }
      });`;
    await assert.rejects(addSnapshots([], f.repo, f.head, scenarios, f.base, { privateStaging: true }), /Git blob 資料提前結束/);
    assert.deepEqual(modes, [['--batch-command', '--buffer']]);
    modes.length = 0;
    const largeHeader = JSON.stringify(scenarios[0].blob + ' blob 2147483649\n');
    script = `const input = require('node:readline').createInterface({ input: process.stdin });
      input.on('line', line => {
        if (line.startsWith('info ')) process.stdout.write(${largeHeader});
        if (line.startsWith('contents ')) process.stdout.end();
      });`;
    const repeated = [scenarios[0], { ...scenarios[0], path: 'copies/copy.feature' }];
    await assert.rejects(addSnapshots([], f.repo, f.head, repeated, f.base), /位元組上限/);
    assert.deepEqual(modes, [['--batch-command', '--buffer']]);
    modes.length = 0;
    script = 'process.stderr.write("error: unknown option \'other\'\\n"); process.exitCode = 129';
    await assert.rejects(addSnapshots([], f.repo, f.head, scenarios, f.base), /無法核對受測 commit/);
    assert.deepEqual(modes, [['--batch-command', '--buffer']]);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('archive checks all paths across multiple pipe buffers before staging a shared blob', async t => {
  const f = await fixture(t);
  const { blob } = f;
  const scenarios = Array.from({ length: 1600 }, (_, i) => ({ path: 'shared-scenario-' + i + '.feature', blob }));
  const tree = execFileSync('git', ['mktree'], { cwd: f.repo, encoding: 'utf8',
    input: scenarios.map(s => '100644 blob ' + blob + '\t' + s.path + '\n').join('') }).trim();
  const commit = git(f.repo, '-c', 'user.name=fixture', '-c', 'user.email=test@example.test',
    '-c', 'commit.gpgsign=false', 'commit-tree', tree, '-m', 'many shared paths');
  const entries = [];
  await addSnapshots(entries, f.repo, commit, scenarios, f.base, { privateStaging: true });
  assert.equal(entries.length, scenarios.length);
  assert.deepEqual(entries[0].data, f.feature);
  assert.ok(entries.every(entry => entry.data === entries[0].data));
  scenarios.at(-1).blob = '0'.repeat(blob.length);
  await assert.rejects(addSnapshots([], f.repo, commit, scenarios, f.base), /shared-scenario-1599\.feature/);
  assert.ok(!fs.existsSync(path.join(f.base, 'snapshot-' + blob)), 'no earlier blob was staged');
});

test('archive writes small Git blobs directly to ZIP within a shared budget and stages only the overflow', async t => {
  const f = await fixture(t);
  const limit = 64 * 1024;
  const contents = new Map([['large', Buffer.alloc(limit + 1)]]);
  for (let i = 0; i < 16; i++) {
    const bytes = Buffer.alloc(limit, i);
    contents.set('small-' + i, bytes);
    if (i === 0) contents.set('duplicate', bytes);
  }
  contents.set('overflow', Buffer.from('x'));
  const scenarios = [];
  for (const [name, bytes] of contents) {
    const feature = '.bdd/modules/reports/' + name + '.feature';
    await writeFile(path.join(f.repo, feature), bytes);
    scenarios.push({ path: feature, role: 'changed' });
  }
  git(f.repo, 'add', '-f', '--', ...scenarios.map(s => s.path));
  commitFixture(f.repo, '-qm', 'mixed size features');
  const [head, ...blobs] = git(f.repo, 'rev-parse', 'HEAD', ...scenarios.map(s => 'HEAD:' + s.path)).split(/\r?\n/);
  scenarios.forEach((scenario, i) => { scenario.blob = blobs[i]; });
  await writeFile(path.join(f.dir, 'verification.json'), JSON.stringify({ rounds: [{ head, scenarios }] }));

  const staged = [];
  const write = fs.promises.writeFile;
  const writer = t.mock.method(fs.promises, 'writeFile', (file, ...args) => {
    if (path.basename(file).startsWith('snapshot-')) staged.push(path.basename(file));
    return write(file, ...args);
  });
  const output = t.mock.method(console, 'log', () => {});
  syncBuiltinESMExports();
  try {
    await archiveCommand(['--dir', f.dir, '--archive-root', f.root]);
  } finally {
    writer.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(staged, ['snapshot-' + blobs[0], 'snapshot-' + blobs.at(-1)]);
  const { archive } = JSON.parse(output.mock.calls[0].arguments[0]);
  const { folder, manifest } = await expandArchive({ archive, to: path.join(f.base, 'restored-budget') });
  assert.equal(manifest.aliases['features/reports/small-0.feature'], 'features/reports/duplicate.feature');
  for (const { path: feature, blob } of scenarios) {
    const name = feature.replace('.bdd/modules/', 'features/');
    const bytes = contents.get(path.basename(feature, '.feature'));
    assert.equal(manifest.files[name].blob, blob);
    assert.equal(manifest.files[name].size, bytes.length);
    assert.equal(manifest.files[name].sha256, createHash('sha256').update(bytes).digest('hex').toUpperCase());
    assert.deepEqual(await readFile(path.join(folder, name)), bytes);
  }
});

test('archive reports Git exit diagnostics separately from a missing Git executable', async t => {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bdd-git-diagnostics-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const env = { ...process.env, LC_ALL: 'C', GIT_CEILING_DIRECTORIES: path.dirname(base) };
  async function diagnostic(dir, environment, expected) {
    await assert.rejects(exec(process.execPath, [cli, 'archive', '--dir', dir], { cwd: base, env: environment }), error => {
      assert.equal(error.code, 1);
      assert.equal(error.stdout, '');
      const message = JSON.parse(error.stderr).error;
      assert.ok(message.includes(dir));
      assert.match(message, /git rev-parse/);
      assert.match(message, expected);
      return true;
    });
  }
  await diagnostic(base, env, /128[\s\S]*not a git repository/i);
  const withoutGit = Object.fromEntries(Object.entries(env).filter(([key]) => key.toLowerCase() !== 'path'));
  await diagnostic(base, { ...withoutGit, PATH: base }, /ENOENT/);
});

test('archive flattens evidence.zip without replacing loose files that have different content', async t => {
  const f = await fixture(t);
  const legacy = path.join(f.dir, 'evidence.zip');
  const name = 'legacy.txt', data = Buffer.from('old evidence');
  await writeZip(legacy, [{ name, data }]);
  const loose = path.join(f.evidence, name);
  await writeFile(loose, 'other');
  await assert.rejects(f.archive(), /不同|覆蓋/);
  assert.equal(await readFile(loose, 'utf8'), 'other');
  await writeFile(loose, data);
  const saved = await f.archive();
  const restored = await expandArchive({ archive: saved.archive, to: path.join(f.base, 'restored') });
  assert.deepEqual(restored.manifest.flattenedFrom, ['evidence.zip']);
  assert.equal(Object.hasOwn(restored.manifest.files, 'evidence.zip'), false);
  assert.deepEqual(await readFile(path.join(restored.folder, 'evidence', name)), data);
});
