import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import crypto, { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readArchiveStates } from '../scripts/lib/archive-index.mjs';
import { expandArchive } from '../scripts/lib/extract.mjs';
import { recompressCommand, stageArchiveEntries } from '../scripts/lib/recompress.mjs';
import { maskCommand } from '../scripts/lib/mask-evidence.mjs';
import { archiveCommandJson } from './archive-command-fixture.mjs';
import { writeZip } from '../scripts/lib/zip-io.mjs';

const execute = promisify(execFile);
const cli = fileURLToPath(new URL('../scripts/bdd.mjs', import.meta.url));
const helper = fileURLToPath(new URL('../scripts/lib/bdd_webp.py', import.meta.url));
const sha = data => createHash('sha256').update(data).digest('hex').toUpperCase();

// Match the subprocess fixture when exercising the same Pillow operation in this worker.
const inheritedEncoder = process.env.BDD_WEBP_ENCODER;
before(() => { process.env.BDD_WEBP_ENCODER = 'pillow'; });
after(() => {
  if (inheritedEncoder === undefined) delete process.env.BDD_WEBP_ENCODER;
  else process.env.BDD_WEBP_ENCODER = inheritedEncoder;
});

let tempRoot;
async function archiveFixture(t, entries) {
  tempRoot ??= await realpath(os.tmpdir());
  const root = await mkdtemp(path.join(tempRoot, 'bdd-test-recompress-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const archive = path.join(root, '歷史.zip');
  await writeZip(archive, entries);
  return { root, archive };
}

async function fixture(t, entries) {
  const { root, archive } = await archiveFixture(t, entries);
  const index = path.join(root, 'index.jsonl');
  const original = await readFile(archive);
  const created = { event: 'created', archive, topic: '歷史', issue: '123', legacy: true, sha256: sha(original), bytes: original.length };
  const status = { event: 'status', archive, status: 'uploaded-verified', attachments: ['42'] };
  await writeFile(index, [created, status].map(x => JSON.stringify(x)).join('\n') + '\n');
  const run = (env = {}) => execute(process.execPath, [cli, 'recompress', '--archive', archive], {
    windowsHide: true, env: { ...process.env, BDD_WEBP_ENCODER: 'pillow', ...env },
  }).then(r => JSON.parse(r.stdout));
  return { root, archive, index, original, originalSha256: created.sha256, run };
}

async function expectMissingEncoder(archive) {
  const previous = process.env.BDD_WEBP_ENCODER;
  try {
    process.env.BDD_WEBP_ENCODER = 'none';
    await assert.rejects(recompressCommand(['--archive', archive]), /Pillow/);
  } finally {
    process.env.BDD_WEBP_ENCODER = previous;
  }
}

test('archive text reuses strict decoders across encodings and after malformed entries', async t => {
  const { decodeArchiveText } = await import('../scripts/lib/archive-text.mjs?text-decoder-test');
  const constructors = t.mock.method(globalThis, 'TextDecoder');
  const utf8 = Buffer.from('內容'), little = Buffer.from('\uFEFF內容', 'utf16le');
  const big = Buffer.from(little).swap16();
  for (const [valid, invalid] of [
    [utf8, Buffer.from([0xe4, 0xb8])], // Incomplete UTF-8 character.
    [little, Buffer.from([0xff, 0xfe, 0x00, 0xd8])], // Unpaired UTF-16LE high surrogate.
    [big, Buffer.from([0xfe, 0xff, 0x51])], // Truncated UTF-16BE code unit.
  ]) {
    assert.equal(decodeArchiveText(valid), '內容');
    assert.throws(() => decodeArchiveText(invalid), TypeError);
    assert.equal(decodeArchiveText(valid), '內容');
  }
  assert.equal(constructors.mock.callCount(), 3);
});

test('an archive modified since indexing is preserved together with the existing index', async t => {
  const f = await fixture(t, [{ name: 'evidence/data.txt', data: Buffer.from('evidence') }]);
  const index = await readFile(f.index);
  const edited = Buffer.concat([f.original, Buffer.from('user edit')]);
  await writeFile(f.archive, edited);
  const copy = t.mock.method(fs.promises, 'copyFile');
  syncBuiltinESMExports();
  try {
    await assert.rejects(recompressCommand(['--archive', f.archive]), /SHA-256/);
    assert.equal(copy.mock.callCount(), 0);
  } finally { copy.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(await readFile(f.archive), edited);
  assert.deepEqual(await readFile(f.index), index);
  assert.deepEqual((await readdir(f.root)).sort(), ['index.jsonl', '歷史.zip']);
});

test('a stale historical byte count can be recovered from the unchanged archive digest', async t => {
  if (!pillowAvailable()) return t.skip('Requires Python with Pillow WebP support');
  const f = await fixture(t, [{ name: 'REPORT.md', data: Buffer.from('report') }]);
  const rows = (await readFile(f.index, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
  rows[0].bytes = f.original.length + 1;
  const historical = rows.map(row => JSON.stringify(row)).join('\n') + '\n';
  await writeFile(f.index, historical);
  const result = await archiveCommandJson(t, recompressCommand, ['--archive', f.archive]);
  assert.equal(result.changed, false);
  assert.equal(result.previousBytes, f.original.length);
  assert.equal(result.sha256, f.originalSha256);
  assert.deepEqual(await readFile(f.archive), f.original);
  assert.equal(await readFile(f.index, 'utf8'), historical);
});

test('fallback backup copying preserves a backup created by another writer', async t => {
  if (!pillowAvailable()) return t.skip('Requires Python with Pillow WebP support');
  const f = await fixture(t, [{ name: 'evidence/source.bmp', data: solidBmp() }]);
  const index = await readFile(f.index);
  const backup = f.archive + '.bak';
  const link = fs.promises.link;
  const unavailable = t.mock.method(fs.promises, 'link', async (from, to) => {
    if (to !== backup) return link(from, to);
    await writeFile(backup, 'other backup', { flag: 'wx' });
    throw Object.assign(new Error('link unavailable'), { code: 'EXDEV' });
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(recompressCommand(['--archive', f.archive]), { code: 'EEXIST' });
  } finally {
    unavailable.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(await readFile(backup, 'utf8'), 'other backup');
  assert.deepEqual(await readFile(f.archive), f.original);
  assert.deepEqual(await readFile(f.index), index);
});

test('legacy archives sharing a topic reuse its directory and retain mixed sibling layouts', async t => {
  const entries = Array.from({ length: 20 }, (_, i) => ({ name: 'topic/log/' + i, data: Buffer.from([i]) }));
  const { root, archive } = await archiveFixture(t, entries);
  const virtual = path.join(root, 'src');
  const relative = t.mock.method(path, 'relative');
  const planned = await stageArchiveEntries(archive, root, 'indexed', { skipStagingWithoutImages: true });
  assert.equal(planned.topic, 'topic');
  assert.equal(relative.mock.calls.filter(({ arguments: [from] }) => from === virtual).length, 1);
  relative.mock.restore();
  const mixed = path.join(root, 'mixed.zip');
  await writeZip(mixed, [...entries, { name: 'topic-other/log', data: Buffer.from('different') }]);
  assert.equal((await stageArchiveEntries(mixed, root, 'indexed', { skipStagingWithoutImages: true })).topic, 'indexed');
});

test('recompression schedules four payloads together and drains their writes before reporting the first inventory failure', async t => {
  const files = Array.from({ length: 9 }, (_, i) => ({ name: i + '.txt', data: Buffer.from([i]) }));
  const { archive, root } = await archiveFixture(t, files);
  let scheduled = 0, started = 0, finished = 0, release;
  const batch = new Promise(resolve => { release = resolve; });
  let timeout, timedOut = false;
  t.after(() => clearTimeout(timeout));
  const join = path.join;
  t.mock.method(path, 'join', (...parts) => {
    if (parts[0] === root && /^payload-\d+$/.test(parts[1])) scheduled++;
    return join(...parts);
  });
  const write = fs.promises.writeFile;
  t.mock.method(fs.promises, 'writeFile', async (file, ...args) => {
    assert.equal(scheduled, 4, 'schedule the full batch before waiting for its writes');
    started++;
    if (started === 1) timeout = setTimeout(() => { timedOut = true; release(); }, 5000);
    if (started === 4) {
      clearTimeout(timeout);
      release();
    }
    await batch;
    try {
      if (/^payload-[01]$/.test(path.basename(file))) throw new Error('failed ' + path.basename(file));
      await write(file, ...args);
    } finally { finished++; }
  });
  await assert.rejects(stageArchiveEntries(archive, root, 'topic'), /failed payload-0/);
  assert.equal(timedOut, false, 'all four writes must overlap');
  assert.deepEqual({ started, finished }, { started: 4, finished: 4 });
});

test('stages one physical payload for 64 logical files and checks the hash of each alias', async t => {
  const data = Buffer.alloc(128 * 1024 + 1, 42); // A shared stream still spans multiple chunks.
  const digest = sha(data);
  const mtime = new Date('2024-05-06T07:08:10Z');
  const names = Array.from({ length: 64 }, (_, i) => 'evidence/' + i + '.png');
  const aliases = Object.fromEntries(names.slice(1).map(name => [name, names[0]]));
  const files = Object.fromEntries(names.map((name, i) => [
    i === 1 ? name.replace('/', '\\') : name, { sha256: digest, size: data.length, note: name },
  ]));
  const manifest = { schema: 2, topic: '歷史', files, aliases };
  const archiveEntries = () => [{ name: '歷史/' + names[0], data, mtime },
    { name: '歷史/bdd-manifest.json', data: Buffer.from(JSON.stringify(manifest)) }];
  const f = await archiveFixture(t, archiveEntries());
  const staging = path.join(f.root, 'stage');
  await mkdir(staging);
  const folder = path.join(staging, 'src', manifest.topic);
  const relative = t.mock.method(path, 'relative');
  const { entries } = await stageArchiveEntries(f.archive, staging, 'indexed topic');
  assert.equal(relative.mock.calls.filter(({ arguments: [a] }) => a === folder).length, 0);
  relative.mock.restore();
  assert.deepEqual(entries.map(e => e.name).sort(), [...names].sort());
  assert.equal((await readdir(staging)).length, 1);
  assert.equal(new Set(entries.map(e => e.path)).size, 1);
  assert.equal((await stat(entries[0].path)).size, data.length);
  for (const e of entries) {
    assert.equal(e.sha256, digest);
    assert.equal(e.size, data.length);
    assert.equal(e.extra.note, e.name);
    assert.equal(e.mtime.getTime(), mtime.getTime());
  }
  files[names.at(-1)].sha256 = sha('different bytes');
  const bad = path.join(f.root, 'invalid.zip'), next = path.join(f.root, 'next-stage');
  await writeZip(bad, archiveEntries());
  await mkdir(next);
  await assert.rejects(stageArchiveEntries(bad, next, 'indexed topic'), /內容不符.*63\.png/);
});

function solidBmp() {
  const side = 64;
  const data = Buffer.alloc(54 + side * side * 3);
  data.write('BM');
  data.writeUInt32LE(data.length, 2);
  data.writeUInt32LE(54, 10);
  data.writeUInt32LE(40, 14);
  data.writeInt32LE(side, 18);
  data.writeInt32LE(side, 22);
  data.writeUInt16LE(1, 26);
  data.writeUInt16LE(24, 28);
  return data;
}

let pillowSupport;
function pillowAvailable() {
  return pillowSupport ??= [['python'], ['python3'], ['py', '-3']].some(([command, ...args]) => {
    const probe = spawnSync(command, [...args, helper, 'check'], { encoding: 'utf8', windowsHide: true });
    return probe.status === 0 && JSON.parse(probe.stdout).ok;
  });
}

test('a retry without source images verifies all payloads without writing them to staging', async t => {
  if (!pillowAvailable()) return t.skip('Requires Python with Pillow WebP support');
  const entries = Array.from({ length: 48 }, (_, i) => ({
    name: 'evidence/trace-' + i + '.bin',
    // Exercise multi-chunk streams at both ends of the inventory.
    data: Buffer.alloc(i === 0 || i === 47 ? 256 * 1024 : 1, i),
  }));
  entries.push({ name: 'evidence/view.webp', data: Buffer.from('previously stored image') });
  const f = await fixture(t, entries);
  // Historical indexes sometimes carry an obsolete size alongside a correct digest.
  const history = (await readFile(f.index, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
  history[0].bytes--;
  await writeFile(f.index, history.map(row => JSON.stringify(row)).join('\n') + '\n');
  const index = await readFile(f.index);
  const write = fs.createWriteStream;
  const smallWrite = t.mock.method(fs.promises, 'writeFile');
  let writes = 0, bytes = 0;
  t.mock.method(fs, 'createWriteStream', (file, ...args) => {
    const out = write(file, ...args);
    if (/^payload-\d+$/.test(path.basename(file))) {
      writes++;
      out.on('close', () => { bytes += out.bytesWritten; });
    }
    return out;
  });
  const output = t.mock.method(console, 'log', () => {});
  await recompressCommand(['--archive', f.archive]);
  assert.deepEqual(JSON.parse(output.mock.calls[0].arguments[0]), {
    archive: f.archive, previousBytes: f.original.length, converted: 0, skipped: [],
    changed: false, bytes: f.original.length, savedBytes: 0, sha256: f.originalSha256,
  });
  assert.deepEqual({ writes, bytes }, { writes: 0, bytes: 0 });
  assert.ok(!smallWrite.mock.calls.some(({ arguments: [file] }) => /^payload-\d+$/.test(path.basename(file))));
  await expectMissingEncoder(f.archive);
  assert.deepEqual(await readFile(f.index), index);
  assert.deepEqual(await readFile(f.archive), f.original);
});

test('existing WebP destinations keep all-conflict recompression read-only and preserve skip order', async t => {
  const trace = Buffer.from('a distinct trace payload');
  const f = await fixture(t, [
    { name: 'evidence/z.jpg', data: Buffer.from('jpeg') },
    { name: 'evidence/a.PNG', data: Buffer.from('png') },
    { name: 'evidence/z.webp', data: Buffer.from('first destination') },
    { name: 'evidence/A.WebP', data: Buffer.from('second destination') },
    { name: 'evidence/folder.png', data: Buffer.from('third image') },
    { name: 'evidence/FOLDER.webp/child.webp/notes.txt', data: Buffer.from('directory contents') },
    { name: 'evidence/trace.bin', data: trace, compress: false },
  ]);
  const staging = path.join(f.root, 'stage');
  await mkdir(staging);
  const { skipped } = await stageArchiveEntries(f.archive, staging, 'topic', { skipStagingWithoutImages: true });
  assert.deepEqual(await readdir(staging), []);
  const expected = [
    { file: 'evidence/a.PNG', reason: 'name-conflict' }, { file: 'evidence/folder.png', reason: 'name-conflict' },
    { file: 'evidence/z.jpg', reason: 'name-conflict' },
  ];
  assert.deepEqual(skipped, expected);
  await expectMissingEncoder(f.archive);
  if (pillowAvailable()) {
    const index = await readFile(f.index);
    const result = await archiveCommandJson(t, recompressCommand, ['--archive', f.archive]);
    assert.deepEqual(result.skipped, expected);
    assert.equal(result.changed, false);
    assert.deepEqual(await readFile(f.archive), f.original);
    assert.deepEqual(await readFile(f.index), index);
  }
  const corrupt = Buffer.from(f.original);
  const at = corrupt.indexOf(trace);
  assert.notEqual(at, -1);
  corrupt[at] ^= 1;
  await writeFile(f.archive, corrupt);
  await assert.rejects(stageArchiveEntries(f.archive, staging, 'topic', { skipStagingWithoutImages: true }), /CRC32/);
});

test('verification without source images rejects corrupt payloads and mismatched alias hashes', async t => {
  const data = Buffer.from('unique uncompressed fixture payload');
  for (const failure of ['CRC32', 'legacy-CRC32', 'alias']) {
    const files = { 'a.webp': { sha256: sha(data) }, 'copy.webp': { sha256: failure === 'alias' ? sha('other') : sha(data) } };
    const manifest = { schema: 2, topic: 'old', files, aliases: { 'copy.webp': 'a.webp' } };
    const entries = [{ name: 'old/a.webp', data, compress: false }];
    if (failure !== 'legacy-CRC32') entries.push({ name: 'old/bdd-manifest.json', data: Buffer.from(JSON.stringify(manifest)) });
    const f = await fixture(t, entries);
    const expected = Buffer.from(f.original);
    if (failure !== 'alias') {
      const at = expected.indexOf(data);
      assert.notEqual(at, -1);
      expected[at] ^= 1;
      await writeFile(f.archive, expected);
      const events = (await readFile(f.index, 'utf8')).replace(f.originalSha256, sha(expected));
      await writeFile(f.index, events);
    }
    const index = await readFile(f.index);
    await assert.rejects(recompressCommand(['--archive', f.archive]), failure === 'alias' ? /內容不符.*copy.webp/ : /CRC32/);
    assert.deepEqual(await readFile(f.index), index);
    assert.deepEqual(await readFile(f.archive), expected);
  }
});

test('partial legacy manifests hash only payloads attested by a file or an alias', async t => {
  const names = ['unlisted.bin', 'direct.bin', 'alias-target.bin'];
  const manifest = { topic: 'old', aliases: { 'copy.bin': names[2] },
    files: { 'direct.bin': { sha256: sha(names[1]) }, 'copy.bin': { sha256: sha(names[2]) } } };
  const records = names.map(name => ({ name: 'old/' + name, data: Buffer.from(name), compress: false }));
  records.push({ name: 'old/bdd-manifest.json', data: Buffer.from(JSON.stringify(manifest)) });
  const f = await archiveFixture(t, records);
  const staging = path.join(f.root, 'stage');
  await mkdir(staging);
  const hashes = t.mock.method(crypto, 'createHash');
  syncBuiltinESMExports();
  try {
    const verify = () => stageArchiveEntries(f.archive, staging, 'old', { skipStagingWithoutImages: true });
    assert.deepEqual((await verify()).skipped, []);
    assert.equal(hashes.mock.callCount(), 2);
    const corrupt = await readFile(f.archive);
    const offset = corrupt.indexOf(Buffer.from(names[0]), corrupt.indexOf(Buffer.from(names[0])) + names[0].length);
    assert.ok(offset >= 0);
    corrupt[offset] ^= 1;
    await writeFile(f.archive, corrupt);
    await assert.rejects(verify(), /CRC32/);
  } finally {
    hashes.mock.restore();
    syncBuiltinESMExports();
  }
});

test('a source image found only through an evidence alias is converted alongside a conflicting image', async t => {
  if (!pillowAvailable()) return t.skip('Requires Python with Pillow WebP support');
  const data = solidBmp(), alias = 'evidence\\copy.BMP', stored = 'assets/raw.bin';
  const conflict = 'evidence/taken.BMP', destination = 'evidence/TAKEN.webp';
  const files = { [stored]: { sha256: sha(data) }, [alias]: { sha256: sha(data) },
    [conflict]: { sha256: sha('bmp') }, [destination]: { sha256: sha('webp') } };
  const manifest = { schema: 2, legacy: true, topic: 'indexed', files, aliases: { [alias]: stored } };
  const f = await fixture(t, [{ name: 'old/' + stored, data }, { name: 'old/' + conflict, data: Buffer.from('bmp') },
    { name: 'old/' + destination, data: Buffer.from('webp') },
    { name: 'old/bdd-manifest.json', data: Buffer.from(JSON.stringify(manifest)) }]);
  const copy = t.mock.method(fs.promises, 'copyFile');
  const log = t.mock.method(console, 'log', () => {});
  syncBuiltinESMExports();
  let result;
  try {
    await recompressCommand(['--archive', f.archive]);
    result = JSON.parse(log.mock.calls[0].arguments[0]);
    assert.equal(copy.mock.calls.filter(({ arguments: [source] }) => /^payload-\d+$/.test(path.basename(source))).length, 0);
  } finally {
    copy.mock.restore();
    log.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(result.converted, 1);
  assert.deepEqual(result.skipped, [{ file: conflict, reason: 'name-conflict' }]);
  const restored = await expandArchive({ archive: f.archive, to: path.join(f.root, 'restored') });
  assert.deepEqual(await readFile(path.join(restored.folder, stored)), data);
  assert.equal(restored.manifest.files['evidence/copy.webp'].originalSha256, sha(data));
});

test('stale backups, an unavailable encoder and invalid aliases leave the archive and index untouched', async t => {
  const data = solidBmp();
  const f = await fixture(t, [{ name: 'evidence/source.bmp', data }]);
  const originalIndex = await readFile(f.index);
  for (const [suffix, message] of [['.bak', /備份/], ['.recompress.zip', /暫存檔/]]) {
    await writeFile(f.archive + suffix, 'preserve');
    await assert.rejects(recompressCommand(['--archive', f.archive]), message);
    assert.equal(await readFile(f.archive + suffix, 'utf8'), 'preserve');
    await rm(f.archive + suffix);
  }
  await assert.rejects(f.run({ BDD_WEBP_ENCODER: 'none' }), /Pillow/);
  assert.deepEqual(await readFile(f.archive), f.original);
  assert.deepEqual(await readFile(f.index), originalIndex);
  for (const [source, digest] of [['../absent', sha(data)], ['absent', sha(data)], ['source.bmp', '0'.repeat(64)]]) {
    const manifest = { topic: '歷史', files: { 'source.bmp': { sha256: digest }, 'alias.bmp': { sha256: digest } },
      aliases: { 'alias.bmp': source } };
    const bad = await fixture(t, [{ name: '歷史/source.bmp', data },
      { name: '歷史/bdd-manifest.json', data: Buffer.from(JSON.stringify(manifest)) }]);
    const index = await readFile(bad.index);
    await assert.rejects(recompressCommand(['--archive', bad.archive]), /不安全|alias|內容不符/);
    assert.deepEqual(await readFile(bad.archive), bad.original);
    assert.deepEqual(await readFile(bad.index), index);
    assert.deepEqual((await readdir(bad.root)).sort(), ['index.jsonl', '歷史.zip']);
  }
});

test('recompression preserves historical directory layouts and rolls back a failed index append', async t => {
  if (!pillowAvailable()) return t.skip('Requires Python with Pillow WebP support');
  const data = solidBmp();
  for (const [folder, withReport] of [['old/', true], ['', true], ['', false]]) {
    const entries = [{ name: folder + 'evidence/來源.bmp', data }];
    if (withReport) entries.push({ name: folder + 'REPORT.md', data: Buffer.from('evidence/' + encodeURIComponent('來源.bmp')) });
    const f = await fixture(t, entries), initial = await readFile(f.index);
    const originalOpen = fs.promises.open;
    const appendExisting = fs.constants.O_RDWR | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW ?? 0);
    const failAppend = t.mock.method(fs.promises, 'open', (file, flags, ...args) => {
      if (file === f.index && flags === appendExisting) throw new Error('simulated index append failure');
      return originalOpen(file, flags, ...args);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(recompressCommand(['--archive', f.archive]), /simulated index append failure/);
    } finally {
      failAppend.mock.restore();
      syncBuiltinESMExports();
    }
    assert.deepEqual(await readFile(f.archive), f.original);
    assert.deepEqual(await readFile(f.index), initial);
    assert.deepEqual((await readdir(f.root)).sort(), ['index.jsonl', '歷史.zip']);
    // Retry the real encoder and restore each historical layout after rollback.
    const retry = await archiveCommandJson(t, recompressCommand, ['--archive', f.archive]);
    assert.equal(retry.converted, 1);
    const to = path.join(f.root, 'restored');
    const restored = await expandArchive({ archive: f.archive, to });
    assert.equal(restored.folder, path.join(to, folder ? 'old' : '歷史'));
    assert.equal(restored.manifest.legacy, true);
    assert.equal(restored.manifest.recompressedFrom.sha256, f.originalSha256);
    assert.equal(restored.manifest.files['evidence/來源.webp'].originalSha256, sha(data));
    if (withReport) assert.equal(await readFile(path.join(restored.folder, 'REPORT.md'), 'utf8'), 'evidence/' + encodeURIComponent('來源.webp'));
  }
});

test('concurrent recompression keeps one index transition, historical references and the attachment hash', async t => {
  if (!pillowAvailable()) return t.skip('Requires Python with Pillow WebP support');
  const bmp = solidBmp();
  const source = 'evidence/測試.bmp';
  const ledger = { files: {
    [source]: { method: 'css', sha256: sha(bmp) },
    'evidence/second.bmp': { method: 'css', sha256: sha('previous image bytes') },
  } };
  const utf16 = text => Buffer.from('\uFEFF' + text, 'utf16le');
  const resultFile = 'coordination/attempt-2/result.json';
  const otherResult = 'misc/result.json';
  const result = { contractVersion: 1, scenarios: [{ actual: source, evidence: [
    './evidence\\測試.bmp#detail', source + '.txt', 'REPORT.md#test',
  ] }] };
  const originals = [
    { name: source, data: bmp }, { name: 'REPORT.md', data: utf16('![](' + source + ')') },
    { name: 'masking.json', data: utf16(JSON.stringify(ledger)) },
    { name: resultFile, data: utf16(JSON.stringify(result)) }, { name: otherResult, data: utf16(JSON.stringify(result)) },
    { name: 'evidence/second.bmp', data: bmp },
    { name: 'evidence/old.webp', data: Buffer.from('previously imported image') },
  ];
  const files = Object.fromEntries(originals.map(({ name, data }) => [name, { sha256: sha(data), size: data.length }]));
  Object.assign(files['evidence/old.webp'], {
    originalName: 'evidence/old.bmp', originalSha256: sha('unverified legacy claim'), encoder: 'pillow', lossless: true,
  });
  files['evidence\\old.webp'] = files['evidence/old.webp'];
  delete files['evidence/old.webp'];
  originals.push({ name: 'bdd-manifest.json', data: Buffer.from(JSON.stringify({ schema: 2, topic: '歷史', legacy: true, files })) });
  const f = await fixture(t, originals.map(entry => ({ ...entry, name: '歷史/' + entry.name })));
  const [a, b] = await Promise.allSettled([f.run(), f.run()]);
  const changed = [a, b].filter(result => result.status === 'fulfilled' && result.value.changed);
  assert.equal(changed.length, 1, String(a.reason ?? '') + String(b.reason ?? ''));
  for (const result of [a, b]) {
    if (result.status === 'rejected') assert.match(result.reason.message, /SHA-256|已變更|備份/);
  }
  const [state] = await readArchiveStates(f.index);
  const bytes = await readFile(f.archive);
  assert.equal(state.sha256, sha(bytes));
  assert.equal(state.issueCopySha256, f.originalSha256);
  assert.equal(state.status, 'uploaded-verified');
  assert.deepEqual(state.attachments, ['42']);
  const beforeRetry = await readFile(f.index);
  const events = beforeRetry.toString().trim().split('\n').map(line => JSON.parse(line));
  assert.equal(events.length, 3);
  assert.deepEqual(events[2].verifiedOriginalSha256, [sha(bmp)]);
  assert.equal((await archiveCommandJson(t, recompressCommand, ['--archive', f.archive])).changed, false);
  assert.deepEqual(await readFile(f.archive), bytes);
  assert.deepEqual(await readFile(f.index), beforeRetry);
  assert.deepEqual((await readdir(f.root)).sort(), ['index.jsonl', '歷史.zip']);
  const restored = await expandArchive({ archive: f.archive, to: path.join(f.root, 'restore') });
  assert.equal(restored.manifest.legacy, true);
  assert.equal(restored.manifest.files['evidence/old.webp'].originalSha256, sha('unverified legacy claim'));
  const webp = 'evidence/測試.webp';
  assert.equal(restored.manifest.files[webp].originalSha256, sha(bmp));
  const report = await readFile(path.join(restored.folder, 'REPORT.md'), 'utf8');
  assert.equal(report, '![](' + webp + ')');
  const savedLedger = JSON.parse(await readFile(path.join(restored.folder, 'masking.json'), 'utf8'));
  assert.equal(savedLedger.files[webp].derivedFrom.sha256, sha(bmp));
  const mask = await archiveCommandJson(t, maskCommand, ['--dir', restored.folder, '--status']);
  assert.ok(mask.unmasked.includes('evidence/second.webp'));
  const rewritten = JSON.parse(await readFile(path.join(restored.folder, resultFile), 'utf8'));
  assert.deepEqual(rewritten.scenarios[0], { actual: source, evidence: [webp + '#detail', source + '.txt', 'REPORT.md#test'] });
  assert.equal(restored.manifest.rewrittenLinks[resultFile], 1);
  assert.deepEqual(await readFile(path.join(restored.folder, otherResult)), utf16(JSON.stringify(result)));
});
