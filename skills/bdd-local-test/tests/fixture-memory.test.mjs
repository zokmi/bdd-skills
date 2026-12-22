import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fileEntry, sourceFiles } from '../scripts/lib/archive-pack.mjs';
import { readSmallReport } from '../scripts/lib/archive-report.mjs';
import { writeZip, openZip } from '../scripts/lib/zip-io.mjs';

const cli = fileURLToPath(new URL('../scripts/bdd.mjs', import.meta.url));
const windows = { skip: process.platform !== 'win32' };
const sentinel = 'SYNTHETIC-FIXTURE-274765';
const folder = 'bdd-skills-fixtures-v1';

/** 每案使用獨立的合成使用者目錄，不接觸實際帳號或產品服務。 */
function setup(t) {
  const previous = process.env.LOCALAPPDATA;
  // Windows 暫存路徑可能是 8.3 短檔名。先解析測試根目錄，保留私有索引的實體路徑核對。
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'bdd-fixtures-'));
  process.env.LOCALAPPDATA = root;
  t.after(() => {
    if (previous === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previous;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return { root, dir: path.join(root, folder) };
}

test('不允許把私有索引、暫存或鎖檔打包', async t => {
  const { root } = setup(t);
  for (const name of ['entry.bddfixture', 'entry.BDDFIXTURE.123.tmp', 'entry.bddfixture.lock']) {
    const file = path.join(root, name);
    fs.writeFileSync(file, sentinel);
    await assert.rejects(sourceFiles(root), /私有/);
    fs.unlinkSync(file);
  }
});

test('未支援保護時不建立檔案，不接受命令列傳入實值', t => {
  const { root } = setup(t);
  const status = spawnSync(process.execPath, [cli, 'fixture-memory', 'status'], {
    encoding: 'utf8', env: { ...process.env, LOCALAPPDATA: '' } });
  assert.equal(status.status, 1);
  assert.equal(JSON.parse(status.stdout).status, 'unavailable');
  const leak = spawnSync(process.execPath, [cli, 'fixture-memory', 'save', sentinel], { encoding: 'utf8' });
  assert.notEqual(leak.status, 0);
  assert.ok(!(leak.stdout + leak.stderr).includes(sentinel));
  assert.deepEqual(fs.readdirSync(root), []);
});

import { fixtureMemory, manageFixtureMemory, scopeDigest, eligibleFixture, currentFixture } from '../scripts/lib/fixture-memory.mjs';

/** 合成範圍與已登入專案的唯讀介面。 */
function example() {
  const session = { account: 'actor', subject: 'member-17', tenant: 'tenant-A', role: 'organizer',
    dataScope: ['venue-a', 'venue-b'], authorized: true };
  const item = { type: 'venue', alias: 'BDD-甲', id: sentinel, resourceId: 'venue-a', owner: 'seed',
    tenant: session.tenant, target: 'db-test', requiredState: '540-600', decision: 'keep',
    reusable: true, origin: 'created', state: 'ready' };
  const record = { resourceId: item.resourceId, target: item.target, id: item.id, owner: item.owner, type: item.type, tenant: session.tenant, subject: session.subject,
    role: session.role, visible: true, authorized: true, state: item.requiredState };
  const options = { enabled: true, repo: process.cwd(), environment: 'test', databaseTarget: item.target,
    url: 'http://localhost:4200/login', api: 'http://localhost:5000/api/', tenant: session.tenant,
    role: session.role, account: session.account, dataScope: [...session.dataScope],
    session: async () => ({ ...session }), read: async () => ({ ...record }) };
  const { alias, type, resourceId, owner, requiredState } = item;
  return { options, session, item, record, query: { alias, type, resourceId, owner, requiredState } };
}

test('前端 origin、API 基底、資料庫、專案、帳號、本人與 dataScope 分區，缺值即拒用', () => {
  const { options, session } = example();
  const digest = scopeDigest('project', options, session);
  assert.equal(scopeDigest('project', { ...options, url: 'http://localhost:4200/other' }, session), digest);
  assert.equal(scopeDigest('project', options, { ...session, dataScope: [...session.dataScope].reverse() }), digest);
  assert.notEqual(scopeDigest('another', options, session), digest);
  assert.notEqual(scopeDigest('project', options, { ...session, subject: 'other' }), digest);
  for (const [field, value] of Object.entries({ environment: 'staging', databaseTarget: 'other-db',
    url: 'http://localhost:4201/', api: 'http://localhost:5000/v2/', account: 'other-account',
    tenant: 'tenant-B', role: 'readonly', dataScope: ['venue-a'] })) {
    assert.notEqual(scopeDigest('project', { ...options, [field]: value }, { ...session, [field]: value }), digest);
    assert.throws(() => scopeDigest('project', { ...options, [field]: null }, session));
  }
  for (const patch of [{ subject: '' }, { tenant: 'other' }, { authorized: false }, { role: 'guest' },
    { dataScope: [] }, { dataScope: ['venue-a'] }, { account: 'wrong' }]) {
    assert.throws(() => scopeDigest('project', options, { ...session, ...patch }));
  }
  for (const api of ['http://server/api/', 'https://user@example.test', 'https://example.test/?q=x']) {
    assert.throws(() => scopeDigest('project', { ...options, api }, session));
  }
});

test('只有確認保留且可重用的穩定測資合格，拒絕回滾、借用、待決與錯誤歸屬', () => {
  const { item, options } = example();
  assert.ok(eligibleFixture(item, options));
  assert.ok(eligibleFixture({ ...item, origin: 'existing' }, options));
  for (const patch of [{ decision: 'remove' }, { decision: 'asked' }, { decision: undefined },
    { reusable: false }, { state: 'removed' }, { state: 'rolled-back' }, { state: 'in-use' },
    { origin: 'unknown' }, { origin: 'borrowed' }, { owner: '' }, { id: {} }, { id: '' },
    { tenant: 'other' }, { target: 'other' }, { resourceId: 'unauthorized' }]) {
    assert.equal(eligibleFixture({ ...item, ...patch }, options), false);
  }
});

test('每輪按 ID 查回，權限、可見性、登入者、狀態與歸屬不符皆不採用', () => {
  const { session, item, record } = example();
  assert.ok(currentFixture(record, item, session));
  for (const patch of [{ resourceId: 'venue-b' }, { resourceId: 'venue-c' }, { resourceId: undefined },
    { target: 'other-db' }, { target: undefined }, { id: 'other' }, { state: '540-660' }, { state: undefined }, { tenant: 'other' },
    { subject: 'other' }, { owner: 'other' }, { role: 'guest' }, { visible: false }, { authorized: false },
    { type: 'order' }, { visible: undefined }]) assert.equal(currentFixture({ ...record, ...patch }, item, session), false);
  assert.equal(currentFixture(null, item, session), false);
});

test('預設關閉，缺少保護與身分核對時完全不寫檔、不呼叫業務查詢', async t => {
  const { root } = setup(t);
  const { options, item, query } = example();
  let calls = 0;
  options.read = () => { calls++; };
  const disabled = fixtureMemory({ ...options, enabled: undefined });
  assert.equal((await disabled.remember(item)).status, 'disabled');
  assert.equal((await disabled.reuse(query, () => { calls++; })).status, 'disabled');
  const denied = fixtureMemory({ ...options, session: async () => null });
  assert.equal((await denied.remember(item)).status, 'unavailable');
  delete process.env.LOCALAPPDATA;
  assert.equal((await fixtureMemory(options).remember(item)).status, 'unavailable');
  assert.deepEqual(fs.readdirSync(root), []);
  assert.equal(calls, 0);
});

test('Windows 密文跨輪沿用，僅在授權回呼交付 ID，報告與 ZIP 不含測資或密文', windows, async t => {
  const { root, dir } = setup(t);
  const { options, item, query, session } = example();
  const saved = await fixtureMemory(options).remember({ ...item, password: 'IGNORE-SECRET', body: { token: 'IGNORE-SECRET' } });
  assert.equal(saved.status, 'saved');
  const names = fs.readdirSync(dir);
  assert.equal(names.length, 1);
  const file = path.join(dir, names[0]);
  const encrypted = fs.readFileSync(file);
  assert.doesNotMatch(encrypted.toString(), /SYNTHETIC|member-17|BDD-甲|540-600|IGNORE-SECRET/);
  const output = path.join(root, 'report');
  fs.mkdirSync(output);
  const received = [];
  const result = await fixtureMemory(options).reuse(query, id => { received.push(id); return sentinel; });
  assert.deepEqual(received, [sentinel]);
  assert.equal(result.status, 'reused');
  assert.equal(result.grantsProof, false);
  assert.equal(result.productApproved, false);
  assert.deepEqual(fs.readFileSync(file), encrypted);
  session.subject = 'new-user-same-alias';
  assert.equal((await fixtureMemory(options).reuse(query, () => received.push('bad'))).status, 'miss');
  assert.equal(received.length, 1);
  const status = spawnSync(process.execPath, [cli, 'fixture-memory', 'status'], { encoding: 'utf8' });
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).scopes, 1);
  const log = JSON.stringify({ saved, result, stdout: status.stdout, stderr: status.stderr });
  assert.doesNotMatch(log, /SYNTHETIC|member-17|BDD-甲|540-600|IGNORE-SECRET|bddfixture/);
  fs.writeFileSync(path.join(output, 'REPORT.md'), log);
  const zip = path.join(root, 'report.zip');
  await writeZip(zip, await sourceFiles(output));
  const archive = await openZip(zip);
  try {
    assert.deepEqual(archive.entries.map(entry => entry.name), ['REPORT.md']);
    const chunks = [];
    for await (const chunk of await archive.entries[0].chunks()) chunks.push(chunk);
    const contents = Buffer.concat(chunks);
    assert.equal(contents.toString(), log);
    assert.ok(!contents.includes(sentinel) && !contents.includes(encrypted));
  } finally { await archive.close(); }
  await assert.rejects(writeZip(path.join(root, 'private.zip'), [{ name: 'evidence/index.bddfixture', data: encrypted }]), /私有/);
  assert.ok(!fs.existsSync(path.join(root, 'private.zip')));
});

test('實際排程改變、拒絕查詢或返回不完整皆使索引失效，絕不回傳例外內容', windows, async t => {
  const { dir } = setup(t);
  const { options, item, record, query } = example();
  let called = 0;
  for (const read of [async () => ({ ...record, state: 'changed' }),
    async () => ({ ...record, target: 'other-db' }), async () => ({ ...record, resourceId: 'venue-b' }),
    async () => { throw new Error(sentinel); }, async () => ({ id: sentinel })]) {
    assert.equal((await fixtureMemory(options).remember(item)).status, 'saved');
    const result = await fixtureMemory({ ...options, read }).reuse(query, () => { called++; });
    assert.equal(result.status, 'invalidated');
    assert.ok(!JSON.stringify(result).includes(sentinel));
    assert.deepEqual(fs.readdirSync(dir), []);
  }
  assert.equal(called, 0);
});

test('同時更新只有一方取得鎖，撤回保留與忘記不修改專案資料', windows, async t => {
  const { dir } = setup(t);
  const { options, item, record } = example();
  const memory = fixtureMemory(options);
  let competing;
  const leader = fixtureMemory({ ...options, read: async () => {
    competing = await memory.remember(item);
    return record;
  } });
  assert.equal((await leader.remember(item)).status, 'saved');
  assert.equal(competing.status, 'busy');
  assert.equal((await memory.remember({ ...item, decision: 'remove' })).status, 'invalidated');
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal((await memory.remember(item)).status, 'saved');
  assert.equal((await memory.forget()).status, 'forgotten');
  assert.equal(record.id, sentinel);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('密文毀損及跨範圍搬移不得命中，忘記專案只處理當前 Git common directory', windows, async t => {
  const { root, dir } = setup(t);
  const { options, item, query } = example();
  const memory = fixtureMemory(options);
  const other = path.join(root, 'other');
  execFileSync('git', ['init', '--quiet', other]);
  assert.equal((await memory.remember(item)).status, 'saved');
  const first = fs.readdirSync(dir)[0];
  const otherMemory = fixtureMemory({ ...options, repo: other });
  assert.equal((await otherMemory.remember(item)).status, 'saved');
  const second = fs.readdirSync(dir).find(n => n !== first);
  const bytes = fs.readFileSync(path.join(dir, first));
  fs.copyFileSync(path.join(dir, first), path.join(dir, second));
  bytes[bytes.length - 1] ^= 1;
  fs.writeFileSync(path.join(dir, first), bytes);
  let calls = 0;
  for (const active of [memory, otherMemory]) {
    assert.equal((await active.reuse(query, () => { calls++; })).status, 'unavailable');
  }
  assert.equal(calls, 0);
  assert.equal((await manageFixtureMemory('forget-project', options.repo)).removed, 1);
  assert.deepEqual(fs.readdirSync(dir), [second]);
});

test('專案縮短期限、到期清理與讀取不展延', windows, async t => {
  const { dir } = setup(t);
  const { options, item, query } = example();
  const now = Date.now();
  let time = now;
  t.mock.method(Date, 'now', () => time);
  const memory = fixtureMemory({ ...options, ttlMs: 1000 });
  assert.equal((await memory.remember(item)).status, 'saved');
  time += 999;
  assert.equal((await memory.reuse(query, () => {})).status, 'reused');
  time++;
  assert.equal((await memory.reuse(query, () => {})).status, 'miss');
  assert.equal((await fixtureMemory(options).remember(item)).status, 'saved');
  time += 86400000;
  const result = await manageFixtureMemory('prune', options.repo);
  assert.equal(result.removed, 1);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('不得在工作樹內或透過 junction 建立私有索引', windows, async t => {
  const { root, dir } = setup(t);
  const { options, item } = example();
  const other = path.join(root, 'linked');
  fs.mkdirSync(other);
  fs.symlinkSync(other, dir, 'junction');
  assert.equal((await fixtureMemory(options).remember(item)).status, 'unavailable');
  assert.deepEqual(fs.readdirSync(other), []);
  process.env.LOCALAPPDATA = process.cwd();
  assert.equal((await fixtureMemory(options).remember(item)).status, 'unavailable');
  assert.ok(!fs.existsSync(path.join(process.cwd(), folder)));
});

test('取得鎖前後更換實際主體，不能忘記或查用另一位使用者的索引', windows, async t => {
  const { dir } = setup(t);
  const { options, item, session, query } = example();
  const identity = { ...session, subject: 'actor-before-lock' };
  assert.equal((await fixtureMemory(options).remember(item)).status, 'saved');
  let calls = 0;
  for (const action of ['forget', 'reuse']) {
    let first = true;
    const switched = fixtureMemory({ ...options, session: async () => {
      if (first) { first = false; return identity; }
      return session;
    } });
    const result = await switched[action](query, () => { calls++; });
    assert.equal(result.status, 'unavailable');
    assert.equal(fs.readdirSync(dir).length, 1);
  }
  assert.equal(calls, 0);
});

test('回撥時鐘不得提早清理，仍未到期的索引不准重用', windows, async t => {
  const { dir } = setup(t);
  const { options, item, query } = example();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const memory = fixtureMemory(options);
  assert.equal((await memory.remember(item)).status, 'saved');
  now--;
  assert.equal((await manageFixtureMemory('prune', options.repo)).removed, 0);
  assert.notEqual((await memory.reuse(query, () => {})).status, 'reused');
  assert.equal(fs.readdirSync(dir).length, 1);
});

test('父程序 Git 環境不得把其他專案的忘記動作導向本專案', windows, async t => {
  const { root, dir } = setup(t);
  const { options, item } = example();
  const other = path.join(root, 'other');
  execFileSync('git', ['init', '--quiet', other]);
  assert.equal((await fixtureMemory(options).remember(item)).status, 'saved');
  const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim();
  const result = spawnSync(process.execPath, [cli, 'fixture-memory', 'forget-project'], { cwd: other, encoding: 'utf8',
    env: { ...process.env, GIT_WORK_TREE: options.repo, GIT_DIR: common, GIT_COMMON_DIR: common } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).removed, 0);
  assert.equal(fs.readdirSync(dir).length, 1);
  assert.ok(!result.stdout.includes(sentinel));
});

test('索引不能透過異名硬連結或 junction 進入封存', windows, async t => {
  const { dir, root } = setup(t);
  fs.mkdirSync(dir);
  const report = path.join(root, 'report');
  fs.mkdirSync(report);
  const original = path.join(dir, 'private.bddfixture');
  const alias = path.join(report, 'item.dat');
  fs.writeFileSync(original, sentinel);
  fs.linkSync(original, alias);
  const [entry] = await sourceFiles(report);
  await assert.rejects(fileEntry(entry.name, entry.path), /硬連結/);
  await assert.rejects(readSmallReport(entry), /硬連結/);
  await assert.rejects(writeZip(path.join(root, 'linked.zip'), [{ name: 'item.dat', path: alias }]));
  fs.unlinkSync(alias);
  const junction = path.join(root, 'alias');
  fs.symlinkSync(dir, junction, 'junction');
  fs.renameSync(original, path.join(dir, 'item.dat'));
  await assert.rejects(writeZip(path.join(root, 'alias.zip'), [{ name: 'item.dat', path: path.join(junction, 'item.dat') }]));
});

/** 同輪兩個主檔，服務端刻意反序回傳。 */
function batchExample() {
  const { options, session, item, record, query } = example();
  const items = [item, { ...item, alias: 'BDD-乙', resourceId: 'venue-b', id: 'other' }];
  const queries = [query, { ...query, alias: 'BDD-乙', resourceId: 'venue-b' }];
  const records = [{ ...record, resourceId: 'venue-b', id: 'other' }, record];
  const calls = { sessions: 0, reads: 0 };
  options.session = async () => { calls.sessions++; return { ...session }; };
  options.readMany = async keys => {
    calls.reads++;
    assert.deepEqual(keys.map(k => k.id), [sentinel, 'other']);
    return records;
  };
  return { options, session, items, queries, records, calls };
}

test('成本選用須有顯式授權及正節省，停用不觸碰環境', async () => {
  const { options, queries, calls } = batchExample();
  for (const cost of [null, {}, { directMs: 1, memoryMs: 1 }, { directMs: 2, memoryMs: -1 },
    { directMs: 5, memoryMs: 6 }, { directMs: Infinity, memoryMs: 2 }]) {
    assert.equal((await fixtureMemory({ ...options, cost }).reuse(queries[0])).status, 'disabled');
  }
  const off = fixtureMemory({ ...options, enabled: false, cost: { directMs: 100, memoryMs: 10 } });
  assert.equal((await off.reuseMany(queries)).status, 'disabled');
  assert.equal(calls.sessions, 0);
});

test('批次同輪共用權限與單次反序查回，逐輪重驗，漂移不部分交付', windows, async t => {
  setup(t);
  const { options, items, queries, records, calls } = batchExample();
  const memory = fixtureMemory({ ...options, cost: { directMs: 20, memoryMs: 5 } });
  assert.equal((await memory.rememberMany(items)).status, 'saved');
  const received = [];
  for (let i = 0; i < 2; i++) {
    const result = await memory.reuseMany(queries, ids => received.push(ids));
    assert.deepEqual(result, { status: 'reused', grantsProof: false, productApproved: false });
    assert.deepEqual(received[i], [sentinel, 'other']);
  }
  assert.deepEqual(calls, { sessions: 9, reads: 3 });
  records[0].state = 'changed';
  assert.equal((await memory.reuseMany(queries, ids => received.push(ids))).status, 'invalidated');
  assert.equal(received.length, 2);
  assert.equal((await memory.reuseMany(queries, assert.fail)).status, 'miss');
});

test('批次缺列、重複、跨界、查回後換人均不得交付', windows, async t => {
  setup(t);
  const { options, items, queries, records, session } = batchExample();
  const memory = fixtureMemory(options);
  let delivered = 0;
  for (const rows of [[records[0]], [records[0], records[0]], [...records, records[0]],
    [records[0], { ...records[1], subject: 'wrong' }], [records[1], { ...records[0], owner: 'other' }]]) {
    const testMemory = fixtureMemory({ ...options, readMany: async () => rows });
    assert.equal((await testMemory.rememberMany(items)).status, 'invalidated');
  }
  assert.equal((await memory.rememberMany(items)).status, 'saved');
  const changed = fixtureMemory({ ...options, readMany: async () => { session.subject = 'other'; return records; } });
  assert.notEqual((await changed.reuseMany(queries, () => delivered++)).status, 'reused');
  assert.equal(delivered, 0);
  assert.equal((await memory.reuseMany([queries[0], queries[0]], assert.fail)).status, 'unavailable');
  assert.equal((await memory.reuseMany([], assert.fail)).status, 'unavailable');
});

test('僅明確撤權清除原分區，暫時拒絕不刪，成本停用仍可清理', windows, async t => {
  const { dir } = setup(t);
  const { options, items, session, queries } = batchExample();
  const memory = fixtureMemory(options);
  assert.equal((await memory.rememberMany(items)).status, 'saved');
  session.authorized = false;
  assert.equal((await memory.reuseMany(queries, assert.fail)).status, 'unavailable');
  assert.equal(fs.readdirSync(dir).length, 1);
  session.revoked = true;
  const low = fixtureMemory({ ...options, cost: { directMs: 1, memoryMs: 5 } });
  assert.equal((await low.clearRevoked()).status, 'revoked');
  assert.deepEqual(fs.readdirSync(dir), []);
  Object.assign(session, { authorized: true, revoked: false });
  assert.equal((await memory.reuse(queries[0], assert.fail)).status, 'miss');
  assert.equal((await memory.rememberMany(items)).status, 'saved');
  const revoked = fixtureMemory({ ...options, readMany: async () => {
    Object.assign(session, { authorized: false, revoked: true });
    return [];
  } });
  assert.equal((await revoked.reuseMany(queries, assert.fail)).status, 'revoked');
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('短期限未命中不淘汰同分區其他仍有效主檔', windows, async t => {
  setup(t);
  const { options, items, queries } = batchExample();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const memory = fixtureMemory(options);
  assert.equal((await memory.rememberMany(items)).status, 'saved');
  now += 100;
  const short = fixtureMemory({ ...options, ttlMs: 50 });
  assert.equal((await short.reuse(queries[1], assert.fail)).status, 'miss');
  assert.equal((await memory.reuse(queries[0], () => {})).status, 'reused');
});

test('查回後換成另一位已撤權主體時不得刪除任一分區或交付', windows, async t => {
  const { dir } = setup(t);
  const { options, items, queries, records, session } = batchExample();
  const memory = fixtureMemory(options);
  const original = session.subject;
  assert.equal((await memory.rememberMany(items)).status, 'saved');
  session.subject = 'second';
  const second = fixtureMemory({ ...options, readMany: async () => records.map(r => ({ ...r, subject: 'second' })) });
  assert.equal((await second.rememberMany(items)).status, 'saved');
  session.subject = original;
  const files = fs.readdirSync(dir).sort();
  assert.equal(files.length, 2);
  const switched = fixtureMemory({ ...options, readMany: async () => {
    Object.assign(session, { subject: 'second', authorized: false, revoked: true });
    return records;
  } });
  let deliveries = 0;
  assert.equal((await switched.reuseMany(queries, () => deliveries++)).status, 'unavailable');
  assert.equal(deliveries, 0);
  assert.deepEqual(fs.readdirSync(dir).sort(), files);
});
