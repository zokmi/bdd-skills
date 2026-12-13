import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fixtureSummary } from '../scripts/lib/fixture-summary.mjs';
import assert from 'node:assert/strict';
import { summarizeFixtures } from '../scripts/lib/fixture-summary.mjs';

const row = { target: 'db1', tenant: 't', type: 'order', id: '01', origin: 'created', state: 'ready', owner: 'a', proof: 'REPORT.md#A' };
const report = (...items) => ({ runId: 'batch1', items });
const summary = (...items) => summarizeFixtures([report(...items)]);

test('merge multiple groups by exact, unambiguous identity', () => {
  const more = ['target', 'tenant', 'type', 'id'].map(key => ({ ...row, [key]: 'other' }));
  const result = summarizeFixtures([report(row, ...more), report(row)]);
  assert.equal(result.total, 5);
  assert.equal(result.pending.length, 5);
  assert.equal(summary({ ...row, target: 'a|b', tenant: 'c' }, { ...row, target: 'a', tenant: 'b|c' }).total, 2);
  assert.throws(() => summarizeFixtures([report(), { runId: 'other', items: [] }]), /Mixed/);
  assert.throws(() => summary({ ...row, id: 1 }), /index 0/);
});

test('exclude borrowed, absent, busy, unproven and conflicting items in either order', () => {
  for (const change of [{ origin: 'borrowed' }, { origin: 'existing' }, { origin: 'unknown' }, { state: 'removed' },
    { state: 'in-use' }, { state: 'rolled-back' }, { state: 'unknown' }, { proof: '' }, { owner: 'else' }, { proof: 'other' }]) {
    const other = { ...row, ...change };
    for (const pair of [[row, other], [other, row]]) assert.equal(summary(...pair).excluded, 1);
  }
  assert.equal(summary().pending.length, 0);
});

test('a previous question or explicit instruction suppresses repeat prompts across groups', () => {
  for (const decision of ['asked', 'keep', 'remove']) {
    const item = { ...row, decision };
    for (const pair of [[item, row], [row, item]]) {
      const result = summarizeFixtures(pair.map(r => report(r)));
      assert.equal(result.handled, 1);
      assert.equal(result.needsQuestion, false);
      assert.deepEqual(result.pending, []);
    }
  }
  const partial = summary({ ...row, decision: 'keep' }, { ...row, id: '02' });
  assert.equal(partial.needsQuestion, true);
  assert.deepEqual(partial.pending.map(item => item.id), ['02']);
  assert.throws(() => summary({ ...row, decision: 'yes' }), /Invalid decision/);
  assert.equal(summary().needsQuestion, false);
  assert.equal(summary({ ...row, state: 'rolled-back', decision: 'remove' }).excluded, 1);
});

test('brief inventory uses one read per path, keeps tenant counts and hides individual records', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-fixtures-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'stock.json');
  fs.writeFileSync(file, '\uFEFF' + JSON.stringify(report(row, row, { ...row, id: '02' }, { ...row, tenant: 'b' })));
  const reads = t.mock.method(fs, 'readFileSync');
  const log = t.mock.method(console, 'log', () => {});
  fixtureSummary(['--brief', '--file', file, '--file', path.relative('.', file)]);
  assert.equal(reads.mock.callCount(), 1);
  assert.deepEqual(JSON.parse(log.mock.calls[0].arguments[0]), {
    runId: 'batch1', total: 3, excluded: 0, handled: 0, needsQuestion: true, pendingCount: 3,
    groups: [{ target: 'db1', tenant: 't', type: 'order', count: 2 }, { target: 'db1', tenant: 'b', type: 'order', count: 1 }],
  });
  reads.mock.restore();
  log.mock.restore();
  const bad = path.join(dir, 'bad');
  fs.writeFileSync(bad, 'sensitive-fixture');
  const cli = fileURLToPath(new URL('../scripts/bdd.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [cli, 'fixture-summary', '--file', file, '--file', bad], { encoding: 'utf8' });
  assert.equal(run.status, 2);
  assert.equal(run.stdout, '');
  assert.match(run.stderr, /#2/);
  assert.doesNotMatch(run.stderr, /sensitive-fixture/);
});

test('interleaved groups preserve first pending order and veto conflicting later observations', () => {
  const a = { ...row, state: 'in-use' };
  const b = { ...row, target: 'other' };
  const c = { ...row, id: '02' };
  const data = [report(a, b, c, row), report(c, { ...b, id: '03' })];
  assert.deepEqual(summarizeFixtures(data).pending.map(item => item.id), ['01', '02', '03']);
  assert.deepEqual(summarizeFixtures(data, true).groups.map(item => [item.target, item.count]), [['other', 2], ['db1', 1]]);
  assert.throws(() => summary(a, { ...row, decision: 'typo' }), /Invalid decision/);
  assert.throws(() => summary(null), /Invalid fixture/);
});

test('pin the expected run and diagnose the file without reflecting private arguments', t => {
  const reads = t.mock.method(fs, 'readFileSync', () => Buffer.from(JSON.stringify(report(row))));
  const log = t.mock.method(console, 'log', () => {});
  const flags = ['--file', 'a.json', '--run-id', 'batch1'];
  assert.throws(() => fixtureSummary([...flags, '--file', ' ']), /filename/);
  assert.throws(() => fixtureSummary([...flags, '--run-id', 'other']), /single/);
  assert.throws(() => fixtureSummary([...flags, '--private=hidden']), /^Error: Invalid fixture-summary arguments$/);
  assert.equal(reads.mock.callCount(), 0);
  assert.throws(() => fixtureSummary(['--file', 'a', '--file', 'b', '--run-id', 'old']), /Mixed.*#1/);
  assert.equal(reads.mock.callCount(), 1);
  assert.throws(() => summarizeFixtures([report(), report(null)]), /index 0 in report #2/);
  assert.throws(() => summarizeFixtures([]), /No fixture/);
  assert.equal(log.mock.callCount(), 0);
  assert.equal(fixtureSummary(flags), 0);
  assert.equal(JSON.parse(log.mock.calls[0].arguments[0]).runId, 'batch1');
});

test('explain accounts for each item once, including contradictory decisions and vetoes', () => {
  const items = [{ origin: 'borrowed' }, { state: 'in-use' }, { state: 'removed' }, { proof: '' }, {},
    { decision: 'keep' }, { decision: 'asked' }, { decision: 'remove' }, { decision: 'keep' }]
    .map((patch, n) => ({ ...row, id: String(n), ...patch }));
  const changes = [{ ...items[4], owner: 'b' }, { ...items[8], decision: 'remove' }, { ...items[1], state: 'unknown' }];
  const input = [report(...items), report(...changes)];
  for (const docs of [input, [...input].reverse()]) {
    const result = summarizeFixtures(docs, true, 'batch1', true);
    assert.deepEqual(result.breakdown, {
      excluded: { notCreated: 1, inUse: 1, gone: 1, unverified: 1, conflict: 1 },
      handled: { keep: 1, asked: 1, remove: 1, conflict: 1 },
    });
    assert.equal(result.needsQuestion, false);
    assert.ok(!('breakdown' in summarizeFixtures(docs)));
  }
});

test('interleaved scopes reuse exact keys across reports and validate unseen branches', () => {
  const rows = ['constructor', 'a/b', '__proto__', 'a\\b'].map(tenant => ({ ...row, tenant }));
  const docs = [report(...rows), report(...rows.toReversed())];
  assert.deepEqual(summarizeFixtures(docs, true).groups.map(g => g.tenant), rows.map(r => r.tenant));
  assert.deepEqual(summarizeFixtures(docs).pending.map(g => g.tenant), rows.map(r => r.tenant));
  for (const key of ['target','tenant','type']) assert.throws(() => summary(row, { ...row, [key]: '' }), /index 1/);
});

test('conflicts-only locates contradictory evidence and decisions without disclosing fixture details', t => {
  const docs = [report({ ...row, decision: 'keep' }, { ...row, state: 'in-use' }),
    report(row, { ...row, proof: 'sensitive', decision: 'remove' }, { ...row, decision: 'asked' })];
  const reads = t.mock.method(fs, 'readFileSync', () => Buffer.from(JSON.stringify(docs.shift())));
  const log = t.mock.method(console, 'log', () => {});
  const args = ['--file','a','--file','a','--file','b','--conflicts-only'];
  assert.throws(() => fixtureSummary([...args, '--brief']), /separate/);
  assert.equal(reads.mock.callCount(), 0);
  fixtureSummary(args);
  assert.equal(reads.mock.callCount(), 2);
  assert.deepEqual(JSON.parse(log.mock.calls[0].arguments[0]), { runId: 'batch1', conflicts:
    ['evidence','decision'].map(kind => ({ kind, first: { report: 1, index: 0 }, other: { report: 2, index: 1 } })) });
});

test('report conflicts in discovery order even across scopes and retire each source independently', () => {
  const busy = { ...row, state: 'in-use' };
  const b = { ...row, tenant: 'other' };
  const docs = [report(busy, row, b, { ...b, proof: 'b' }, { ...row, owner: 'x' },
    { ...busy, decision: 'asked' }, { ...row, decision: 'keep' }, { ...row, decision: 'remove' })];
  const result = summarizeFixtures(docs, false, 'batch1', false, true);
  assert.deepEqual(result.conflicts.map(c => [c.kind, c.first.index, c.other.index]),
    [['evidence', 2, 3], ['evidence', 1, 4], ['decision', 5, 6]]);
});

test('an initial veto counts once and cannot be reversed or bypass validation', () => {
  const borrowed = { ...row, origin: 'borrowed' };
  for (const brief of [true,false]) {
    for (const pair of [[borrowed,row],[row,borrowed]]) {
      const docs = [report(...pair, borrowed, { ...row, tenant: 'other' })];
      const { breakdown, ...expected } = summarizeFixtures(docs, brief, undefined, true);
      assert.deepEqual(summarizeFixtures(docs, brief), expected);
      assert.equal(expected.excluded, 1);
      assert.equal(expected.total, 2);
    }
  }
  assert.throws(() => summary(borrowed, { ...row, decision: 'bad' }), /decision/);
});

test('counts-only omits all fixture identities and preserves decisions and reasons', t => {
  const reads = t.mock.method(fs, 'readFileSync', () => Buffer.from(JSON.stringify(report(row,row,
    { ...row, id: 'b', decision: 'asked' }, { ...row, id: 'c', state: 'unknown' }))));
  const log = t.mock.method(console, 'log', () => {});
  const flags = ['--file','a','--counts-only','--explain'];
  for (const extra of ['--brief','--conflicts-only']) assert.throws(() => fixtureSummary([...flags,extra]), /counts-only/);
  assert.equal(reads.mock.callCount(), 0);
  fixtureSummary(flags);
  assert.deepEqual(JSON.parse(log.mock.calls[0].arguments[0]), {
    runId: 'batch1', total: 3, excluded: 1, handled: 1, pendingCount: 1, needsQuestion: true,
    breakdown: { excluded: { unverified: 1 }, handled: { asked: 1 } },
  });
});

test('streaming counts agree with grouped counts after late decisions, duplicate decisions and vetoes', t => {
  let docs;
  t.mock.method(fs,'readFileSync',()=>Buffer.from(JSON.stringify(docs.shift())));
  const log = t.mock.method(console,'log',()=>{});
  const patches = [{},{owner:'b'},{decision:'asked'},{decision:'remove'},{state:'removed'},{origin:'borrowed'}];
  for (const a of patches) for (const b of patches) {
    docs = [report({...row,...a}, {...row,id:'other'}),report({...row,...b},{...row,...b})];
    const {groups,...expected} = summarizeFixtures(docs,true);
    fixtureSummary(['--counts-only','--file','a','--file','b']);
    assert.deepEqual(JSON.parse(log.mock.calls.at(-1).arguments[0]),expected);
  }
});

test('terminal borrowed veto wins once, regardless of conflicting earlier evidence', () => {
  const a = { ...row, decision:'keep' }, b = { ...row, origin:'existing' };
  const c = { ...row, state:'in-use' };
  for (const list of [[a,b,b,c],[b,c,a,b],[a,c,b,b]]) {
    const result = summarizeFixtures([report(...list,{...b,id:'two'})],true,'batch1',true);
    assert.equal(result.total,2);
    assert.equal(result.excluded,2);
    assert.deepEqual(result.breakdown,{excluded:{notCreated:2},handled:{}});
    assert.throws(()=>summarizeFixtures([report(...list,{...a,decision:'typo'})],true,'batch1',true), /decision/);
  }
});

test('reuse validated keys only and still check every mutable field after a veto', () => {
  for (const patch of [{id:1},{id:' 01'},{origin:'bad'},{state:'bad'},{decision:'bad'}]) {
    assert.throws(()=>summary({...row,origin:'borrowed'},{...row,...patch}), /index 1/);
  }
  for (const proof of [undefined,'',' bad']) {
    const docs = [report({...row,proof},{...row,proof},row)];
    assert.equal(summarizeFixtures(docs,true,undefined,true).breakdown.excluded.unverified,1);
  }
});

test('borrowed inventory skips proof reads and isolates alternating targets', () => {
  const borrowed = {...row, origin:'borrowed', get proof() { throw Error('unneeded proof'); }};
  const docs = [report(borrowed, {...row,target:'db2'}, {...row,tenant:'two'}, borrowed)];
  for (const explain of [true,false]) {
    const result = summarizeFixtures(docs,true,undefined,explain);
    assert.deepEqual(result.groups.map(g=>[g.target,g.tenant]),[['db2','t'],['db1','two']]);
    assert.equal(result.excluded,1);
  }
  for (const item of [{...row,target:undefined},{...row,origin:'typo'},{...row,state:'typo'}]) {
    assert.throws(()=>summary(item),/Invalid/);
  }
});
