import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { sha256File } from '../scripts/lib/mask-ledger.mjs';
import { maskCommand } from '../scripts/lib/mask-evidence.mjs';
import { artifact, evidenceChecker } from '../scripts/lib/summary-evidence.mjs';
import { archiveCommandJson as commandJson } from './archive-command-fixture.mjs';

const cli = fileURLToPath(new URL('../scripts/bdd.mjs', import.meta.url));
const execute = promisify(execFile);
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-test-mask-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, '.bdd', '報告');
  const images = path.join(dir, 'evidence');
  fs.mkdirSync(images, { recursive: true });
  const ledger = path.join(dir, 'masking.json');
  function runCli(...args) {
    return execute(process.execPath, [cli, 'mask-evidence', '--dir', dir, ...args]).then(r => JSON.parse(r.stdout));
  }
  const run = (...args) => commandJson(t, maskCommand, ['--dir', dir, ...args]);
  return { dir, images, ledger, run, runCli };
}

test('status and concurrent marks retain existing ledger fields and detect later edits', async t => {
  const { dir, images, ledger, run, runCli } = fixture(t);
  const a = path.join(images, '舊.png');
  const b = path.join(images, 'new#1.webp');
  const c = path.join(images, 'other.gif');
  for (const [i, file] of [a, b, c].entries()) fs.writeFileSync(file, 'fixture' + i);
  fs.writeFileSync(path.join(images, 'report.txt'), 'report');
  fs.writeFileSync(ledger, '\uFEFF' + JSON.stringify({ schema: 1, files: {
    'evidence/舊.png': { sha256: sha256File(a).toLowerCase(), method: 'css', note: '歷史紀錄' },
  } }));
  let status;
  t.mock.method(console, 'log', value => { status = JSON.parse(value); });
  await maskCommand(['--dir', dir, '--status']);
  assert.equal(status.masked, 1);
  await assert.rejects(maskCommand(['--dir', dir, '--mark', '--method', 'exempt']), /--note/);
  await Promise.all([
    runCli('--mark', '--method', 'css', '--pattern', 'NEW#?.WEBP'),
    runCli('--mark', '--method', 'exempt', '--note', 'synthetic', '--pattern', 'evidence/othe[r].gif'),
  ]);
  await maskCommand(['--dir', dir, '--status']);
  assert.equal(status.masked, 3);
  const saved = JSON.parse(fs.readFileSync(ledger, 'utf8'));
  assert.equal(saved.schema, 1);
  assert.equal(saved.files['evidence/舊.png'].note, '歷史紀錄');
  assert.equal(saved.files['evidence/new#1.webp'].sha256, sha256File(b));
  assert.equal(saved.files['evidence/other.gif'].method, 'exempt');
  assert.equal(saved.files['evidence/other.gif'].note, 'synthetic');
  fs.appendFileSync(b, 'changed');
  assert.deepEqual((await run('--status')).unmasked, ['evidence/new#1.webp']);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['evidence', 'masking.json']);
});

test('an exemption requires a reason and applying a mask requires configured rectangles', async t => {
  const { dir, images, ledger } = fixture(t);
  const file = path.join(images, 'chart.png');
  fs.writeFileSync(file, 'original');
  await assert.rejects(maskCommand(['--dir', dir, '--mark', '--method', 'exempt']), /--note/);
  await assert.rejects(maskCommand(['--dir', dir, '--apply']), /mask\.rects/);
  assert.equal(fs.existsSync(ledger), false);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original');
});

test('mask status compares every byte past the first hash chunk', async t => {
  const { images, ledger, run } = fixture(t);
  const file = path.join(images, 'large.png');
  const bytes = Buffer.alloc(1024 * 1024 + 3, 17);
  const digest = createHash('sha256').update(bytes).digest('hex');
  fs.writeFileSync(file, bytes);
  fs.writeFileSync(ledger, JSON.stringify({ files: { 'evidence/large.png': { method: 'css', sha256: digest } } }));
  assert.equal((await run('--status')).masked, 1);
  bytes[bytes.length - 1]++;
  fs.writeFileSync(file, bytes);
  assert.deepEqual((await run('--status', '--brief')).problems, [{ file: 'evidence/large.png', state: 'stale' }]);
});

test('duplicate restored evidence keys cannot be silently certified by a mark', async t => {
  const { dir, images, ledger } = fixture(t);
  fs.writeFileSync(path.join(images, 'same.png'), 'image');
  const original = JSON.stringify({ files: { 'evidence/same.png': { method: 'css' }, 'EVIDENCE/same.png': { method: 'rect' } } });
  fs.writeFileSync(ledger, original);
  await assert.rejects(maskCommand(['--dir', dir, '--mark', '--method', 'css']), /Duplicate evidence path/);
  assert.equal(fs.readFileSync(ledger, 'utf8'), original);
  assert.equal(fs.existsSync(ledger + '.lock'), false);
});

test('waiting for a mask writer cannot discard its unpublished ledger on timeout', async t => {
  const { dir, ledger } = fixture(t);
  const lock = ledger + '.lock';
  fs.writeFileSync(lock, 'active writer');
  let clock = 0;
  t.mock.method(Date, 'now', () => (clock += 10001));
  await assert.rejects(maskCommand(['--dir', dir, '--mark', '--method', 'css']), /鎖定中/);
  assert.equal(fs.readFileSync(lock, 'utf8'), 'active writer');
  assert.equal(fs.existsSync(ledger), false);
});

test('a failed ledger flush preserves the previous file and permits a retry', async t => {
  const { images, ledger, run } = fixture(t);
  const original = '{"files":{},"note":"existing"}';
  fs.writeFileSync(ledger, original);
  fs.writeFileSync(path.join(images, 'new.png'), 'fixture');
  const flush = t.mock.method(fs, 'fsyncSync', () => { throw new Error('ledger flush failed'); });
  await assert.rejects(run('--mark', '--method', 'css'), /ledger flush failed/);
  assert.equal(fs.readFileSync(ledger, 'utf8'), original);
  assert.equal(fs.existsSync(ledger + '.lock'), false);
  flush.mock.restore();
  assert.deepEqual((await run('--mark', '--method', 'css')).marked, ['evidence/new.png']);
});

test('a scoped mask audits and applies only the selected evidence and preserves an unreadable ledger', async t => {
  const { dir, images, ledger, run } = fixture(t);
  const bytes = bmp();
  for (const file of ['batch-a.bmp', 'batch-b.bmp']) fs.writeFileSync(path.join(images, file), bytes);
  fs.writeFileSync(path.join(path.dirname(dir), 'config.json'), JSON.stringify({
    mask: { rects: [{ glob: '*.bmp', rect: [0, 0, 1, 1] }] },
  }));
  const selected = ['--pattern', 'batch-a*'];
  assert.deepEqual((await run('--status', '--brief', ...selected)).problems,
    [{ file: 'evidence/batch-a.bmp', state: 'unmasked' }]);
  if (process.platform === 'win32') {
    const applied = await run('--apply', ...selected);
    assert.deepEqual(applied.applied, ['evidence/batch-a.bmp']);
    assert.equal(applied.pattern, selected[1]);
    assert.deepEqual(fs.readFileSync(path.join(images, 'batch-b.bmp')), bytes);
  }
  for (const args of [['--status', '--force'], ['--apply', '--method', 'css'], ['--status', '--note', 'x']]) {
    await assert.rejects(maskCommand(['--dir', dir, ...args]), /須搭配/);
  }
  const invalid = Buffer.concat([Buffer.from('{"note":"'), Buffer.from([255]), Buffer.from('"}')]);
  fs.writeFileSync(ledger, invalid);
  await assert.rejects(maskCommand(['--dir', dir, '--mark', '--method', 'css']), /encoded data|UTF-8/i);
  assert.deepEqual(fs.readFileSync(ledger), invalid);
});

test('rectangle masks retain the original frames when given an animated GIF', { skip: process.platform !== 'win32' }, async t => {
  const { dir, images, ledger } = fixture(t);
  const gif = Buffer.from('R0lGODlhAgACAIEAAP8AAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAAAgACAAAIBgABCAQQEAAh+QQBCgABACwAAAAAAgACAIEAAP8AAAAAAAAAAAAIBgABCAQQEAA7', 'base64');
  const file = path.join(images, 'animation.gif');
  fs.writeFileSync(file, gif);
  fs.writeFileSync(path.join(path.dirname(dir), 'config.json'), '{"mask":{"rects":[{"glob":"*.gif","rect":[0,0,1,1]}]}}');
  await assert.rejects(maskCommand(['--dir', dir, '--apply']), /Multi-frame/);
  assert.deepEqual(fs.readFileSync(file), gif);
  assert.equal(fs.existsSync(ledger), false);
});

for (const matches of [true, false]) {
  test(`apply with ${matches ? 'already masked images' : 'no matching images'} leaves an existing ledger untouched`, async t => {
    const { dir, images, ledger } = fixture(t);
    const names = ['a.png', 'b.png'];
    const files = {};
    for (const name of names) {
      const file = path.join(images, name);
      fs.writeFileSync(file, name);
      files['evidence/' + name] = { sha256: sha256File(file).toLowerCase(), method: 'css' };
    }
    const saved = '\uFEFF' + JSON.stringify({ schema: 1, files });
    fs.writeFileSync(ledger, saved);
    fs.writeFileSync(path.join(path.dirname(dir), 'config.json'), JSON.stringify({
      mask: { rects: [{ glob: matches ? '*.png' : '*.gif', rect: [0, 0, 1, 1] }] },
    }));
    const lock = ledger + '.lock';
    const reads = [];
    const open = fs.openSync;
    t.mock.method(fs, 'openSync', (file, flags, ...args) => {
      if (flags === 'r' && path.dirname(file) === images) {
        assert.ok(fs.existsSync(lock));
        reads.push(path.basename(file));
      }
      return open(file, flags, ...args);
    });
    const write = t.mock.method(fs, 'writeFileSync');
    const sync = t.mock.method(fs, 'fsyncSync');
    const rename = t.mock.method(fs, 'renameSync');
    const unlink = t.mock.method(fs, 'unlinkSync');
    const compare = t.mock.method(String.prototype, 'localeCompare');
    let result;
    t.mock.method(console, 'log', value => { result = JSON.parse(value); });
    await maskCommand(['--dir', dir, '--apply']);
    assert.deepEqual(result, { dir, applied: [], skippedAlreadyMasked: matches ? Object.keys(files) : [] });
    assert.deepEqual(reads, matches ? names : []);
    assert.equal(compare.mock.callCount(), 0);
    assert.deepEqual([write.mock.callCount(), sync.mock.callCount(), rename.mock.callCount()], [0, 0, 0]);
    assert.ok(unlink.mock.calls.some(call => call.arguments[0] === lock));
    assert.equal(fs.existsSync(lock), false);
    assert.equal(fs.readFileSync(ledger, 'utf8'), saved);
  });
}

test('apply with no matching images still creates the first ledger', async t => {
  const { dir, images, ledger, run } = fixture(t);
  fs.writeFileSync(path.join(images, 'unmatched.gif'), 'unmatched');
  fs.writeFileSync(path.join(path.dirname(dir), 'config.json'), JSON.stringify({
    mask: { rects: [{ glob: '*.png', rect: [0, 0, 1, 1] }] },
  }));
  assert.deepEqual(await run('--apply'), { dir, applied: [], skippedAlreadyMasked: [] });
  assert.deepEqual(await run('--apply', '--brief'), { dir, applied: [], skippedAlreadyMaskedCount: 0 });
  assert.deepEqual(JSON.parse(fs.readFileSync(ledger)), { files: {} });
  assert.equal(fs.existsSync(ledger + '.lock'), false);
});

test('brief masking status lists only changed and unregistered images with their original spelling', async t => {
  const { dir, ledger, run } = fixture(t);
  const first = 'evidence/舊圖.PNG';
  const second = 'evidence/Z.GIF';
  fs.writeFileSync(path.join(dir, first), 'original');
  fs.writeFileSync(ledger, JSON.stringify({ files: {
    [first]: { sha256: sha256File(path.join(dir, first)), method: 'css' },
  } }));
  assert.deepEqual(await run('--status', '--brief'), { dir, total: 1, masked: 1, problems: [] });

  fs.writeFileSync(path.join(dir, first), 'modified');
  fs.writeFileSync(path.join(dir, second), 'new');
  assert.deepEqual(await run('--status', '--brief'), { dir, total: 2, masked: 0, problems: [
    { file: second, state: 'unmasked' }, { file: first, state: 'stale' },
  ] });
  const saved = fs.readFileSync(ledger);
  await assert.rejects(maskCommand(['--dir', dir, '--brief', '--mark', '--method', 'css']), /--brief.*--status/);
  assert.deepEqual(fs.readFileSync(ledger), saved);
});

test('status lists nested unregistered images in order without looking up every leaf', async t => {
  const { dir, images } = fixture(t);
  const nested = path.join(images, 'nested');
  fs.mkdirSync(nested);
  for (const name of ['z.jpg', 'nested/q.png', 'nested/a.GIF', 'nested/debug.log', 'A.bmp']) {
    fs.writeFileSync(path.join(images, name), 'fixture');
  }
  const lookup = t.mock.method(fs, 'lstatSync');
  let result;
  t.mock.method(console, 'log', value => { result = JSON.parse(value); });
  await maskCommand(['--dir', dir, '--status']);
  assert.deepEqual(result.unmasked, ['evidence/A.bmp', 'evidence/nested/a.GIF', 'evidence/nested/q.png', 'evidence/z.jpg']);
  const leafLookups = lookup.mock.calls.filter(call => call.arguments[0].startsWith(images + path.sep) &&
    call.arguments[0] !== nested);
  assert.equal(leafLookups.length, 0);
});

test('mask discovery accepts an absent evidence folder and rejects a nested directory link', async t => {
  const { dir, images, ledger } = fixture(t);
  let result;
  t.mock.method(console, 'log', value => { result = JSON.parse(value); });
  fs.rmdirSync(images);
  await maskCommand(['--dir', dir, '--status', '--brief']);
  assert.deepEqual(result, { dir, total: 0, masked: 0, problems: [] });
  const nested = path.join(images, 'nested');
  fs.mkdirSync(nested, { recursive: true });
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(nested, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(maskCommand(['--dir', dir, '--mark', '--method', 'css']), /Linked evidence.*nested\/linked/);
  assert.equal(fs.existsSync(ledger), false);
});

test('a restored Windows evidence directory retains its spelling for masking and summary verification', async t => {
  const { dir, images, ledger, run } = fixture(t);
  const restored = path.join(dir, 'EVIDENCE');
  // The intermediate name allows case-only renames on Windows and macOS.
  fs.renameSync(images, images + '-temp');
  fs.renameSync(images + '-temp', restored);
  const file = 'EVIDENCE/舊.png';
  fs.writeFileSync(path.join(dir, file), 'fixture');
  assert.deepEqual((await run('--status')).unmasked, [file]);
  const record = { sha256: sha256File(path.join(dir, file)), method: 'css' };
  fs.writeFileSync(ledger, JSON.stringify({ files: { 'evidence/舊.png': record } }));
  assert.equal((await run('--status')).masked, 1);
  assert.doesNotThrow(() => evidenceChecker(dir)('evidence/舊.png', true));
  assert.deepEqual((await run('--mark', '--method', 'css')).marked, [file]);
  assert.equal(JSON.parse(fs.readFileSync(ledger)).files[file].method, 'css');
  const check = evidenceChecker(dir);
  assert.doesNotThrow(() => check(file, true));

  // Simulate a case-sensitive volume using the same restored directory on every OS.
  const stat = fs.lstatSync;
  const inspected = t.mock.method(fs, 'lstatSync', (name, ...options) => name === images ? undefined : stat(name, ...options));
  const listings = t.mock.method(fs, 'readdirSync');
  const restoredFile = path.join(dir, file);
  assert.equal(artifact(dir, file), restoredFile);
  assert.deepEqual(inspected.mock.calls.map(call => call.arguments[0]), [dir, restored, restoredFile]);
  assert.throws(() => artifact(dir, 'EVIDENCE/missing.txt'), /Missing artifact/);
  assert.throws(() => artifact(dir, './evidence/舊.png'), /Missing artifact/);
  assert.equal(listings.mock.callCount(), 0);
  assert.equal(artifact(dir, 'evidence/舊.png'), restoredFile);
  assert.equal(artifact(dir, 'evidence/../masking.json'), ledger);
  assert.equal(listings.mock.callCount(), 2);
  assert.throws(() => artifact(path.join(dir, 'missing-root'), 'evidence/file.txt'), { code: 'ENOENT' });
});

// Each bottom-up scanline holds two black BGR pixels and two bytes of padding.
function bmp(height = 1) {
  const data = Buffer.alloc(54 + 8 * height);
  data.write('BM');
  data.writeUInt32LE(data.length, 2);
  data.writeUInt32LE(54, 10);
  data.writeUInt32LE(40, 14);
  data.writeInt32LE(2, 18);
  data.writeInt32LE(height, 22);
  data.writeUInt16LE(1, 26);
  data.writeUInt16LE(24, 28);
  data.writeUInt32LE(8 * height, 34);
  return data;
}

test('rectangle masking reuses a stale source digest and rechecks the source after rendering', {
  skip: process.platform !== 'win32',
}, async t => {
  const { dir, images, ledger } = fixture(t);
  const file = path.join(images, 'test.bmp');
  fs.writeFileSync(file, bmp());
  fs.writeFileSync(ledger, JSON.stringify({ files: { 'evidence/test.bmp': { method: 'css', sha256: '0'.repeat(64) } } }));
  fs.writeFileSync(path.join(path.dirname(dir), 'config.json'), JSON.stringify({
    mask: { rects: [{ glob: '*.bmp', rect: [1, 0, 2, 1], color: '#00ff00' }] },
  }));
  const open = fs.openSync, openSource = [];
  let injectEdit = false;
  t.mock.method(fs, 'openSync', (name, flags, ...args) => {
    if (name === file && flags === 'r') {
      openSource.push(name);
      if (injectEdit && openSource.length === 2) fs.writeFileSync(file, 'new evidence');
    }
    return open(name, flags, ...args);
  });
  let summary;
  t.mock.method(console, 'log', value => { summary = JSON.parse(value); });
  await maskCommand(['--dir', dir, '--apply']);
  assert.deepEqual(summary.applied, ['evidence/test.bmp']);
  assert.equal(openSource.length, 2);
  assert.equal(JSON.parse(fs.readFileSync(ledger)).files['evidence/test.bmp'].sha256, sha256File(file));
  const saved = fs.readFileSync(ledger);
  const earlier = path.join(images, 'a-first.bmp');
  const original = bmp();
  fs.writeFileSync(earlier, original);
  fs.writeFileSync(file, bmp());
  openSource.length = 0;
  injectEdit = true;
  await assert.rejects(maskCommand(['--dir', dir, '--apply']), /Evidence changed/);
  assert.deepEqual(fs.readFileSync(earlier), original);
  assert.deepEqual(fs.readFileSync(ledger), saved);
  assert.equal(fs.readFileSync(file, 'utf8'), 'new evidence');
});

test('rectangle masking clips to image bounds and refuses to certify invisible or empty masks', {
  skip: process.platform !== 'win32',
}, async t => {
  const { dir, images, ledger, run } = fixture(t);
  const file = path.join(images, '截圖.bmp');
  fs.writeFileSync(file, bmp(2));
  const config = path.join(path.dirname(dir), 'config.json');
  const rule = { name: 'hide', glob: '*.bmp', rect: [1, -2, 10, 1], color: '#ff0000' };
  const saveRule = change => fs.writeFileSync(config, JSON.stringify({ mask: { rects: [{ ...rule, ...change }] } }));
  saveRule({});
  assert.deepEqual((await run('--apply')).applied, ['evidence/截圖.bmp']);
  const pixels = fs.readFileSync(file);
  const offset = pixels.readUInt32LE(10);
  assert.equal(pixels.readInt32LE(18), 2);
  const height = pixels.readInt32LE(22);
  assert.equal(Math.abs(height), 2);
  const bytesPerPixel = pixels.readUInt16LE(28) / 8;
  const rowBytes = Math.ceil(2 * bytesPerPixel / 4) * 4;
  for (const y of [0, 1]) for (const x of [0, 1]) {
    const index = offset + (height > 0 ? 1 - y : y) * rowBytes + x * bytesPerPixel;
    assert.deepEqual([...pixels.subarray(index, index + 3)], x === 1 && y === 0 ? [0, 0, 255] : [0, 0, 0]);
  }
  const previous = fs.readFileSync(ledger);
  assert.equal(JSON.parse(previous).files['evidence/截圖.bmp'].sha256, sha256File(file));
  let result;
  t.mock.method(console, 'log', value => { result = JSON.parse(value); });
  async function apply(...args) {
    assert.equal(await maskCommand(['--dir', dir, '--apply', ...args]), 0);
    return result;
  }
  assert.deepEqual((await apply()).skippedAlreadyMasked, ['evidence/截圖.bmp']);
  assert.deepEqual(await apply('--brief'), { dir, applied: [], skippedAlreadyMaskedCount: 1 });
  saveRule({ rect: [9, 9, 10, 10] });
  await assert.rejects(apply('--force'), /covers no pixels after clipping: width and height/);
  for (const [rect, axis] of [[[2, 0, 3, 1], 'width'], [[0, 2, 1, 3], 'height']]) {
    saveRule({ rect });
    await assert.rejects(apply('--force'), error =>
      error.message.includes('covers no pixels after clipping: ' + axis) &&
      !error.message.includes('width and height') && !error.message.includes(file));
    assert.deepEqual(fs.readFileSync(file), pixels);
    assert.deepEqual(fs.readFileSync(ledger), previous);
  }
  saveRule({ color: 'Transparent' });
  await assert.rejects(apply('--force'), /opaque/);
  assert.deepEqual(fs.readFileSync(file), pixels);
  assert.deepEqual(fs.readFileSync(ledger), previous);
  saveRule({});
  assert.deepEqual(await apply('--force', '--note', 'refresh', '--brief'),
    { dir, applied: ['evidence/截圖.bmp'], skippedAlreadyMaskedCount: 0 });
  assert.equal(JSON.parse(fs.readFileSync(ledger)).files['evidence/截圖.bmp'].note, 'refresh');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['evidence', 'masking.json']);
  fs.writeFileSync(path.join(images, 'other.bmp'), bmp());
  const rules = Array.from({ length: 24 }, (_, n) => ({ ...rule, name: 'rule-' + n }));
  fs.writeFileSync(config, JSON.stringify({ mask: { rects: [...rules, { ...rule, glob: '*.png' }] } }));
  const write = fs.writeFileSync;
  let request;
  t.mock.method(fs, 'writeFileSync', (name, data, ...options) => {
    if (typeof name === 'string' && path.basename(name) === 'jobs.json') request = JSON.parse(data);
    return write(name, data, ...options);
  });
  const glob = t.mock.method(RegExp.prototype, 'test');
  await apply('--force');
  const tests = glob.mock.calls.filter(call => call.this.source === '^[\\s\\S]*\\.bmp$');
  glob.mock.restore();
  assert.equal(tests.length, 2);
  assert.equal(request.rules.length, rules.length);
  assert.deepEqual(request.jobs.map(job => job.rules), Array(2).fill(rules.map((_, i) => i)));
  assert.deepEqual(JSON.parse(fs.readFileSync(ledger)).files['evidence/other.bmp'].rules, rules.map(r => r.name));
});
