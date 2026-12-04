import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Readable } from 'node:stream';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import { openZip, writeZip } from '../scripts/lib/zip-io.mjs';
import { openReader } from '../scripts/lib/zip-runtime.mjs';
import { expandArchive, planArchiveInventory, stageEntry } from '../scripts/lib/extract.mjs';

function fixture(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-extract-test-')));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  return { archive: path.join(dir, 'old.zip'), to: path.join(dir, 'restored') };
}

const data = Buffer.from('原始測試內容');
const hash = createHash('sha256').update(data).digest('hex').toUpperCase();
function archiveEntries() {
  const manifest = { topic: 'legacy-topic', legacy: true, aliases: { 'copy.txt': 'source.txt' },
    files: { 'source.txt': { sha256: hash }, 'copy.txt': { sha256: hash } } };
  return [{ name: 'topic/source.txt', data },
    { name: 'topic/bdd-manifest.json', data: Buffer.from(JSON.stringify(manifest)) }];
}

let historicalZip;
async function writeHistoricalZip(archive) {
  if (historicalZip) return fs.writeFileSync(archive, historicalZip, { flag: 'wx' });
  await writeZip(archive, archiveEntries());
  historicalZip = fs.readFileSync(archive);
}

test('large staged ZIP payloads group small decompressor chunks into bounded disk writes', async t => {
  const { to, archive } = fixture(t);
  const chunk = Buffer.alloc(16 * 1024, 61);
  const chunks = Array(512).fill(chunk);
  // Mark the boundary between two 1 MiB batches so reordered writes are visible on disk.
  chunks[63] = Buffer.alloc(chunk.length, 21);
  chunks[64] = Buffer.alloc(chunk.length, 87);
  const size = chunks.length * chunk.length;
  const counter = { writes: 0 };
  const output = fs.createWriteStream;
  t.mock.method(fs, 'createWriteStream', (file, options) => output(file, { ...options, fs: {
    ...options.fs,
    write(...args) { counter.writes++; return fs.write(...args); },
    writev(...args) { counter.writes++; return fs.writev(...args); },
  } }));
  // Known digest of the 8 MiB fixture with the two boundary markers above.
  const expected = 'C26483F98E78F5E57E9F10AB8C94E1A1F6CFF997D1FAB9161BE02D58DDD593A0';
  const digest = await stageEntry({ size, open: () => Readable.from(chunks) }, to);
  assert.equal(digest, expected);
  assert.equal(fs.statSync(to).size, size);
  const staged = await fs.promises.open(to);
  try {
    const boundary = Buffer.alloc(2);
    const { bytesRead } = await staged.read(boundary, 0, 2, 64 * chunk.length - 1);
    assert.equal(bytesRead, 2);
    assert.deepEqual([...boundary], [21, 87]);
  } finally { await staged.close(); }
  assert.ok(counter.writes > 0 && counter.writes < 64, 'writes: ' + counter.writes);
  await writeZip(archive, [{ name: 'large', path: to, compress: false }]);
  const zip = await openZip(archive);
  const opened = t.mock.method(zip.entries[0], 'open');
  let timeout;
  try {
    await assert.rejects(stageEntry(zip.entries[0], to), { code: 'EEXIST' });
    assert.equal(opened.mock.callCount(), 0);
  } finally {
    try {
      await Promise.race([zip.close(), new Promise((_, reject) => {
        timeout = setTimeout(() => reject(Error('ZIP reader retained after EEXIST')), 2000);
      })]);
    } finally { clearTimeout(timeout); }
  }
  await assert.rejects(stageEntry({ size, open() { throw Error('input unavailable'); } }, to + '-failed'), /input unavailable/);
  assert.equal(fs.existsSync(to + '-failed'), false);
});

test('small staged payloads use one exclusive file write after consuming all verified bytes', async t => {
  const { to } = fixture(t);
  const bytes = Buffer.from([0, 255, 7, 2]);
  const entry = chunks => ({ size: bytes.length, name: 'sample', chunks: () => chunks,
    open() { assert.fail('small payload needs no stream wrapper'); } });
  const writer = t.mock.method(fs.promises, 'writeFile');
  const streams = t.mock.method(fs, 'createWriteStream');
  const expected = createHash('sha256').update(bytes).digest('hex').toUpperCase();
  assert.equal(await stageEntry(entry([bytes.subarray(0, 2), bytes.subarray(2)]), to), expected);
  assert.deepEqual(fs.readFileSync(to), bytes);
  assert.equal(writer.mock.callCount(), 1);
  assert.equal(streams.mock.callCount(), 0);
  await assert.rejects(stageEntry(entry([bytes]), to), { code: 'EEXIST' });
  await assert.rejects(stageEntry(entry([bytes, bytes]), to + '-bad'), /size mismatch/);
  assert.equal(fs.existsSync(to + '-bad'), false);
});

test('inventory checks shared parent chains once and detects ancestor file conflicts', async t => {
  const to = process.cwd();
  const shared = path.join(to, 'topic', 'reports', 'daily');
  const entries = Array.from({ length: 20 }, (_, i) => ({ name: 'topic/reports/daily/part-' + i, size: 1 }));
  const join = t.mock.method(path, 'join');
  const dirname = path.dirname;
  let parentWalks = 0;
  t.mock.method(path, 'dirname', file => {
    if (file === shared) parentWalks++;
    return dirname(file);
  });
  const inventory = await planArchiveInventory(entries, to);
  assert.equal(inventory.files.size, 20);
  assert.equal(join.mock.calls.filter(({ arguments: parts }) => parts[0] === to && parts.includes('reports')).length, 1);
  assert.equal(parentWalks, 1);
  parentWalks = 0;
  await planArchiveInventory(entries.map(item => ({ ...item, name: item.name + '/child' })), to);
  assert.equal(parentWalks, 1, 'cousins share verified ancestor directories');
  parentWalks = 0;
  const deep = { name: 'unrelated/' + 'deep/'.repeat(40) + 'file', size: 1 };
  await planArchiveInventory([deep, ...entries], to);
  assert.equal(parentWalks, 1, 'an unusually deep entry must not evict ordinary siblings');
  await assert.rejects(planArchiveInventory([...entries, { name: 'topic/reports', size: 0 }], to), /檔案與目錄路徑衝突/);
  await assert.rejects(planArchiveInventory(entries, to, { maxOutputBytes: 19 }), /位元組上限/);
});

test('one-chunk manifests decode the original payload after validating the declared size', async t => {
  const note = '範例' + 'x'.repeat(8192);
  const header = Buffer.from(JSON.stringify({ topic: 'sample', note }));
  const split = header.indexOf('範') + 1;
  const concat = t.mock.method(Buffer, 'concat');
  const inventory = (chunks, size = header.length) => planArchiveInventory([{
    name: 'sample/bdd-manifest.json', size, open: () => chunks,
  }], process.cwd());
  assert.equal((await inventory([header])).manifest.note, note);
  assert.equal(concat.mock.callCount(), 0);
  const chunks = [header.subarray(0, split), header.subarray(split)];
  assert.equal((await inventory(chunks)).manifest.note, note);
  assert.equal(concat.mock.callCount(), 0);
  await assert.rejects(inventory([header], header.length - 1), /實際大小/);
  await assert.rejects(inventory(chunks, header.length + 1), /實際大小/);
});

test('restoring a deep missing directory checks its ancestors once before creation', async t => {
  const opts = fixture(t);
  fs.mkdirSync(opts.to);
  const depth = 12;
  const entry = 'folder/'.repeat(depth) + 'file.txt';
  await writeZip(opts.archive, [{ name: entry, data }]);
  const lstat = fs.lstatSync;
  let probes = 0;
  t.mock.method(fs, 'lstatSync', (file, ...options) => {
    if (file === opts.to) probes++;
    return lstat(file, ...options);
  });
  assert.equal((await expandArchive(opts)).written, 1);
  assert.deepEqual(fs.readFileSync(path.join(opts.to, entry)), data);
  // Each newly created directory still rechecks the entire path against replacement.
  assert.ok(probes <= depth + 8, 'destination lstat calls: ' + probes);
});

test('restores historical topic and independent alias files, skipping identical data on retry', async t => {
  const opts = fixture(t);
  await writeHistoricalZip(opts.archive);
  const restored = await expandArchive(opts);
  assert.equal(restored.folder, path.join(opts.to, 'topic'));
  assert.equal(restored.verifiedFiles, 2);
  assert.equal(restored.written, 1);
  assert.equal(restored.restoredAliases, 1);
  const source = path.join(restored.folder, 'source.txt');
  const copy = path.join(restored.folder, 'copy.txt');
  assert.equal(restored.hashes[copy], hash);
  assert.equal(fs.existsSync(path.join(restored.folder, 'bdd-manifest.json')), false);
  assert.deepEqual(await expandArchive({ ...opts, summaryOnly: true }), {
    archive: opts.archive, destination: opts.to, folder: restored.folder, hasManifest: true,
    written: 0, restoredAliases: 0, skippedIdentical: 2, verifiedFiles: 2,
  });
  fs.writeFileSync(copy, 'edited');
  await assert.rejects(expandArchive(opts), /不覆蓋/);
  assert.deepEqual(fs.readFileSync(source), data);
  assert.equal(fs.readFileSync(copy, 'utf8'), 'edited');
});

test('identical restores verify legacy payloads and manifest aliases without writing staged bytes', async t => {
  for (const format of ['legacy', 'schema-2']) {
    await t.test(format, async t => {
      const opts = fixture(t);
      const entries = Array.from({ length: 8 }, (_, i) => ({
        name: 'topic/file-' + i, data: Buffer.alloc(4096, i), compress: false,
      }));
      let count = entries.length, payloadReads;
      if (format === 'schema-2') {
        const files = Object.fromEntries(entries.map(e => [path.posix.basename(e.name),
          { sha256: createHash('sha256').update(e.data).digest('hex') }]));
        files['alias'] = files['file-0'];
        files['another-alias'] = files['file-0'];
        const manifest = { topic: 'topic', schema: 2, files, aliases: { alias: 'file-0', 'another-alias': 'file-0' } };
        entries.push({ name: 'topic/bdd-manifest.json', data: Buffer.from(JSON.stringify(manifest)) });
        count += 2;
      }
      await writeZip(opts.archive, entries);
      if (format === 'schema-2') {
        const raw = await openReader(opts.archive);
        for await (const _ of raw.eachEntry()) { /* close the probe */ }
        payloadReads = t.mock.method(Object.getPrototypeOf(raw), 'openReadStreamPromise');
      }
      const first = await expandArchive(opts);
      assert.equal(first.writtenPaths.length, count);
      if (payloadReads) {
        assert.equal(payloadReads.mock.calls.filter(call => call.arguments[0].fileName === 'topic/file-0').length, 1);
        assert.equal(first.restoredAliases, 2);
      }
      const write = fs.createWriteStream;
      let stagedBytes = 0;
      t.mock.method(fs, 'createWriteStream', (...args) => {
        const out = write(...args);
        out.on('close', () => { stagedBytes += out.bytesWritten; });
        return out;
      });
      const smallWrite = t.mock.method(fs.promises, 'writeFile');
      const copy = t.mock.method(fs, 'copyFileSync');
      const again = await expandArchive(opts);
      assert.equal(again.skippedIdentical, count);
      assert.equal(smallWrite.mock.callCount(), 0);
      assert.deepEqual(again.hashes, first.hashes);
      assert.equal(stagedBytes, 0);
      assert.equal(copy.mock.callCount(), 0);
      // A matching destination must never hide a corrupt source payload.
      const bytes = fs.readFileSync(opts.archive);
      const start = bytes.indexOf(entries[5].data);
      assert.notEqual(start, -1);
      bytes[start] ^= 1;
      fs.writeFileSync(opts.archive, bytes);
      await assert.rejects(expandArchive(opts), /CRC32/);
      assert.equal(stagedBytes, 0);
      if (format === 'schema-2') {
        const header = entries.at(-1), manifest = JSON.parse(header.data);
        manifest.files.alias.sha256 = '0'.repeat(64);
        header.data = Buffer.from(JSON.stringify(manifest));
        fs.unlinkSync(opts.archive);
        await writeZip(opts.archive, entries);
        await assert.rejects(expandArchive(opts), /還原後內容不符/);
        assert.equal(stagedBytes, 0);
      }
    });
  }
});

test('an alias that disappears during publication is restored from the verified archive', async t => {
  const opts = fixture(t);
  await writeHistoricalZip(opts.archive);
  const folder = path.join(opts.to, 'topic');
  fs.mkdirSync(folder, { recursive: true });
  const source = path.join(folder, 'source.txt'), alias = path.join(folder, 'copy.txt');
  fs.writeFileSync(alias, data);
  const link = fs.linkSync;
  t.mock.method(fs, 'linkSync', (from, to) => {
    link(from, to);
    if (to === source) {
      fs.writeFileSync(source, 'concurrent edit');
      fs.unlinkSync(alias);
    }
  });
  const result = await expandArchive(opts);
  assert.equal(result.restoredAliases, 1);
  assert.equal(fs.readFileSync(source, 'utf8'), 'concurrent edit');
  assert.deepEqual(fs.readFileSync(alias), data);
});

test('a fresh destination skips the payload prescan and preserves a concurrently created file', async t => {
  const opts = fixture(t);
  await writeHistoricalZip(opts.archive);
  const folder = path.join(opts.to, 'topic');
  const source = path.join(folder, 'source.txt');
  const mkdir = fs.mkdirSync, lstat = fs.lstatSync;
  let destinationCreated = false, earlySourceChecks = 0;
  t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (file === source && !destinationCreated) earlySourceChecks++;
    return lstat(file, ...args);
  });
  t.mock.method(fs, 'mkdirSync', (dir, ...args) => {
    if (dir === opts.to && !destinationCreated) {
      mkdir(folder, { recursive: true });
      fs.writeFileSync(source, 'concurrent edit');
      destinationCreated = true;
    }
    return mkdir(dir, ...args);
  });
  await assert.rejects(expandArchive(opts), /不覆蓋/);
  assert.equal(earlySourceChecks, 0);
  assert.equal(fs.readFileSync(source, 'utf8'), 'concurrent edit');
  assert.deepEqual(fs.readdirSync(opts.to), ['topic']);
  assert.deepEqual(fs.readdirSync(folder), ['source.txt']);
});

test('a pre-existing file of a different size stops restore before staging unrelated payloads', async t => {
  const opts = fixture(t);
  await writeZip(opts.archive, [{ name: 'fresh', data }, { name: 'existing', data }]);
  fs.mkdirSync(opts.to);
  fs.writeFileSync(path.join(opts.to, 'existing'), 'x');
  const staging = t.mock.method(fs, 'mkdtempSync');
  await assert.rejects(expandArchive(opts), /不覆蓋/);
  assert.equal(staging.mock.callCount(), 0);
  assert.deepEqual(fs.readdirSync(opts.to), ['existing']);
});

test('a synchronous restore prescan shares the parent check for adjacent siblings', async t => {
  const opts = fixture(t);
  const folder = path.join(opts.to, 'group');
  fs.mkdirSync(folder, { recursive: true });
  await writeZip(opts.archive, Array.from({ length: 48 }, (_, i) => ({ name: 'group/' + i, data })));
  const lstat = fs.lstatSync, stage = fs.mkdtempSync;
  let scanning = true, probes = 0;
  t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (scanning && file === folder) probes++;
    return lstat(file, ...args);
  });
  t.mock.method(fs, 'mkdtempSync', (...args) => { scanning = false; return stage(...args); });
  assert.equal((await expandArchive(opts)).written, 48);
  assert.equal(probes, 1);
});

test('restore overlaps four independent payloads and drains failures in archive order', async t => {
  const opts = fixture(t);
  await writeZip(opts.archive, Array.from({ length: 8 }, (_, i) => ({ name: 'file-' + i, data })));
  const open = fs.promises.open, write = fs.promises.writeFile;
  const ids = new Map();
  t.mock.method(fs.promises, 'open', async (file, ...args) => {
    const handle = await open(file, ...args);
    if (args[0] === 'wx') ids.set(handle, Number(path.basename(file)));
    return handle;
  });
  let active = 0, peak = 0;
  const entered = [], finished = [];
  let release, ready;
  const paused = new Promise(resolve => { release = resolve; });
  const fourWrites = new Promise(resolve => { ready = resolve; });
  t.mock.method(fs.promises, 'writeFile', async (handle, ...args) => {
    const id = ids.get(handle);
    entered.push(id);
    peak = Math.max(peak, ++active);
    if (active === 4) ready();
    try {
      await paused;
      if (id === 1 || id === 3) {
        await write(handle, Buffer.from('partial'));
        throw new Error('payload ' + id);
      }
      return await write(handle, ...args);
    } finally { active--; finished.push(id); }
  });
  const restored = assert.rejects(expandArchive(opts), /payload 1/);
  let timeout;
  try { await Promise.race([fourWrites, new Promise(resolve => { timeout = setTimeout(resolve, 2000); })]); }
  finally { clearTimeout(timeout); release(); }
  await restored;
  assert.equal(peak, 4);
  assert.equal(active, 0);
  assert.deepEqual(entered.sort(), [0, 1, 2, 3]);
  assert.deepEqual(finished.sort(), entered);
  assert.equal(fs.existsSync(opts.to), false);
});

test('rollback retains a new file at a path another writer replaced after publication', async t => {
  const opts = fixture(t);
  await writeZip(opts.archive, ['first', 'last'].map(name => ({ name, data })));
  const link = fs.linkSync, first = path.join(opts.to, 'first');
  t.mock.method(fs, 'linkSync', (from, to) => {
    if (to !== first) throw new Error('later failure');
    link(from, to);
    fs.renameSync(to, to + '.saved');
    fs.writeFileSync(to, 'new file');
  });
  await assert.rejects(expandArchive(opts), /發布期間還原檔已變動/);
  assert.equal(fs.readFileSync(first, 'utf8'), 'new file');
  assert.deepEqual(fs.readFileSync(first + '.saved'), data);
  assert.equal(fs.existsSync(path.join(opts.to, 'last')), false);
});

test('exclusive copy restore keeps another writer’s replacement and can retry with the archived time', async t => {
  const opts = fixture(t);
  const mtime = new Date(2020, 4, 20, 12);
  await writeZip(opts.archive, ['item', 'last'].map(name => ({ name, data, mtime })));
  const target = path.join(opts.to, 'item');
  let failLater = false;
  t.mock.method(fs, 'linkSync', (from, to) => {
    if (failLater && path.basename(to) === 'last') throw new Error('later failure');
    throw Object.assign(Error('cross device'), { code: 'EXDEV' });
  });
  const open = fs.promises.open;
  const hook = t.mock.method(fs.promises, 'open', async (file, ...args) => {
    const handle = await open(file, ...args);
    if (file === target) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        await sync();
        fs.renameSync(target, target + '.saved');
        fs.writeFileSync(target, 'another job');
      };
    }
    return handle;
  });
  syncBuiltinESMExports();
  try { await assert.rejects(expandArchive(opts), /發布期間.*變動/); }
  finally { hook.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(fs.readFileSync(target, 'utf8'), 'another job');
  fs.unlinkSync(target);
  failLater = true;
  await assert.rejects(expandArchive(opts), /later failure/);
  assert.equal(fs.existsSync(target), false);
  failLater = false;
  assert.equal((await expandArchive(opts)).written, 2);
  assert.deepEqual(fs.readFileSync(target), data);
  assert.equal(fs.statSync(target).mtimeMs, mtime.valueOf());
});

test('restore rejects a changed staged payload and keeps the new staging contents', async t => {
  const opts = fixture(t);
  await writeZip(opts.archive, ['first', 'second'].map(name => ({ name, data })));
  const link = fs.linkSync;
  let changed;
  t.mock.method(fs, 'linkSync', (from, to) => {
    link(from, to);
    if (path.basename(to) === 'first') {
      changed = path.join(path.dirname(from), '1');
      fs.writeFileSync(changed, 'independent edit');
    }
  });
  await assert.rejects(expandArchive(opts), /解壓暫存檔已變動/);
  assert.equal(fs.readFileSync(changed, 'utf8'), 'independent edit');
  for (const name of ['first', 'second']) assert.equal(fs.existsSync(path.join(opts.to, name)), false);
});

test('CRC failure before exclusive creation preserves a preexisting staging name', async t => {
  const opts = fixture(t);
  await writeZip(opts.archive, [{ name: 'item', data }]);
  const bytes = fs.readFileSync(opts.archive);
  const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  assert.ok(central > 0);
  bytes[central + 16] ^= 1;
  fs.writeFileSync(opts.archive, bytes);
  let foreign;
  const make = fs.mkdtempSync;
  t.mock.method(fs, 'mkdtempSync', (...args) => {
    const dir = make(...args);
    foreign = path.join(dir, '0');
    fs.writeFileSync(foreign, 'another writer');
    return dir;
  });
  await assert.rejects(expandArchive(opts), /CRC32/);
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'another writer');
  assert.equal(fs.existsSync(path.join(opts.to, 'item')), false);
});

test('a staged path replaced before its first path stat cannot be adopted or published', async t => {
  const opts = fixture(t);
  await writeZip(opts.archive, [{ name: 'item', data }]);
  const stat = fs.lstatSync;
  let foreign;
  t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (!foreign && path.basename(file) === '0' && path.basename(path.dirname(file)).startsWith('.bdd-extract-')) {
      foreign = file;
      fs.renameSync(file, file + '-original');
      fs.writeFileSync(file, 'another writer');
    }
    return stat(file, ...args);
  });
  await assert.rejects(expandArchive(opts), /解壓暫存檔已變動/);
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'another writer');
  assert.deepEqual(fs.readFileSync(foreign + '-original'), data);
  assert.equal(fs.existsSync(path.join(opts.to, 'item')), false);
});

test('restore cleanup keeps replacement directories and unrelated staging entries', async t => {
  for (const kind of ['stage-replaced', 'extra-file', 'target-replaced']) await t.test(kind, async t => {
    const opts = fixture(t);
    await writeZip(opts.archive, [{ name: 'folder/file', data }]);
    const root = path.dirname(opts.to);
    let keep;
    t.mock.method(fs, 'linkSync', (from, to) => {
      const dir = kind === 'target-replaced' ? path.dirname(to) : path.dirname(from);
      if (kind !== 'extra-file') {
        fs.renameSync(dir, path.join(root, 'formerly-owned'));
        fs.mkdirSync(dir);
      }
      keep = dir;
      if (kind !== 'target-replaced') fs.writeFileSync(path.join(dir, 'another-job'), 'preserve');
      throw new Error('publication interrupted');
    });
    await assert.rejects(expandArchive(opts), /publication interrupted/);
    assert.ok(fs.statSync(keep).isDirectory());
    if (kind !== 'target-replaced') assert.equal(fs.readFileSync(path.join(keep, 'another-job'), 'utf8'), 'preserve');
  });
});

test('checks the shared parent once between publishing a source and its alias', async t => {
  const opts = fixture(t);
  await writeHistoricalZip(opts.archive);
  const folder = path.join(opts.to, 'topic');
  const source = path.join(folder, 'source.txt');
  const alias = path.join(folder, 'copy.txt');
  const lstat = fs.lstatSync, link = fs.linkSync;
  let parentChecks = 0, aliasChecks;
  t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (file === folder) parentChecks++;
    return lstat(file, ...args);
  });
  t.mock.method(fs, 'linkSync', (from, to) => {
    if (to === source) parentChecks = 0;
    if (to === alias) aliasChecks = parentChecks;
    link(from, to);
  });
  await expandArchive(opts);
  assert.equal(aliasChecks, 1);
});

test('rolls back when a parent is replaced by a directory link during publication', async t => {
  for (const existing of [true, false]) {
    await t.test(existing ? 'existing parent' : 'newly created parent', async t => {
      const opts = fixture(t);
      const first = path.join(opts.to, 'first.txt'), parent = path.join(opts.to, 'group');
      const outside = path.join(path.dirname(opts.to), 'external');
      fs.mkdirSync(opts.to);
      fs.mkdirSync(outside);
      if (existing) fs.mkdirSync(parent);
      await writeZip(opts.archive, [{ name: 'first.txt', data }, { name: 'group/next.txt', data }]);
      function replaceParent() {
        fs.rmdirSync(parent);
        fs.symlinkSync(outside, parent, process.platform === 'win32' ? 'junction' : 'dir');
      }
      if (existing) {
        const link = fs.linkSync;
        t.mock.method(fs, 'linkSync', (from, to) => {
          link(from, to);
          if (to === first) replaceParent();
        });
      } else {
        const mkdir = fs.mkdirSync;
        t.mock.method(fs, 'mkdirSync', (dir, ...args) => {
          const result = mkdir(dir, ...args);
          if (dir === parent) replaceParent();
          return result;
        });
      }
      await assert.rejects(expandArchive(opts), /解壓路徑含重新解析點/);
      assert.deepEqual(fs.readdirSync(opts.to), ['group']);
      assert.deepEqual(fs.readdirSync(outside), []);
      fs.unlinkSync(parent);
    });
  }
});

test('a destination edited after verification keeps the edit and rolls back earlier publications', async t => {
  const opts = fixture(t);
  const fresh = path.join(opts.to, 'fresh'), existing = path.join(opts.to, 'existing');
  await writeZip(opts.archive, [{ name: 'fresh', data }, { name: 'existing', data }]);
  fs.mkdirSync(opts.to);
  fs.writeFileSync(existing, data);
  const edit = Buffer.alloc(data.length, 1);
  const link = fs.linkSync;
  t.mock.method(fs, 'linkSync', (from, to) => {
    link(from, to);
    if (to === fresh) {
      fs.writeFileSync(existing, edit);
      fs.utimesSync(existing, 1, 1);
    }
  });
  await assert.rejects(expandArchive(opts), /不覆蓋/);
  assert.deepEqual(fs.readdirSync(opts.to), ['existing']);
  assert.deepEqual(fs.readFileSync(existing), edit);
});

test('aliases look up already validated source paths and still reject unsafe paths and alias chains', async t => {
  const to = path.resolve('destination'), folder = path.join(to, 'topic');
  const aliases = Object.fromEntries(Array.from({ length: 48 }, (_, i) => ['alias-' + i, 'nested/data']));
  function inventory() {
    const bytes = Buffer.from(JSON.stringify({ topic: 'topic', aliases }));
    return planArchiveInventory([{ name: 'topic/nested/data', size: 1 },
      { name: 'topic/bdd-manifest.json', size: bytes.length, open: async () => [bytes] }], to);
  }
  const join = path.join;
  let sourceLookups = 0;
  t.mock.method(path, 'join', (...parts) => {
    if (parts[0] === folder && parts[1] === 'nested' && parts[2] === 'data') sourceLookups++;
    return join(...parts);
  });
  assert.equal((await inventory()).files.size, 49);
  assert.equal(sourceLookups, 0);
  aliases.invalid = 'nested/../nested/data';
  await assert.rejects(inventory(), /不安全/);
  aliases.invalid = 'alias-0';
  await assert.rejects(inventory(), /alias 無效/);
});

test('limits count both payloads and aliases before publishing', async t => {
  const opts = fixture(t);
  await writeHistoricalZip(opts.archive);
  await assert.rejects(expandArchive({ ...opts, maxOutputBytes: 2 * data.length - 1 }), /位元組上限/);
  assert.equal(fs.existsSync(opts.to), false);
  await assert.rejects(expandArchive({ ...opts, maxEntries: 1 }), /ZIP 項目數上限/);
  assert.equal(fs.existsSync(opts.to), false);
  const exact = await expandArchive({ ...opts, maxOutputBytes: 2 * data.length, maxEntries: 2 });
  for (const name of ['source.txt', 'copy.txt']) {
    assert.deepEqual(fs.readFileSync(path.join(exact.folder, name)), data);
  }
});

test('an oversized physical inventory fails before opening its manifest', async () => {
  let opened = 0;
  const header = { name: 'topic/bdd-manifest.json', size: 2, open() { opened++; return [Buffer.from('{}')]; } };
  await assert.rejects(planArchiveInventory([header, { name: 'topic/payload', size: 2 }], process.cwd(),
    { maxOutputBytes: 1 }), /位元組上限/);
  assert.equal(opened, 0);
});

test('inventory checks explicit directories and the manifest against occupying files', async () => {
  const root = process.cwd(), file = { name: 'topic', size: 1 };
  const empty = { name: 'topic/nested/empty/', isDirectory: true };
  for (const entries of [[file, empty], [empty, file]]) {
    await assert.rejects(planArchiveInventory(entries, root), /檔案與目錄路徑衝突/);
  }
  const bytes = Buffer.from(JSON.stringify({ topic: 'topic' }));
  const header = { name: 'topic/bdd-manifest.json', size: bytes.length, open: () => [bytes] };
  for (const conflict of [file, { name: header.name + '/', isDirectory: true },
    { name: header.name + '/result', size: 1 }]) {
    await assert.rejects(planArchiveInventory([header, conflict], root), /檔案與目錄路徑衝突/);
  }
});

test('inventory verifies declared file and alias sizes while accepting historical omissions', async () => {
  const files = { original: { sha256: hash }, alias: { sha256: hash } };
  const manifest = { topic: 'topic', schema: 2, aliases: { alias: 'original' }, files };
  function inventory() {
    const bytes = Buffer.from(JSON.stringify(manifest));
    return planArchiveInventory([{ name: 'topic/original', size: data.length },
      { name: 'topic/bdd-manifest.json', size: bytes.length, open: () => [bytes] }], process.cwd());
  }
  assert.equal((await inventory()).verifiedFiles, 2);
  for (const key of Object.keys(files)) {
    files[key].size = data.length + 1;
    await assert.rejects(inventory(), new RegExp('大小不符：' + key));
    files[key].size = data.length;
  }
  assert.equal((await inventory()).verifiedFiles, 2);
  files.alias.sha256 = '0'.repeat(64);
  await assert.rejects(inventory(), /SHA-256.*alias/);
  delete files.original;
  delete manifest.schema;
  manifest.aliases.copy = 'original';
  files.copy = { sha256: hash };
  await assert.rejects(inventory(), /SHA-256.*copy/);
});

test('manifest file records look up validated names without rebuilding their directory paths', async t => {
  const to = process.cwd();
  const folder = path.join(to, 'topic');
  const entries = Array.from({ length: 40 }, (_, i) => ({ name: 'topic/deep/group/' + i, size: 1 }));
  const files = Object.fromEntries(entries.map(({ name }, i) => [
    name.slice('topic/'.length).replaceAll('/', i % 2 ? '/' : '\\'), { sha256: hash },
  ]));
  const bytes = Buffer.from(JSON.stringify({ topic: 'topic', files, schema: 2 }));
  entries.push({ name: 'topic/bdd-manifest.json', size: bytes.length, open: () => [bytes] });
  const join = t.mock.method(path, 'join');
  assert.equal((await planArchiveInventory(entries, to)).verifiedFiles, 40);
  assert.deepEqual(join.mock.calls.filter(({ arguments: [root] }) => root === folder)
    .map(({ arguments: [, leaf] }) => leaf), ['bdd-manifest.json']);
});

test('preparing a missing shared payload probes only its first missing destination', async t => {
  const opts = fixture(t);
  fs.mkdirSync(opts.to);
  const names = Array.from({ length: 16 }, (_, i) => 'copy-' + i);
  const manifest = { topic: 'topic', aliases: Object.fromEntries(names.map(name => [name, 'source'])) };
  await writeZip(opts.archive, [{ name: 'topic/source', data },
    { name: 'topic/bdd-manifest.json', data: Buffer.from(JSON.stringify(manifest)) }]);
  const folder = path.join(opts.to, 'topic');
  const lstat = fs.lstatSync, stage = fs.mkdtempSync;
  let staging = false;
  const probes = [];
  t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (!staging && path.dirname(file) === folder) probes.push(path.basename(file));
    return lstat(file, ...args);
  });
  t.mock.method(fs, 'mkdtempSync', (...args) => { staging = true; return stage(...args); });
  const result = await expandArchive(opts);
  assert.deepEqual(probes, [], 'the missing topic directory also proves the source is absent');
  assert.equal(result.restoredAliases, 16);
  for (const name of names) assert.equal(result.hashes[path.join(folder, name)], hash);
});

test('many aliases reuse one verified staged read and keep independent contents', async t => {
  const opts = fixture(t);
  const payload = Buffer.alloc(2 * 1024 * 1024, 19);
  const aliases = Object.fromEntries(Array.from({ length: 12 }, (_, i) => ['nested/copy-' + i, 'source']));
  const header = Buffer.from(JSON.stringify({ topic: 'topic', aliases }));
  await writeZip(opts.archive, [{ name: 'topic/source', data: payload }, { name: 'topic/bdd-manifest.json', data: header }]);
  const open = t.mock.method(fs, 'openSync');
  const result = await expandArchive(opts);
  assert.equal(open.mock.calls.filter(({arguments: [file]}) => typeof file === 'string' &&
    path.basename(path.dirname(file)).startsWith('.bdd-extract-') && path.basename(file) === '0').length, 1);
  const digest = createHash('sha256').update(payload).digest('hex').toUpperCase();
  for (const name of Object.keys(aliases)) {
    const file = path.join(result.folder, name);
    assert.equal(result.hashes[file], digest);
    assert.deepEqual(fs.readFileSync(file), payload);
  }
  fs.writeFileSync(path.join(result.folder, 'source'), 'edited');
  assert.deepEqual(fs.readFileSync(path.join(result.folder, 'nested/copy-0')), payload);
});

test('identical zero-byte destinations need no content stream during restore', async t => {
  const opts = fixture(t);
  await writeZip(opts.archive, [{ name: 'empty', data: Buffer.alloc(0) }]);
  fs.mkdirSync(opts.to);
  const file = path.join(opts.to, 'empty');
  fs.writeFileSync(file, '');
  const reads = t.mock.method(fs, 'createReadStream');
  assert.equal((await expandArchive(opts)).skippedIdentical, 1);
  assert.equal(reads.mock.calls.filter(({ arguments: [name] }) => name === file).length, 0);
});

test('rejects unsafe legacy evidence names before publishing earlier files', async t => {
  const opts = fixture(t);
  await writeZip(opts.archive, [{ name: 'valid.png', data }, { name: 'nested/file.png:alternate', data }]);
  await assert.rejects(expandArchive({ ...opts, evidenceZip: true }), /不安全的路徑/);
  assert.equal(fs.existsSync(opts.to), false);
});

test('flattens a historical evidence ZIP into evidence/ and rejects a conflicting destination as one batch', async t => {
  const opts = fixture(t);
  await writeZip(opts.archive, [{ name: 'new.txt', data }, { name: 'EVIDENCE/old.txt', data }]);
  const evidence = path.join(opts.to, 'evidence');
  fs.mkdirSync(evidence, { recursive: true });
  fs.writeFileSync(path.join(evidence, 'old.txt'), 'keep');
  await assert.rejects(expandArchive({ ...opts, evidenceZip: true }), /不覆蓋/);
  assert.deepEqual(fs.readdirSync(evidence), ['old.txt']);
  assert.equal(fs.readFileSync(path.join(evidence, 'old.txt'), 'utf8'), 'keep');
  fs.writeFileSync(path.join(evidence, 'old.txt'), data);
  const result = await expandArchive({ ...opts, evidenceZip: true, includeHashes: false });
  assert.equal(Object.hasOwn(result, 'hashes'), false);
  assert.deepEqual(result.writtenPaths, [path.join(evidence, 'new.txt')]);
  assert.equal(result.skippedIdentical, 1);
});

test('rolls back files published earlier when a later publication fails, preserving existing data', async t => {
  const opts = fixture(t);
  fs.mkdirSync(opts.to);
  fs.writeFileSync(path.join(opts.to, 'existing.txt'), data);
  await writeZip(opts.archive, ['new/first.txt', 'existing.txt', 'new/second.txt'].map(name => ({ name, data })));
  const link = fs.linkSync;
  const failedPublish = t.mock.method(fs, 'linkSync', (source, dest) => {
    if (dest === path.join(opts.to, 'new/second.txt')) throw new Error('fixture publication interrupted');
    link(source, dest);
  });
  await assert.rejects(expandArchive(opts), /fixture publication interrupted/);
  assert.deepEqual(fs.readdirSync(opts.to), ['existing.txt']);
  assert.deepEqual(fs.readFileSync(path.join(opts.to, 'existing.txt')), data);
  failedPublish.mock.restore();
  const retry = await expandArchive(opts);
  assert.deepEqual(retry.writtenPaths.map(file => path.relative(opts.to, file)).sort(),
    ['new/first.txt', 'new/second.txt'].map(file => path.normalize(file)));
  assert.equal(retry.skippedIdentical, 1);
  assert.deepEqual(fs.readFileSync(path.join(opts.to, 'new/second.txt')), data);
});

test('a schema 2 archive cannot publish a payload omitted from its hash manifest', async t => {
  const opts = fixture(t);
  const entries = archiveEntries();
  const manifest = JSON.parse(entries[1].data.toString());
  entries[1].data = Buffer.from(JSON.stringify({ ...manifest, schema: 2 }));
  entries.push({ name: 'topic/extra.txt', data });
  await writeZip(opts.archive, entries);
  await assert.rejects(expandArchive(opts), /SHA-256/);
  assert.equal(fs.existsSync(opts.to), false);
});

test('extract reads Unix and Windows link attributes before publishing regular entries', async t => {
  const opts = fixture(t);
  const name = 'flagged.txt';
  await writeZip(opts.archive, [{ name: 'first.txt', data }, { name, data }]);
  const zip = fs.readFileSync(opts.archive);
  const header = zip.lastIndexOf(Buffer.from(name)) - 46;
  assert.equal(zip.readUInt32LE(header), 0x02014b50);
  for (const attributes of [0xa0000000, 0x400]) {
    zip.writeUInt32LE(attributes, header + 38);
    fs.writeFileSync(opts.archive, zip);
    await assert.rejects(expandArchive(opts), /不可為連結.*flagged\.txt/);
    assert.equal(fs.existsSync(opts.to), false);
  }
});

test('invalid manifest references never publish payloads or read an existing file as an alias', async t => {
  const { archive, to } = fixture(t);
  const existing = path.join(to, 'topic', 'on-disk.txt');
  fs.mkdirSync(path.dirname(existing), { recursive: true });
  fs.writeFileSync(existing, data);
  for (const [change, reason] of [
    [m => { m.topic = '../outside'; }, /topic 無效/],
    [m => { m.aliases = { '../outside.txt': 'source.txt' }; }, /不安全的路徑/],
    [m => { m.aliases['copy.txt'] = '../outside.txt'; }, /不安全的路徑/],
    [m => { m.aliases['copy.txt'] = 'on-disk.txt'; }, /alias 無效/],
    [m => { m.files['../outside.txt'] = { sha256: hash }; }, /不安全的路徑/],
    [m => { m.files['source.txt'].sha256 = '0'.repeat(64); }, /內容不符/],
    [(m, entries) => {
      entries.push({ name: 'topic/nested/file.txt', data });
      m.files['nested/file.txt'] = m.files['nested\\file.txt'] = { sha256: hash };
    }, /檔案路徑重複/],
  ]) {
    const entries = archiveEntries();
    const manifest = JSON.parse(entries[1].data);
    delete manifest.legacy;
    manifest.topic = 'topic';
    change(manifest, entries);
    entries[1].data = Buffer.from(JSON.stringify(manifest));
    if (fs.existsSync(archive)) fs.unlinkSync(archive);
    // Each case changes the manifest, not the ZIP compression method.
    await writeZip(archive, entries.map(entry => ({ ...entry, compress: false })));
    await assert.rejects(expandArchive({ archive, to }), reason);
    assert.deepEqual(fs.readdirSync(to), ['topic']);
    assert.deepEqual(fs.readdirSync(path.dirname(existing)), ['on-disk.txt']);
    assert.deepEqual(fs.readFileSync(existing), data);
  }
});

test('restores mixed historical ZIP paths only into regular output directories', async t => {
  const opts = fixture(t);
  const outside = path.join(path.dirname(opts.to), 'external');
  fs.mkdirSync(outside);
  fs.mkdirSync(opts.to);
  const linked = path.join(opts.to, 'old');
  fs.symlinkSync(outside, linked, process.platform === 'win32' ? 'junction' : 'dir');
  await writeZip(opts.archive, [{ name: 'REPORT.md', data }, { name: 'old/nested/file.txt', data }]);
  await assert.rejects(expandArchive(opts));
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.deepEqual(fs.readdirSync(opts.to), ['old']);
  fs.unlinkSync(linked);
  const r = await expandArchive(opts);
  assert.equal(r.hasManifest, false);
  assert.equal(r.written, 2);
  assert.deepEqual(fs.readFileSync(path.join(opts.to, 'old/nested/file.txt')), data);
});
