import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { Readable } from 'node:stream';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { appendIndexEvents, archiveIssue, countArchiveStatuses, previousArchives, readArchiveStates, withIndexLock } from '../scripts/lib/archive-index.mjs';
import { archiveIndexCommand } from '../scripts/lib/archive-manager.mjs';
import { archiveCommandJson } from './archive-command-fixture.mjs';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../scripts/bdd.mjs', import.meta.url));
const appendExisting = fs.constants.O_RDWR | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW ?? 0);

test('chunk replay accepts split UTF-8, mixed delimiters and a final unterminated row', async t => {
  const { root, index } = await fixture(t);
  await mkdir(root);
  const archive = path.join(root, '保留.zip');
  const created = { event: 'created', archive, topic: '測試' };
  const status = { event: 'status', archive, status: 'uploaded', attachments: ['附件'] };
  const bytes = Buffer.from('\uFEFF' + JSON.stringify(created) + '\r\n \t\r\uFEFF' + JSON.stringify(status));
  await writeFile(index, bytes);
  const original = fs.createReadStream;
  const stream = t.mock.method(fs, 'createReadStream', (file, options) => file === index ?
    Readable.from(Array.from(bytes, byte => Buffer.from([byte]))) : original(file, options));
  syncBuiltinESMExports();
  try {
    const [state] = await readArchiveStates(index, { brief: true, status: 'uploaded' });
    assert.deepEqual(state, { archive, issue: null, topic: '測試', status: 'uploaded', attachments: ['附件'],
      legacy: false, recompressed: false });
  } finally {
    stream.mock.restore();
    syncBuiltinESMExports();
  }
});

test('consecutive and interleaved status events resolve each repeated absolute archive path once', async t => {
  const { root, index } = await fixture(t);
  await mkdir(root);
  const archive = path.join(root, '保留.zip');
  const other = path.join(root, '另一個.zip');
  const rows = [{ event: 'created', archive }, { event: 'created', archive: other }, ...Array.from({ length: 40 }, (_, i) => ({
    event: 'status', archive: i % 3 ? archive : other, status: 'uploaded', attachments: [i],
  }))];
  await writeFile(index, rows.map(row => JSON.stringify(row)).join('\n'));
  const resolve = path.resolve;
  let calls = 0;
  t.mock.method(path, 'resolve', (...args) => {
    if (args.length === 1 && (args[0] === archive || args[0] === other)) calls++;
    return resolve(...args);
  });
  const [state, second] = await readArchiveStates(index);
  assert.deepEqual(state.attachments, [38]);
  assert.deepEqual(second.attachments, [39]);
  assert.equal(calls, 2);
});

test('single archive replay skips unrelated basenames, matches relative dot segments and validates every row', async t => {
  const { root, index } = await fixture(t);
  await mkdir(root);
  const wanted = path.join(root, 'wanted.zip');
  const relative = path.relative(process.cwd(), wanted) + path.sep + 'nested' + path.sep + '..';
  const unrelated = new Set(Array.from({ length: 80 }, (_, i) => path.join(root, 'other-' + i + '.zip')));
  const rows = Array.from(unrelated, archive => ({ event: 'created', archive }));
  rows.push({ event: 'created', archive: relative }, { event: 'status', archive: wanted, status: 'uploaded' });
  await writeFile(index, rows.map(row => JSON.stringify(row)).join('\n'));
  const resolve = path.resolve;
  let unrelatedResolves = 0;
  t.mock.method(path, 'resolve', (...args) => {
    if (args.length === 1 && unrelated.has(args[0])) unrelatedResolves++;
    return resolve(...args);
  });
  const states = await readArchiveStates(index, { archive: wanted, brief: true });
  assert.deepEqual(states.map(s => [s.archive, s.status]), [[relative, 'uploaded']]);
  assert.equal(unrelatedResolves, 0);
  await fs.promises.appendFile(index, '\n{"event":"created","archive":"other.zip",broken');
  await assert.rejects(readArchiveStates(index, { archive: wanted }), SyntaxError);
});

test('batch entry lookup replays once and skips unrelated paths even for historical replacements', async t => {
  const { root, index } = await fixture(t);
  await mkdir(root);
  const [first, second, third] = ['one', 'two', 'three'].map(name => path.join(root, name, 'same.zip'));
  const other = path.join(root, 'old.zip'), replacement = path.join(root, 'new.zip');
  const sourceDir = path.join(root, '.bdd', '42-invoice', 'groups', 'api');
  const rows = [
    { event: 'created', archive: first, sourceDir, topic: 'api' },
    { event: 'created', archive: second, issue: '7', topic: 'api' },
    { event: 'created', archive: third, issue: '42', topic: 'api' },
    { event: 'created', archive: other, issue: '7' },
    { event: 'created', archive: replacement, issue: '7', at: '2' },
    ...[other, first, second].map(archive => ({ event: 'status', archive, status: 'superseded', by: replacement, at: '2' })),
  ];
  await writeFile(index, rows.map(row => JSON.stringify(row)).join('\n'));
  const list = ['--list', '--archive-root', root, '--entry', second, '--entry', 'one/same.zip',
    '--entry', first, '--entry', 'one/nested/../same.zip', '--entry', 'missing.zip'];
  const query = (...args) => archiveCommandJson(t, archiveIndexCommand, [...list, ...args]);
  const resolve = path.resolve, lstat = fs.promises.lstat, stream = fs.createReadStream;
  const checked = [];
  let unrelatedResolves = 0, reads = 0;
  t.mock.method(path, 'resolve', (...args) => {
    if (args.length === 1 && (args[0] === other || args[0] === replacement)) unrelatedResolves++;
    return resolve(...args);
  });
  const stats = t.mock.method(fs.promises, 'lstat', (file, ...args) => {
    if (file !== index) checked.push(file);
    return lstat(file, ...args);
  });
  const input = t.mock.method(fs, 'createReadStream', (file, ...args) => {
    if (file === index) reads++;
    return stream(file, ...args);
  });
  syncBuiltinESMExports();
  try {
    const full = await query();
    assert.equal(reads, 1);
    assert.equal(unrelatedResolves, 0);
    assert.deepEqual(checked, [first, second]);
    assert.deepEqual(full.archives.map(row => [row.archive, row.status]), [[first, 'local-only'], [second, 'superseded']]);
    assert.equal(full.archives[0].sourceDir, sourceDir);
    assert.equal(Object.hasOwn(full.archives[1], 'sourceDir'), false);
    checked.length = 0;
    assert.deepEqual(await query('--count-by-status', '--only-status', 'superseded'),
      { archiveRoot: root, count: 1, byStatus: { superseded: 1 } });
    assert.deepEqual(checked, []);
    const brief = await query('--brief', '--issue', '42', '--topic', 'API');
    assert.equal(brief.count, 1);
    assert.equal(brief.archives[0].archive, path.relative(root, first));
    assert.equal(Object.hasOwn(brief.archives[0], 'sourceDir'), false);
    assert.deepEqual(checked, [first]);
    assert.equal(reads, 3);
  } finally {
    stats.mock.restore();
    input.mock.restore();
    syncBuiltinESMExports();
  }
});

test('filtered status counts discard unrelated creations while listings retain the first creation order', async t => {
  const { root, index } = await fixture(t);
  await mkdir(root);
  const first = path.join(root, 'first.zip'), second = path.join(root, 'second.zip');
  const unrelated = Array.from({ length: 80 }, (_, i) => path.join(root, 'other-' + i + '.zip'));
  const created = (archive, issue) => ({ event: 'created', archive, issue });
  const rows = [created(first, '7'), ...unrelated.map(archive => created(archive, '7')),
    created(second, '42'), created(first, '42'), created(unrelated[0], '42'),
    ...[first, second, unrelated[0]].map(archive => ({ event: 'status', archive, status: 'uploaded' })),
    created(unrelated[0], '7')];
  await writeFile(index, rows.map(row => JSON.stringify(row)).join('\n'));
  const unrelatedKeys = new Set(unrelated.map(file => process.platform === 'win32' ? file.toLowerCase() : file));
  const filters = { issue: '42', status: 'uploaded' };
  const set = Map.prototype.set;
  let placeholders = 0, counts;
  try {
    Map.prototype.set = function (key, value) {
      if (value === null && unrelatedKeys.has(key)) placeholders++;
      return set.call(this, key, value);
    };
    counts = await countArchiveStatuses(index, filters);
  } finally { Map.prototype.set = set; }
  assert.equal(placeholders, 0);
  assert.equal(counts.count, 2);
  assert.deepEqual({ ...counts.byStatus }, { uploaded: 2 });
  assert.deepEqual((await readArchiveStates(index, filters)).map(s => s.archive), [first, second]);
});

test('replay rejects malformed UTF-8 and a short snapshot ending at a valid event boundary', async t => {
  const { root, index } = await fixture(t);
  await mkdir(root);
  // A replacement character in an archive path could otherwise merge distinct records.
  await writeFile(index, Buffer.concat([Buffer.from('{"event":"created","archive":"'), Buffer.from([0xff]), Buffer.from('.zip"}')]));
  await assert.rejects(readArchiveStates(index), /utf-8/i);
  const created = '{"event":"created","archive":"first.zip"}\n';
  const status = '{"event":"status","archive":"first.zip","status":"superseded"}\n';
  await writeFile(index, created + status);
  const hook = t.mock.method(fs, 'createReadStream', () => Readable.from([Buffer.from(created)]));
  syncBuiltinESMExports();
  try { await assert.rejects(readArchiveStates(index), /索引讀取不完整/); }
  finally { hook.mock.restore(); syncBuiltinESMExports(); }
});

test('large filtered index replay hashes only the captured bytes in bounded sequential reads', async t => {
  const { root, index } = await fixture(t);
  await mkdir(root);
  const row = value => JSON.stringify(value) + '\r\n';
  const created = { event: 'created', archive: '保留.zip', issue: '42', topic: 'UI', sha256: 'v1' };
  const ignored = { event: 'created', archive: 'other.zip', issue: '7', topic: 'UI' };
  const status = { event: 'status', archive: created.archive, status: 'uploaded-verified', attachments: ['1234'] };
  const header = Buffer.from('\uFEFF' + row(created) + row(ignored));
  const other = row({ ...status, archive: ignored.archive, attachments: ['x'.repeat(16 * 1024)] });
  const block = Buffer.from(other.repeat(16));
  const blocks = [header, ...Array(Math.ceil(8 * 1024 ** 2 / block.length)).fill(block), Buffer.from(row(status))];
  await writeFile(index, blocks);
  const expected = createHash('sha256');
  for (const bytes of blocks) expected.update(bytes);

  const digest = createHash('sha256');
  let reads = 0;
  const states = await readArchiveStates(index, { issue: '42', topic: 'ui', digest: { update(bytes) {
    assert.ok(bytes.length <= 1024 ** 2, 'oversized index chunk: ' + bytes.length);
    if (++reads === 1) fs.appendFileSync(index, row({ ...status, status: 'superseded' }));
    digest.update(bytes);
  } } });
  assert.equal(digest.digest('hex'), expected.digest('hex'));
  assert.deepEqual(states.map(s => [s.archive, s.sha256, s.status, s.attachments]),
    [[created.archive, 'v1', 'uploaded-verified', ['1234']]]);
  assert.ok(reads > 1 && reads <= 16, 'large snapshot was read in ' + reads + ' chunks');
});

test('group archives infer their issue from both documented dispatch layouts', () => {
  const issueFor = (sourceDir, issue) => archiveIssue({ issue, sourceDir, topic: 'ui' }, { includeBatchDirectory: true });
  assert.equal(issueFor('repo/.bdd/5410-topic/dispatch-R1/groups/ui'), '5410');
  const batch = 'repo\\.bdd\\5410-topic\\release-round\\groups\\ui';
  assert.equal(issueFor(batch), '5410');
  assert.equal(issueFor(batch, 422), '422');
  assert.equal(issueFor('repo/.bdd/5410-topic/groups/ui'), '5410');
  assert.equal(issueFor('repo/.bdd/5410-topic/notes/ui'), '');
  assert.equal(issueFor('repo/.bdd/5410-topic/dispatch-R1/extra/groups/ui'), '');
  assert.equal(archiveIssue({ sourceDir: batch, topic: 'ui' }), '');
});

async function fixture(t) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bdd-index-test-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'store');
  const source = path.join(dir, '舊證據.zip');
  const index = path.join(root, 'index.jsonl');
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, BDD_ARCHIVE_ROOT: '' };
  const run = async (...args) => JSON.parse((await exec(process.execPath, [cli, 'archive-index', ...args], { cwd: dir, env })).stdout);
  const importArgs = ['--import', '--archive-root', 'store', '--issue', '42', '--topic', '42-test', '--archive', source];
  return { dir, root, index, source, importArgs, run };
}

async function importFixture(t) {
  const f = await fixture(t);
  await writeFile(f.source, 'original');
  const importSource = (topic = '42-test', file = f.source) => archiveCommandJson(t, archiveIndexCommand,
    ['--import', '--archive-root', f.root, '--issue', '42', '--topic', topic, '--archive', file]);
  return { ...f, importSource };
}

test('replays historical BOM-prefixed events, preserves the first issue hash and retains attachments', async t => {
  const { root, index, run } = await fixture(t);
  const empty = await archiveCommandJson(t, archiveIndexCommand, ['--list', '--archive-root', path.relative(process.cwd(), root)]);
  assert.deepEqual(empty, { archiveRoot: root, count: 0, archives: [] });
  await assert.rejects(readdir(root), { code: 'ENOENT' });
  const archive = path.join(root, '42', 'legacy', 'one.zip');
  await mkdir(path.dirname(archive), { recursive: true });
  await writeFile(archive, 'current');
  const sha256 = createHash('sha256').update('current').digest('hex').toUpperCase();
  const events = [
    { event: 'created', name: 'one.zip', issue: '42', topic: 'Mixed', sha256: 'v1', bytes: 1 },
    { event: 'status', status: 'uploaded-verified', attachments: ['a'] },
    { event: 'recompressed', sha256: 'v2', previousSha256: 'v1', bytes: 2 },
    { event: 'recompressed', sha256, previousSha256: 'v2', bytes: 7 },
  ].map((e, i) => JSON.stringify({ ...e, archive, at: String(i) }));
  await writeFile(index, '\uFEFF' + events.join('\r\n'));
  const listed = await run('--list', '--archive', '~/store/42/legacy/one.zip', '--topic', 'mixed');
  assert.equal(listed.count, 1);
  const [state] = listed.archives;
  assert.equal(state.sha256, sha256);
  assert.equal(state.issueCopySha256, 'v1');
  assert.equal(state.recompressed, true);
  assert.equal(state.status, 'uploaded-verified');
  assert.deepEqual(state.attachments, ['a']);
  assert.equal(state.exists, true);
  const marked = await run('--mark', '--archive', archive, '--status', 'uploaded', '--attachment', ' a, b', '--attachment', 'c');
  assert.deepEqual(marked.attachments, ['a', 'b', 'c']);
  assert.equal(marked.previousStatus, 'uploaded-verified');
  assert.equal((await archiveCommandJson(t, archiveIndexCommand, ['--list', '--archive', archive])).archives[0].status, 'uploaded');
});

test('resolves literal home paths for an archive root and a repository', async t => {
  const { dir, root, run } = await fixture(t);
  const repo = path.join(dir, 'repo');
  await mkdir(path.join(repo, '.bdd'), { recursive: true });
  await exec('git', ['-C', repo, 'init', '-q', '--template=']);
  await writeFile(path.join(repo, '.bdd', 'config.json'), JSON.stringify({ archiveRoot: '~/store' }));
  assert.equal((await run('--list', '--archive-root', '~/store')).archiveRoot, root);
  assert.equal((await run('--list', '--repo', '~/repo')).archiveRoot, root);
});

test('brief listings round-trip root-relative and external archive paths to individual full records', async t => {
  const { root, dir, index, run } = await fixture(t);
  const relative = path.join('42', '舊 證據.zip');
  const inside = path.join(root, relative);
  const outside = path.join(dir, 'store-older', path.basename(inside));
  await mkdir(path.dirname(inside), { recursive: true });
  await writeFile(inside, 'current');
  const created = { event: 'created', issue: '42', topic: 'Orders', at: '1', sha256: 'first', bytes: 3 };
  const events = [
    { ...created, archive: inside, legacy: true },
    { ...created, archive: outside },
    { event: 'status', archive: inside, status: 'uploaded-verified', attachments: ['att-1'], at: '2' },
    { event: 'recompressed', archive: inside, previousSha256: 'first', sha256: 'second', bytes: 2 },
  ];
  await writeFile(index, events.map(event => JSON.stringify(event)).join('\n'));
  const list = ['--list', '--archive', inside];
  const query = (...args) => archiveCommandJson(t, archiveIndexCommand, args);
  const full = await query(...list);
  assert.deepEqual(full.archives.map(row => row.archive), [inside, outside]);
  const brief = await run(...list, '--brief', '--issue', '42', '--topic', 'orders', '--entry', outside, '--entry', relative);
  assert.deepEqual(brief, { archiveRoot: root, count: 2, archives: [
    { archive: relative, issue: '42', topic: 'Orders', status: 'uploaded-verified', exists: true,
      attachments: ['att-1'], legacy: true, recompressed: true },
    { archive: outside, issue: '42', topic: 'Orders', status: 'local-only', exists: false, attachments: [] },
  ] });
  for (const [i, row] of brief.archives.entries()) {
    assert.deepEqual(await query('--list', '--archive-root', root, '--entry', row.archive),
      { archiveRoot: root, count: 1, archives: [full.archives[i]] });
  }
  const empty = { archiveRoot: root, count: 0, archives: [] };
  assert.deepEqual(await query(...list, '--count-by-status'),
    { archiveRoot: root, count: 2, byStatus: { 'uploaded-verified': 1, 'local-only': 1 } });
  assert.deepEqual(await query(...list, '--count-by-status', '--only-status', 'uploaded-verified'),
    { archiveRoot: root, count: 1, byStatus: { 'uploaded-verified': 1 } });
  assert.deepEqual(await query(...list, '--count-by-status', '--issue', '24'),
    { archiveRoot: root, count: 0, byStatus: {} });
  await assert.rejects(archiveIndexCommand(['--import', '--count-by-status']), /--list/);
  assert.deepEqual(await query(...list, '--entry', relative, '--brief', '--issue', '24'), empty);
  assert.deepEqual(await query(...list, '--entry', 'missing.zip'), empty);
  assert.deepEqual(await query(...list, '--only-status', 'UPLOADED-VERIFIED', '--brief'),
    { archiveRoot: root, count: 1, archives: [brief.archives[0]] });
  assert.deepEqual(await query(...list, '--only-status', 'uploaded'), empty);
  await assert.rejects(archiveIndexCommand([...list, '--only-status', 'missing']), /不支援/);
  await assert.rejects(archiveIndexCommand(['--mark', '--only-status', 'uploaded']), /--list/);
});

test('issue and topic replay preserves first creation order and handles re-registered archives', async t => {
  const { root, index } = await fixture(t);
  await mkdir(root);
  const names = ['first', 'second', 'removed', 'newer'].map(name => path.join(root, name + '.zip'));
  const [first, second, removed, newer] = names;
  const create = (archive, issue, topic, at) => ({ event: 'created', archive, issue, topic, at });
  const events = [
    create(first, '1', 'old', '1'), create(second, 42, 'UI', '2'), create(removed, '42', 'UI', '3'),
    { event: 'status', archive: first, status: 'uploaded', attachments: ['old'] },
    { event: 'status', archive: second, status: 'uploaded-verified', attachments: ['keep'] },
    { ...create(first, '', 'ui', '4'), sourceDir: path.join(root, '.bdd', '42-task', 'groups', 'ui') },
    create(removed, '42', 'api', '5'), create(newer, '43', 'ui', '6'),
    { event: 'status', archive: second, status: 'superseded', by: newer, at: '6' },
  ];
  await writeFile(index, events.map(row => JSON.stringify(row)).join('\n'));
  const full = await readArchiveStates(index);
  const selected = await readArchiveStates(index, { issue: '42', topic: 'Ui' });
  assert.deepEqual(selected, full.filter(s => s.issue === '42' && s.topic.toLowerCase() === 'ui'));
  assert.deepEqual(selected.map(s => [s.archive, s.status, s.attachments]), [
    [first, 'local-only', []], [second, 'uploaded-verified', ['keep']],
  ]);
  const brief = await archiveCommandJson(t, archiveIndexCommand,
    ['--list', '--archive-root', root, '--brief', '--issue', '42', '--topic', 'Ui']);
  assert.deepEqual(brief.archives.map(s => s.archive), [first, second].map(name => path.relative(root, name)));
  events.push(create(removed, '42', { toString: null, valueOf: null }, '7'));
  await writeFile(index, events.map(row => JSON.stringify(row)).join('\n'));
  const eligible = await readArchiveStates(index, { topics: new Set(['ui', 'api']) });
  assert.deepEqual(eligible.map(s => s.archive), [first, second, newer]);
});

test('archive listings distinguish files from directories and reject blank filters and locations', async t => {
  const { root, index } = await fixture(t);
  const directory = path.join(root, 'old.zip');
  await mkdir(directory, { recursive: true });
  const alias = path.join(root, 'archive-link.zip');
  await symlink(directory, alias, process.platform === 'win32' ? 'junction' : 'dir');
  await writeFile(index, [directory, alias].map(archive => JSON.stringify({ event: 'created', archive })).join('\n'));
  const list = ['--list', '--archive-root', root];
  const result = await archiveCommandJson(t, archiveIndexCommand, [...list, '--brief']);
  assert.deepEqual(result.archives.map(row => row.exists), [false, false]);
  for (const key of ['repo', 'archive', 'archive-root', 'entry', 'issue', 'topic']) {
    await assert.rejects(archiveIndexCommand([...list, '--' + key, '  ']), new RegExp('--' + key));
  }
});

test('invalid archive modes and blank entries fail before index or repository discovery', async () => {
  const reject = (args, message) => assert.rejects(archiveIndexCommand(args), message);
  await reject(['--mark'], /--mark 需要 --archive 與 --status/);
  await reject(['--mark', '--archive', 'no.zip', '--status', '   '], /--status 需要指定非空值/);
  await reject(['--mark', '--archive', 'no.zip', '--status', 'invalid'], /不支援的封存狀態/);
  await reject(['--mark', '--archive', 'no.zip', '--status', 'uploaded', '--attachment', ' , '], /--attachment/);
  await reject(['--list', '--only-status', '  '], /--only-status 需要指定非空值/);
  await reject(['--list', '--only-status', 'invalid'], /不支援的封存狀態/);
  await reject(['--import', '--repo', 'missing'], /--import 需要/);
  for (const entries of [['', 'valid.zip'], ['valid.zip', '  ']]) {
    await reject(['--list', '--entry', entries[0], '--entry', entries[1]], /--entry 需要指定非空值/);
  }
});

test('archive list options reject writes and surface index errors without partial output', async t => {
  const { index, root, importArgs, run } = await importFixture(t);
  await assert.rejects(archiveIndexCommand([...importArgs, '--brief']), /--list/);
  await assert.rejects(archiveIndexCommand([...importArgs, '--entry', 'older.zip']), /--list/);
  for (const [mode, ...flags] of [
    ['--list', '--status', 'superseded'], ['--list', '--note', 'unused'], ['--list', '--move'],
    ['--mark', '--issue', '42'], ['--mark', '--topic', '42-test'], ['--mark', '--commit', 'abc'],
    ['--import', '--attachment', '42'],
  ]) {
    await assert.rejects(archiveIndexCommand([mode, '--archive-root', root, ...flags]), error => error.message.includes(flags[0]));
  }
  await assert.rejects(readdir(root), { code: 'ENOENT' });
  await mkdir(root);
  const row = JSON.stringify({ event: 'created', archive: path.join(root, 'older.zip') });
  await writeFile(index, row + '\n{');
  const variants = [['--brief'], ['--entry', 'older.zip'], ['--entry', 'older.zip', '--entry', 'other.zip'], ['--issue', 'missing']];
  await assert.rejects(run('--list', '--archive-root', root, ...variants[0]), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '');
    assert.ok(JSON.parse(error.stderr).error);
    return true;
  });
  const output = t.mock.method(console, 'log', () => {});
  for (const flags of variants.slice(1)) {
    await assert.rejects(archiveIndexCommand(['--list', '--archive-root', root, ...flags]), SyntaxError);
    assert.equal(output.mock.callCount(), 0);
  }
});

test('the shared writer lock protects existing JSONL including an unterminated last line', async t => {
  const { root, index } = await fixture(t);
  await mkdir(root);
  const a = { event: 'created', archive: path.join(root, 'one.zip'), topic: '第一' };
  const b = { event: 'created', archive: path.join(root, 'two.zip'), topic: '第二' };
  await writeFile(index, JSON.stringify(a));
  await writeFile(index + '.lock', 'other writer');
  const add = () => withIndexLock(index, stat => appendIndexEvents(index, stat, [b]));
  // Start the clock, allow a real retry just before the deadline, then expire.
  const times = [0, 4999, 5000];
  const clock = t.mock.method(Date, 'now', () => {
    assert.ok(times.length, 'lock should have timed out');
    return times.shift();
  });
  try {
    await assert.rejects(add(), /其他程序/);
    assert.equal(times.length, 0);
  } finally {
    clock.mock.restore();
  }
  assert.equal(await readFile(index + '.lock', 'utf8'), 'other writer');
  assert.equal(await readFile(index, 'utf8'), JSON.stringify(a));
  await rm(index + '.lock');
  await add();
  assert.deepEqual((await readFile(index, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line)), [a, b]);
});

test('acquiring a lock in an existing directory skips mkdir and releasing it respects a new owner', async t => {
  const { root, index } = await fixture(t);
  await mkdir(root);
  const lock = index + '.lock';
  const mkdirCalls = t.mock.method(fs.promises, 'mkdir');
  syncBuiltinESMExports();
  try {
    await withIndexLock(index, async () => {
      await fs.promises.rename(lock, lock + '.former');
      await writeFile(lock, 'new owner');
    });
    assert.equal(await readFile(lock, 'utf8'), 'new owner');
    await rm(lock);
    await withIndexLock(index, () => fs.promises.unlink(lock));
    await assert.rejects(readFile(lock), { code: 'ENOENT' });
    assert.equal(mkdirCalls.mock.callCount(), 0);
  } finally { mkdirCalls.mock.restore(); syncBuiltinESMExports(); }
});

test('append refuses a replaced or removed index after its stat was captured', async t => {
  const { root, index } = await fixture(t);
  await mkdir(root);
  const previous = 'before\n', replacement = 'after!\n';
  await writeFile(index, previous);
  const captured = await fs.promises.stat(index);
  const append = () => appendIndexEvents(index, captured, [{ event: 'status', status: 'uploaded' }]);
  await fs.promises.rename(index, index + '.former');
  await writeFile(index, replacement);
  assert.equal(Buffer.byteLength(replacement), captured.size);
  await assert.rejects(append(), /索引已變動/);
  assert.equal(await readFile(index, 'utf8'), replacement);
  await rm(index);
  await assert.rejects(append(), { code: 'ENOENT' });
  await assert.rejects(readFile(index), { code: 'ENOENT' });
  assert.equal(await readFile(index + '.former', 'utf8'), previous);
});

test('an upload needs an attachment identifier and marking never certifies a changed ZIP', async t => {
  const { importSource, index } = await importFixture(t);
  const { archive } = await importSource();
  const mark = ['--mark', '--archive', archive, '--status', 'uploaded-verified'];
  const before = await readFile(index);
  await assert.rejects(archiveIndexCommand(mark), /附件/);
  assert.deepEqual(await readFile(index), before);
  await writeFile(archive, 'modified');
  await assert.rejects(archiveIndexCommand([...mark, '--attachment', '42']), /SHA-256/);
  assert.equal(await readFile(archive, 'utf8'), 'modified');
  assert.deepEqual(await readFile(index), before);
});

test('bulk index appends preserve row order and recover from failed serialization or a short write', async t => {
  const { root, index } = await fixture(t);
  await mkdir(root);
  const rows = Array.from({ length: 130 }, (_, i) => ({ event: 'status', i, note: '甲'.repeat(1024) }));
  const circular = {};
  circular.self = circular;
  const append = events => withIndexLock(index, stat => appendIndexEvents(index, stat, events));
  await assert.rejects(append([...rows, circular]), /circular/i);
  await assert.rejects(readFile(index), { code: 'ENOENT' });
  const first = '{"event":"original"}';
  await writeFile(index, first);
  await assert.rejects(append([...rows, circular]), /circular/i);
  assert.equal(await readFile(index, 'utf8'), first);
  const open = fs.promises.open;
  const hook = t.mock.method(fs.promises, 'open', async (...args) => {
    const handle = await open(...args);
    if (args[0] === index && args[1] === appendExisting) {
      const write = handle.write.bind(handle);
      handle.write = data => write(data.subarray(0, 64));
    }
    return handle;
  });
  syncBuiltinESMExports();
  try { await assert.rejects(append(rows), /寫入不完整/); }
  finally { hook.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(await readFile(index, 'utf8'), first);
  await append(rows);
  assert.equal(await readFile(index, 'utf8'), first + '\n' + rows.map(row => JSON.stringify(row) + '\n').join(''));
});

test('append rollback preserves another write after a short append and a replacement before sync', async t => {
  const { root, index } = await fixture(t);
  await mkdir(root);
  const initial = 'original\n', foreign = 'another writer\n';
  await writeFile(index, initial);
  const captured = await fs.promises.stat(index);
  const originalOpen = fs.promises.open;
  let prefix;
  const hook = t.mock.method(fs.promises, 'open', async (file, flags, ...args) => {
    const handle = await originalOpen(file, flags, ...args);
    if (file === index && flags === appendExisting) {
      const write = handle.write.bind(handle);
      handle.write = async data => {
        prefix = data.subarray(0, 3);
        const result = await write(prefix);
        fs.appendFileSync(index, foreign);
        return result;
      };
    } else if (file === index && flags === 'ax+') {
      handle.sync = async () => {
        await fs.promises.rename(index, index + '.former');
        await writeFile(index, foreign);
        throw new Error('simulated sync failure');
      };
    }
    return handle;
  });
  syncBuiltinESMExports();
  try {
    const rows = [{ event: 'status', archive: 'item.zip', status: 'uploaded' }];
    await assert.rejects(appendIndexEvents(index, captured, rows), /寫入不完整/);
    assert.equal(await readFile(index, 'utf8'), initial + prefix.toString() + foreign);
    await rm(index);
    await assert.rejects(appendIndexEvents(index, null, rows), /simulated sync failure/);
    assert.equal(await readFile(index, 'utf8'), foreign);
    assert.equal(await readFile(index + '.former', 'utf8'), JSON.stringify(rows[0]) + '\n');
  } finally { hook.mock.restore(); syncBuiltinESMExports(); }
});

test('a second archive can be marked while the first archive is being hashed', async t => {
  const { dir, root, index, importSource, run } = await importFixture(t);
  const first = (await importSource()).archive;
  const source = path.join(dir, 'second.zip');
  await writeFile(source, 'second');
  const second = (await importSource('42-other', source)).archive;
  const mark = archive => ['--mark', '--archive-root', root, '--archive', archive, '--status', 'uploaded', '--attachment', '42'];
  const original = fs.createReadStream;
  let markingSecond, summary;
  const output = t.mock.method(console, 'log', row => { summary = JSON.parse(row); });
  const stream = t.mock.method(fs, 'createReadStream', (...args) => {
    if (args[0] !== first) return original(...args);
    assert.equal(fs.existsSync(index + '.lock'), false, 'another mark must be able to acquire the index lock');
    const input = original(...args);
    const iterator = input[Symbol.asyncIterator].bind(input);
    markingSecond = run(...mark(second));
    // The first mark must also see a new status recorded against its own archive during the hash.
    input[Symbol.asyncIterator] = async function* () {
      await markingSecond;
      await run('--mark', '--archive-root', root, '--archive', first, '--status', 'superseded');
      yield* iterator();
    };
    return input;
  });
  syncBuiltinESMExports();
  try {
    await archiveIndexCommand(mark(first));
    assert.equal((await markingSecond).status, 'uploaded');
    assert.equal(summary.previousStatus, 'superseded');
  } finally {
    output.mock.restore();
    stream.mock.restore();
    syncBuiltinESMExports();
  }
  const states = await readArchiveStates(index);
  assert.deepEqual(states.map(s => s.status), ['uploaded', 'uploaded']);
});

test('mark checks the current index contents when both lock acquisitions see identical metadata', async t => {
  const { root, index, source } = await importFixture(t);
  await mkdir(root);
  const sha256 = createHash('sha256').update(await readFile(source)).digest('hex');
  const created = { event: 'created', archive: source, sha256 };
  const initial = JSON.stringify(created) + '\n';
  const revised = JSON.stringify({ ...created, sha256: '0'.repeat(64) }) + '\n';
  assert.equal(Buffer.byteLength(initial), Buffer.byteLength(revised));
  await writeFile(index, initial);
  const lstat = fs.promises.lstat;
  const first = await lstat(index, { bigint: true });
  const metadata = t.mock.method(fs.promises, 'lstat', async (file, options) => {
    const stat = await lstat(file, options);
    if (file === index && options?.bigint) {
      stat.mtimeNs = first.mtimeNs;
      stat.ctimeNs = first.ctimeNs;
    }
    return stat;
  });
  const open = fs.promises.open;
  let locks = 0;
  const lock = t.mock.method(fs.promises, 'open', async (file, ...args) => {
    if (file === index + '.lock' && ++locks === 2) {
      assert.equal(fs.existsSync(file), false);
      await writeFile(index, revised);
    }
    return open(file, ...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(archiveIndexCommand(['--mark', '--archive-root', root, '--archive', source,
      '--status', 'local-only']), /SHA-256/);
    assert.equal(locks, 2);
    assert.equal(await readFile(index, 'utf8'), revised);
  } finally {
    metadata.mock.restore();
    lock.mock.restore();
    syncBuiltinESMExports();
  }
});

async function registeredArchive(t) {
  const f = await fixture(t);
  const archive = path.join(f.root, 'registered.zip');
  const bytes = Buffer.from('original');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  await mkdir(f.root);
  await writeFile(archive, bytes);
  await writeFile(f.index, JSON.stringify({ event: 'created', archive, sha256 }) + '\n');
  return { ...f, archive };
}

test('mark reads only registered files and replays an unchanged index once', async t => {
  const { root, source, index, archive } = await registeredArchive(t);
  await writeFile(source, 'unregistered bytes');
  const mark = file => archiveIndexCommand(['--mark', '--archive-root', root, '--archive', file, '--status', 'local-only']);
  const stats = t.mock.method(fs.promises, 'lstat');
  const original = fs.createReadStream;
  const reads = [];
  const parse = JSON.parse;
  let createdEvents = 0;
  t.mock.method(JSON, 'parse', (...args) => {
    const value = parse(...args);
    if (value?.event === 'created') createdEvents++;
    return value;
  });
  const hook = t.mock.method(fs, 'createReadStream', (file, options) => {
    reads.push(file);
    return original(file, options);
  });
  const output = t.mock.method(console, 'log', () => {});
  syncBuiltinESMExports();
  try {
    await assert.rejects(mark(source), /索引裡沒有/);
    assert.deepEqual(reads, [index]);
    reads.length = 0;
    createdEvents = 0;
    stats.mock.resetCalls();
    await mark(archive);
    assert.equal(stats.mock.calls.filter(({ arguments: [file] }) => file === index).length, 3);
    assert.deepEqual(reads, [index, archive, index]);
    assert.equal(createdEvents, 1);
    reads.length = 0;
    const invalid = JSON.stringify({ event: 'created', archive, sha256: 'unknown' });
    await writeFile(index, invalid);
    await assert.rejects(mark(archive), /索引的 SHA-256 無效/);
    assert.deepEqual(reads, [index]);
    assert.equal(await readFile(index, 'utf8'), invalid);
  } finally {
    output.mock.restore();
    hook.mock.restore();
    stats.mock.restore();
    syncBuiltinESMExports();
  }
});

test('mark rejects a file replaced with equal bytes after hashing and before appending', async t => {
  const { root, index, archive } = await registeredArchive(t);
  const before = await readFile(index);
  const open = fs.promises.open;
  let lockAttempts = 0;
  const hook = t.mock.method(fs.promises, 'open', async (file, ...args) => {
    if (file === index + '.lock' && ++lockAttempts === 2) {
      await fs.promises.rename(archive, archive + '.original');
      await fs.promises.copyFile(archive + '.original', archive);
    }
    return open(file, ...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(archiveIndexCommand(['--mark', '--archive-root', root, '--archive', archive,
      '--status', 'uploaded-verified', '--attachment', '42']), /核對期間變動/);
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(await readFile(index), before);
});

test('replays only proven cross-issue automatic replacements without changing the index', async t => {
  const { dir, root, index } = await fixture(t);
  await mkdir(root);
  const repo = path.join(dir, 'repo');
  const source = name => path.join(root, name + '.zip');
  const created = (name, issue, at, extra = {}) => ({
    event: 'created', archive: source(name), issue, topic: 'api', repo, at, ...extra,
  });
  const status = (name, value, at, extra = {}) => ({ event: 'status', archive: source(name), status: value, at, ...extra });
  const events = [
    created('first', '', '1', { sourceDir: path.join(repo, '.bdd', '101-a', 'groups', 'api') }),
    status('first', 'uploaded-verified', '2', { attachments: ['att-1'] }),
    created('same', '202', '3'), created('unknown', '', '4'), created('manual', '101', '5'),
    created('later', '101', '6'), created('unlinked', '101', '6a'),
    created('replacement', '202', '7'),
    ...['first', 'same', 'unknown', 'later'].map(name => status(name, 'superseded', '7', { by: source('replacement') })),
    status('manual', 'superseded', '8'),
    status('unlinked', 'superseded', '8a', { by: source('replacement') }),
    status('later', 'uploaded', '9', { attachments: ['late'] }),
  ];
  const original = events.map(e => JSON.stringify(e)).join('\n') + '\n';
  await writeFile(index, original);
  const expected = { first: 'uploaded-verified', same: 'superseded', unknown: 'superseded', manual: 'superseded', unlinked: 'superseded',
    later: 'uploaded', replacement: 'local-only' };
  const all = await readArchiveStates(index);
  for (const [name, value] of Object.entries(expected)) {
    const state = all.find(s => s.archive === source(name));
    assert.equal(state.status, value, name);
    assert.deepEqual(await readArchiveStates(index, { archive: source(name) }), [state]);
  }
  assert.equal(all[0].statusAt, '2');
  assert.deepEqual(all[0].attachments, ['att-1']);
  assert.deepEqual(await previousArchives(index, await fs.promises.stat(index), created('next', '101', '10')),
    [source('first'), source('later')]);
  assert.equal(await readFile(index, 'utf8'), original);
});

test('concurrent imports publish one event and retain the source until a requested move succeeds', async t => {
  const { root, index, source, importArgs, run } = await importFixture(t);
  const attempts = await Promise.allSettled([run(...importArgs), run(...importArgs)]);
  assert.equal(attempts.filter(a => a.status === 'fulfilled').length, 1);
  assert.match(attempts.find(a => a.status === 'rejected').reason.stderr, /已有/);
  assert.equal((await readFile(index, 'utf8')).trim().split('\n').length, 1);
  assert.equal(await readFile(source, 'utf8'), 'original');
  const registeredIndex = await readFile(index);
  const stage = t.mock.method(fs.promises, 'mkdtemp', () => assert.fail('duplicate import allocated staging'));
  const reads = t.mock.method(fs, 'createReadStream');
  syncBuiltinESMExports();
  try {
    await assert.rejects(archiveIndexCommand(['--import', '--archive-root', root, '--issue', '42',
      '--topic', '42-test', '--archive', source, '--move']), /索引已有這個封存檔/);
    assert.equal(reads.mock.calls.filter(({ arguments: [file] }) => file === source).length, 0);
  } finally {
    reads.mock.restore();
    stage.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(await readFile(index), registeredIndex);
  assert.equal(await readFile(source, 'utf8'), 'original');
  const next = path.join(path.dirname(source), '另一份.zip');
  await writeFile(next, 'another');
  // An identical destination that predates the index can still be adopted.
  await writeFile(path.join(root, '42', 'legacy', path.basename(next)), 'another');
  const moved = await run('--import', '--archive-root', root, '--issue', '42', '--topic', '42-test', '--archive', next, '--move');
  assert.equal(moved.movedSource, true);
  assert.equal(await readFile(moved.archive, 'utf8'), 'another');
  await assert.rejects(readFile(next), { code: 'ENOENT' });
});

test('legacy imports skip all content reads for size conflicts or an archive-store alias, and adopt matching files without staging', async t => {
  const { dir, root, index, source } = await importFixture(t);
  const args = ['--import', '--archive-root', root, '--issue', '42', '--topic', 't'];
  const target = path.join(root, '42', 'legacy', path.basename(source));
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, 'longer original');
  const alias = path.join(dir, 'alias');
  await symlink(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const reads = t.mock.method(fs, 'createReadStream');
  const copies = t.mock.method(fs.promises, 'copyFile');
  syncBuiltinESMExports();
  try {
    await assert.rejects(archiveIndexCommand([...args, '--archive', source]), /同名但內容不同/);
    await assert.rejects(archiveIndexCommand([...args, '--issue', 'new', '--archive', path.join(alias, '42', 'legacy', path.basename(source))]), /已在封存庫內/);
    assert.equal(fs.existsSync(path.join(root, 'new')), false);
    assert.equal(reads.mock.callCount(), 0);
    assert.equal(copies.mock.callCount(), 0);
    await writeFile(target, 'replaced');
    await assert.rejects(archiveIndexCommand([...args, '--archive', source]), /同名但內容不同/);
    assert.equal(fs.existsSync(index), false);
    await writeFile(target, 'original');
    const result = await archiveCommandJson(t, archiveIndexCommand, [...args, '--archive', source]);
    assert.equal(result.archive, target);
    assert.equal(copies.mock.callCount(), 0);
    assert.deepEqual(await readdir(path.dirname(target)), [path.basename(source)]);
    assert.equal((await readArchiveStates(index)).length, 1);
  } finally {
    reads.mock.restore();
    copies.mock.restore();
    syncBuiltinESMExports();
  }
});

test('legacy original hashes require a linked recompression event and are excluded from public listings', async t => {
  const { root, index } = await fixture(t);
  await mkdir(root);
  const archive = path.join(root, 'legacy.zip');
  const created = 'a'.repeat(64), next = 'b'.repeat(64), last = 'c'.repeat(64);
  const foo = 'd'.repeat(64), bar = 'e'.repeat(64);
  const events = [
    { event: 'created', sha256: created, legacy: true, verifiedOriginalSha256: [created] },
    { event: 'recompressed', previousSha256: created.toUpperCase(), sha256: next, verifiedOriginalSha256: [foo] },
    { event: 'recompressed', previousSha256: next, sha256: last, verifiedOriginalSha256: [bar, foo] },
  ];
  const save = () => writeFile(index, events.map(e => JSON.stringify({ ...e, archive })).join('\n'));
  const originals = async () => (await readArchiveStates(index, { includeVerifiedOriginals: true }))[0].verifiedOriginalSha256;
  await save();
  assert.deepEqual(await originals(), [foo.toUpperCase(), bar.toUpperCase()]);
  const listed = await archiveCommandJson(t, archiveIndexCommand, ['--list', '--archive-root', root]);
  assert.equal(Object.hasOwn(listed.archives[0], 'verifiedOriginalSha256'), false);
  events.push({ event: 'recompressed', previousSha256: created, sha256: next, verifiedOriginalSha256: [bar] });
  await save();
  assert.deepEqual(await originals(), []);
  events.push({ event: 'recompressed', previousSha256: next, sha256: last, verifiedOriginalSha256: [foo, 'malformed'] });
  await save();
  assert.deepEqual(await originals(), []);
  events[0].legacy = false;
  events.splice(3);
  await save();
  assert.deepEqual(await originals(), []);
});

test('a changed destination after the index append prevents deletion of the only verified source', async t => {
  const { root, source } = await importFixture(t);
  const target = path.join(root, '42', 'legacy', path.basename(source));
  const rename = fs.promises.rename;
  let altered = false, summary;
  const duringMove = t.mock.method(fs.promises, 'rename', async (from, to) => {
    await rename(from, to);
    if (from === source) {
      await writeFile(target, 'changed after publication');
      altered = true;
    }
  });
  syncBuiltinESMExports();
  const output = t.mock.method(console, 'log', row => { summary = JSON.parse(row); });
  try {
    await archiveIndexCommand(['--import', '--archive-root', root, '--issue', '42', '--topic', '42-test', '--archive', source, '--move']);
  } finally {
    output.mock.restore();
    duringMove.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(altered, true);
  assert.equal(summary.movedSource, false);
  assert.match(summary.warnings.join(' '), /封存副本在匯入期間變動/);
  assert.equal(await readFile(source, 'utf8'), 'original');
  assert.equal(await readFile(target, 'utf8'), 'changed after publication');
});

test('failed imports never move the source, overwrite existing archives, or publish through a linked issue directory', async t => {
  const { dir, root, source } = await importFixture(t);
  const move = () => archiveIndexCommand(['--import', '--archive', source, '--archive-root', root,
    '--issue', '42', '--topic', '42-test', '--move']);
  await assert.rejects(archiveIndexCommand(['--import', '--archive', source, '--archive-root', root,
    '--issue', '..', '--topic', 't', '--move']), /不安全/);
  for (const issue of ['index.jsonl', 'index.jsonl.lock']) {
    await assert.rejects(archiveIndexCommand(['--import', '--archive', source, '--archive-root', root,
      '--issue', issue, '--topic', 't', '--move']), /索引/);
  }
  await mkdir(root);
  const outside = path.join(dir, 'separate');
  await mkdir(outside);
  const issue = path.join(root, '42');
  await symlink(outside, issue, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(move(), /獨立目錄/);
  assert.deepEqual(await readdir(outside), []);
  await rm(issue);
  const legacy = path.join(issue, 'legacy');
  await mkdir(legacy, { recursive: true });
  const target = path.join(legacy, path.basename(source));
  await writeFile(target, 'preserve');
  await assert.rejects(move(), /同名但內容不同/);
  assert.equal(await readFile(target, 'utf8'), 'preserve');
  assert.equal(await readFile(source, 'utf8'), 'original');
  assert.deepEqual(await readdir(legacy), [path.basename(source)]);
  assert.deepEqual(await readArchiveStates(path.join(root, 'index.jsonl')), []);
});
