import test from 'node:test';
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
