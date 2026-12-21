import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// 此試點必須重現完整的變異集合，不能只靠分數或退出碼判定。
const logs = process.argv[2];
let specSites;
for (const name of ['spec', 'code', 'domain']) {
  const report = JSON.parse(readFileSync(join(logs, name + '.json'), 'utf8'));
  const gate = JSON.parse(readFileSync(join(logs, 'gate-' + name + '.json'), 'utf8'));
  const count = name === 'code' ? 6 : 9;
  assert.equal(report.cached, 0);
  assert.equal(report.kind, name === 'code' ? 'code' : 'spec');
  assert.equal(report.partial, false);
  assert.equal(report.timed_out, 0);
  assert.equal(report.unviable, 0);
  assert.equal(report.available, count);
  assert.equal(report.generated, count);
  assert.equal(report.mutants.length, count);
  const ids = new Set(report.mutants.map(m => m.id));
  assert.equal(ids.size, count);
  if (name === 'spec') specSites = ids;
  if (name === 'domain') assert.deepEqual(ids, specSites);
  assert.equal(report.killed, count);
  for (const m of report.mutants) {
    assert.equal(m.outcome, 'killed', m.id);
  }
  assert.equal(gate.unit, 'HasConflict');
  assert.equal(gate.phase, name === 'code' ? 'prove' : 'plan');
  assert.equal(gate.pass, true);
  assert.equal(gate.status, 'pass');
  assert.deepEqual(gate.survivors, []);
  assert.deepEqual(gate.pending, []);
  assert.deepEqual(gate.problems, []);
  assert.equal(gate.mutation[0].equivalent, 0);
}
