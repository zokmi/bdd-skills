import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import nativeFs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { Readable } from 'node:stream';
import { brotliCompressSync } from 'node:zlib';
import { openZip, writeZip } from '../scripts/lib/zip-io.mjs';
import { openReader, ZipWriter } from '../scripts/lib/zip-runtime.mjs';
import { byteLimit, entryLimit } from '../scripts/lib/archive-limits.mjs';
import { deduplicate, fileEntry, hashBytes } from '../scripts/lib/archive-pack.mjs';
import { writeVerifiedArchive } from '../scripts/lib/archive-store.mjs';

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bdd-zip-io-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  return { dir, zip: path.join(dir, 'archive.zip') };
}

test('archive deduplication reuses shared directories and rejects file-directory collisions in either order', t => {
  const files = Array.from({ length: 24 }, (_, i) => ({
    name: 'evidence/shared/deep/' + String(i).padStart(2, '0'), sha256: 'identical', size: 1,
  }));
  const dirname = t.mock.method(path.posix, 'dirname');
  const { stored, aliases } = deduplicate(files);
  assert.deepEqual(stored, [files[0]]);
  assert.deepEqual(Object.entries(aliases), files.slice(1).map(f => [f.name, files[0].name]));
  assert.ok(dirname.mock.callCount() <= files.length + 3, 'walk each shared ancestor once');
  for (const pair of [['A', 'a/deep/file'], ['A/deep/file', 'a']]) {
    assert.throws(() => deduplicate(pair.map(name => ({ name, sha256: name, size: 1 }))), /檔案與目錄衝突|重複的路徑/);
  }
});

test('streams file and memory entries, retaining their names, content and source timestamps', async t => {
  const { dir, zip } = await fixture(t);
  const source = path.join(dir, 'report.md');
  // Keep more than two 64 KiB source reads, including a partial final one.
  const content = Buffer.from('測試報告\n'.repeat(11000));
  const mtime = new Date('2021-02-03T04:05:06Z');
  const overridden = new Date('2024-03-04T05:06:08Z');
  await fs.writeFile(source, content);
  await fs.utimes(source, mtime, mtime);
  await writeZip(zip, [
    { name: '主題/report.md', path: source },
    { name: '主題/empty.txt', data: Buffer.alloc(0), mtime },
    { name: '主題/dated.md', path: source, mtime: overridden },
  ]);
  const reader = await openZip(zip);
  try {
    assert.deepEqual(reader.entries.map(e => e.name), ['主題/report.md', '主題/empty.txt', '主題/dated.md']);
    assert.deepEqual(reader.entries.map(e => e.mtime), [mtime, mtime, overridden]);
    assert.deepEqual(await buffer(await reader.entries[0].open()), content);
    assert.equal((await buffer(await reader.entries[1].open())).length, 0);
  } finally { await reader.close(); }
  await assert.rejects(openZip(zip, { maxEntries: 1 }), /上限/);
});

test('verified ZIPs store already-compressed browser assets and still deflate text', async t => {
  const { zip } = await fixture(t);
  const css = Buffer.from('body{color:blue}\n'.repeat(1024));
  const compressed = brotliCompressSync(css);
  const extensions = ['BR', 'bz2', 'xz', 'zst', 'woff2', 'AVIF', 'mp3', 'aac', 'FLAC', 'opus'];
  // Make each payload distinct so deduplication keeps every extension in the ZIP.
  const files = extensions.map((ext, i) => ['assets/site.' + ext, Buffer.concat([compressed, Buffer.from([i])])]);
  files.push(['assets/site.css', css]);
  const records = files.map(([name, data]) => ({ name, data, size: data.length, sha256: hashBytes(data) }));
  const plan = deduplicate(records);
  await writeVerifiedArchive(zip, plan, { topic: 'sample', files: plan.files });
  const methods = new Map();
  const raw = await openReader(zip);
  for await (const entry of raw.eachEntry()) methods.set(entry.fileName, entry.compressionMethod);
  for (const ext of extensions) assert.equal(methods.get('sample/assets/site.' + ext), 0, ext);
  assert.equal(methods.get('sample/assets/site.css'), 8);
});

test('direct buffer writes bound queued bytes and deflate jobs and preserve ZIP contents', async t => {
  const { dir, zip } = await fixture(t);
  const entries = Array.from({ length: 18 }, (_, i) => ({
    name: i + '.bin', data: Buffer.alloc(64 * 1024, i), compress: false,
  }));
  entries.unshift({ name: 'oversize.bin', data: Buffer.alloc(64 * 1024 + 1, 19), compress: false });
  const direct = t.mock.method(ZipWriter.prototype, 'addBuffer');
  const lazy = t.mock.method(ZipWriter.prototype, 'addReadStreamLazy');
  await writeZip(zip, entries);
  assert.equal(direct.mock.callCount(), 16);
  assert.deepEqual(lazy.mock.calls.map(call => call.arguments[0]), ['oversize.bin', '16.bin', '17.bin']);
  const reader = await openZip(zip);
  try {
    assert.deepEqual(reader.entries.map(entry => entry.name), entries.map(entry => entry.name));
    for (const [i, entry] of reader.entries.entries()) {
      assert.ok((await buffer(await entry.open())).equals(entries[i].data), 'payload mismatch for ' + entry.name);
    }
  } finally { await reader.close(); }
  direct.mock.resetCalls();
  lazy.mock.resetCalls();
  const textZip = path.join(dir, 'text.zip');
  const texts = Array.from({ length: 6 }, (_, i) => ({ name: i + '.txt', data: Buffer.from('text ' + i) }));
  await writeZip(textZip, texts);
  assert.equal(direct.mock.callCount(), 4);
  assert.deepEqual(lazy.mock.calls.map(call => call.arguments[0]), ['4.txt', '5.txt']);
  const archive = await openZip(textZip);
  try {
    for (const [i, entry] of archive.entries.entries()) assert.deepEqual(await buffer(await entry.open()), texts[i].data);
  } finally { await archive.close(); }
});

test('ZIP verification drains four ordered reads before removing a failed archive', async t => {
  const { dir, zip } = await fixture(t);
  const seed = path.join(dir, 'empty.zip');
  await writeZip(seed, []);
  const raw = await openReader(seed);
  const reader = Object.getPrototypeOf(raw);
  for await (const _ of raw.eachEntry()) { /* close the empty input */ }
  let reads = 0, finished = 0, release;
  const failed = [];
  const gate = new Promise(resolve => { release = resolve; });
  const timeout = setTimeout(release, 5000);
  t.after(() => clearTimeout(timeout));
  const open = reader.openReadStreamPromise;
  t.mock.method(reader, 'openReadStreamPromise', async function(entry) {
    if (++reads === 4) release();
    await gate;
    try {
      if (entry.fileName.endsWith('0')) await new Promise(resolve => setImmediate(resolve));
      if (entry.fileName.endsWith('0') || entry.fileName.endsWith('1')) {
        failed.push(entry.fileName);
        throw new Error(entry.fileName + ' failed');
      }
      return await open.call(this, entry);
    } finally { finished++; }
  });
  const entries = Array.from({ length: 6 }, (_, i) => {
    const data = Buffer.from([i]);
    return { name: String(i), data, size: 1, sha256: hashBytes(data) };
  });
  const plan = deduplicate(entries);
  await assert.rejects(writeVerifiedArchive(zip, plan, { topic: 'topic' }), /topic\/0 failed/);
  assert.deepEqual(failed, ['topic/1', 'topic/0']);
  assert.deepEqual({ reads, finished }, { reads: 4, finished: 4 });
  await assert.rejects(fs.stat(zip), { code: 'ENOENT' });
});

test('only output verification skips decoding entry modification times', async t => {
  const { dir, zip } = await fixture(t);
  const seed = path.join(dir, 'timestamp.zip');
  const mtime = new Date('2021-02-03T04:05:06Z');
  const data = Buffer.from('report');
  const record = { name: 'report.txt', data, size: data.length, sha256: hashBytes(data), mtime };
  await writeZip(seed, [record]);
  const raw = await openReader(seed);
  let decode;
  for await (const entry of raw.eachEntry()) decode = t.mock.method(Object.getPrototypeOf(entry), 'getLastModDate');

  const plan = deduplicate([record]);
  await writeVerifiedArchive(zip, plan, { topic: 'sample', files: plan.files });
  assert.equal(decode.mock.callCount(), 0);
  const reader = await openZip(zip);
  try {
    assert.equal(decode.mock.callCount(), 2);
    assert.deepEqual(reader.entries.find(entry => entry.name === 'sample/report.txt').mtime, mtime);
  } finally {
    const close = t.mock.method(Object.getPrototypeOf(raw), 'close');
    const pending = [reader.close(), reader.close()];
    assert.equal(close.mock.callCount(), 1);
    await Promise.all(pending);
    const repeated = reader.close();
    assert.equal(close.mock.callCount(), 1);
    await repeated;
  }
});

test('archive limits precede serialization and the ZIP must contain the exact manifest bytes', async t => {
  const { zip } = await fixture(t);
  const invalid = { toJSON() { assert.fail('serialized an oversized plan'); } };
  await assert.rejects(writeVerifiedArchive(zip, { files: {}, stored: Array(entryLimit) }, invalid), /項目數上限/);
  await assert.rejects(writeVerifiedArchive(zip, { files: { report: { size: byteLimit + 1 } }, stored: [] }, invalid), /位元組上限/);
  await assert.rejects(writeVerifiedArchive(zip, { files: {}, stored: [{ name: 'bdd-manifest.json' }] },
    { topic: 'report' }), /封存內容不符.*bdd-manifest/);
  const manifest = { topic: 'report', note: 'x'.repeat(128 * 1024) };
  const add = ZipWriter.prototype.addReadStreamLazy;
  t.mock.method(ZipWriter.prototype, 'addReadStreamLazy', function(name, options, getInput) {
    return add.call(this, name, options, cb => getInput((error, stream) => {
      if (error) return cb(error);
      buffer(stream).then(bytes => {
        bytes[bytes.length - 2] ^= 1;
        cb(null, Readable.from([bytes]));
      }, cb);
    }));
  });
  await assert.rejects(writeVerifiedArchive(zip, { files: {}, stored: [] }, manifest), /封存內容不符.*bdd-manifest/);
  await assert.rejects(fs.stat(zip), { code: 'ENOENT' });
});

test('detects a corrupted payload even when the ZIP still declares its original size', async t => {
  const { zip } = await fixture(t);
  const content = Buffer.from('fixture CRC payload');
  const deflated = 'compressed.md';
  await writeZip(zip, [
    { name: 'report.md', data: content, compress: false },
    { name: deflated, data: content, compress: true },
  ]);
  const bytes = await fs.readFile(zip);
  const offset = bytes.indexOf(content);
  assert.notEqual(offset, -1);
  bytes[offset] ^= 1;
  // Corrupt the declared CRC only; the Deflate stream still decodes to its original bytes.
  const header = bytes.lastIndexOf(Buffer.from(deflated)) - 46;
  assert.equal(bytes.readUInt32LE(header), 0x02014b50);
  assert.equal(bytes.readUInt16LE(header + 10), 8);
  bytes[header + 16] ^= 1;
  await fs.writeFile(zip, bytes);
  for (const readTimestamps of [true, false]) {
    const reader = await openZip(zip, { readTimestamps });
    try {
      assert.deepEqual(reader.entries.map(entry => entry.name), ['report.md', deflated]);
      for (const entry of reader.entries) {
        await assert.rejects(async () => buffer(await entry.open()), /CRC32/, entry.name);
        await assert.rejects(async () => { for await (const _ of await entry.chunks()) { /* verify */ } }, /CRC32/, entry.name);
      }
    } finally { await reader.close(); }
  }
});

test('large evidence uses larger sequential reads and changed sources still fail ZIP verification', async t => {
  const { dir, zip } = await fixture(t);
  const large = path.join(dir, 'trace.zip'), small = path.join(dir, 'notes.txt');
  await fs.writeFile(large, '');
  await fs.truncate(large, 8 * 1024 ** 2);
  await fs.writeFile(small, 'small');
  const reads = new Map();
  const open = nativeFs.createReadStream;
  const mock = t.mock.method(nativeFs, 'createReadStream', (file, options) => {
    const stream = open(file, options);
    const sizes = reads.get(file) ?? [];
    sizes.push(stream.readableHighWaterMark);
    reads.set(file, sizes);
    return stream;
  });
  syncBuiltinESMExports();
  try {
    const plan = deduplicate([await fileEntry('trace.zip', large), await fileEntry('notes.txt', small)]);
    const manifest = { topic: 'test', schema: 2, files: plan.files, aliases: plan.aliases };
    const saved = await writeVerifiedArchive(zip, plan, manifest);
    const digest = createHash('sha256');
    for await (const chunk of open(zip, { highWaterMark: 64 * 1024 })) digest.update(chunk);
    assert.equal(saved.sha256, digest.digest('hex').toUpperCase());
    assert.deepEqual(reads.get(large), [1024 ** 2, 1024 ** 2]);
    assert.deepEqual(reads.get(zip), [1024 ** 2]);
    assert.ok(reads.get(small).every(size => size < 1024 ** 2));
    const source = await fs.open(large, 'r+');
    try { await source.write(Buffer.from([1]), 0, 1, (await source.stat()).size - 1); }
    finally { await source.close(); }
    const failed = path.join(dir, 'failed.zip');
    await assert.rejects(writeVerifiedArchive(failed, plan, manifest), /封存內容不符/);
    await assert.rejects(fs.stat(failed), { code: 'ENOENT' });
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('retains an existing target and removes an incomplete new ZIP on input failure', async t => {
  const { dir, zip } = await fixture(t);
  const content = Buffer.from('previous content');
  await fs.writeFile(zip, content);
  await assert.rejects(writeZip(zip, []), { code: 'EEXIST' });
  assert.deepEqual(await fs.readFile(zip), content);
  const partial = path.join(dir, 'partial.zip');
  await assert.rejects(writeZip(partial, [
    { name: 'ok.txt', data: content },
    { name: 'missing.txt', path: path.join(dir, 'missing.txt') },
  ]), { code: 'ENOENT' });
  await assert.rejects(fs.stat(partial), { code: 'ENOENT' });
  const readable = path.join(dir, 'readable.txt');
  await fs.writeFile(readable, content);
  t.mock.method(nativeFs, 'createReadStream', () => Readable.from((async function* () {
    yield content.subarray(0, 1);
    throw Object.assign(new Error('input read failed'), { code: 'EIO' });
  })()));
  await assert.rejects(writeZip(partial, [{ name: 'readable.txt', path: readable }]), { code: 'EIO' });
  await assert.rejects(fs.stat(partial), { code: 'ENOENT' });
});

test('a failed ZIP stream retains a replacement at the output name', async t => {
  const { dir, zip } = await fixture(t);
  const source = path.join(dir, 'input');
  await fs.writeFile(source, 'original');
  t.mock.method(nativeFs, 'createReadStream', () => Readable.from((async function* () {
    yield Buffer.from('o');
    await fs.rename(zip, zip + '.original');
    await fs.writeFile(zip, 'another job');
    throw Object.assign(new Error('input read failed'), { code: 'EIO' });
  })()));
  await assert.rejects(writeZip(zip, [{ name: 'input', path: source }]), { code: 'EIO' });
  assert.equal(await fs.readFile(zip, 'utf8'), 'another job');
});

test('an initial ZIP stat failure closes the descriptor and removes only its own output', async t => {
  const { zip } = await fixture(t);
  const open = fs.open;
  const fault = Object.assign(new Error('cannot inspect ZIP output'), { code: 'EIO' });
  for (const state of ['original', 'replaced', 'unidentifiable']) {
    const target = zip + '.' + state;
    let handle;
    const opening = t.mock.method(fs, 'open', async (...args) => {
      handle = await open(...args);
      t.mock.method(handle, 'stat', async () => {
        if (state === 'replaced') {
          await fs.rename(target, target + '.original');
          await fs.writeFile(target, 'another job', { flag: 'wx' });
        }
        throw fault;
      });
      return handle;
    });
    const fallback = state === 'unidentifiable' && t.mock.method(nativeFs, 'fstatSync', () => { throw fault; });
    try {
      await assert.rejects(writeZip(target, []), error => error === fault);
      assert.equal(handle.fd, -1, state);
      if (state === 'original') await assert.rejects(fs.stat(target), { code: 'ENOENT' });
      if (state === 'replaced') assert.equal(await fs.readFile(target, 'utf8'), 'another job');
      if (state === 'unidentifiable') assert.equal((await fs.stat(target)).size, 0);
    } finally {
      opening.mock.restore();
      if (fallback) fallback.mock.restore();
      await handle?.close();
    }
  }
});
