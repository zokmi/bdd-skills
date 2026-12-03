import { contractExample } from './contract-example.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Ajv from 'ajv/dist/2020.js';
import { readContract } from '../scripts/lib/parallel-contracts.mjs';

const examples = ['assignment', 'result', 'resource-release'].map(contractExample);

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bdd-contracts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'contract.json');
}

test('documented resource release conforms to its published schema', () => {
  const schema = JSON.parse(readFileSync(new URL('../schemas/resource-release.schema.json', import.meta.url), 'utf8'));
  const validate = new Ajv().compile(schema);
  assert.ok(validate(examples[2]), JSON.stringify(validate.errors));
});

test('reads documented UTF-8 assignment and result with or without a BOM', t => {
  const file = fixture(t);
  for (const [kind, example] of [['assignment', examples[0]], ['result', examples[1]]]) {
    for (const bom of ['', '\uFEFF']) {
      writeFileSync(file, bom + JSON.stringify(example));
      assert.deepEqual(readContract(file, kind), example);
    }
  }
});

test('rejects invalid nested types, extra fields, and conditional result violations', t => {
  const file = fixture(t);
  function reject(kind, pointer, edit) {
    const record = structuredClone(examples[kind === 'assignment' ? 0 : 1]);
    edit(record);
    writeFileSync(file, JSON.stringify(record));
    assert.throws(() => readContract(file, kind), error => {
      assert.ok(error.message.startsWith('Invalid ' + kind + ' schema: ' + file + ' (' + pointer + ' '), error.message);
      return true;
    });
  }
  reject('assignment', '/attempt', a => { a.attempt = '1'; });
  reject('assignment', '/environment', a => { a.environment.unreviewed = true; });
  reject('result', '/blockers', r => { r.verification = null; r.blockers = []; });
  reject('result', '/scenarios/0/evidence', r => { r.scenarios[0].status = 'passed'; r.scenarios[0].evidence = []; });
  reject('result', '/scenarios/0/reason', r => { r.scenarios[0].status = 'blocked'; r.scenarios[0].reason = null; });
  reject('result', '/scenarios/0/actual', r => { r.scenarios[0].status = 'failed'; r.scenarios[0].actual = null; });
  reject('result', '/scenarios/0/expected', r => { r.scenarios[0].expected = null; });
  reject('result', '/scenarios/0/actual', r => { r.scenarios[0].actual = ' \n\t'; });
  reject('result', '/scenarios/0/reason', r => { Object.assign(r.scenarios[0], { status: 'blocked', reason: '　' }); });
  const a = structuredClone(examples[0]);
  a.resources.push({ ...a.resources[0], id: a.resources[0].id.toUpperCase() });
  writeFileSync(file, JSON.stringify(a));
  assert.throws(() => readContract(file, 'assignment'), /Duplicate assigned resource ID/);
});

test('parse errors identify the file without echoing malformed document contents', t => {
  const file = fixture(t);
  writeFileSync(file, '{"privateField":"privateExampleValue"');
  assert.throws(() => readContract(file, 'result'), { message: 'Invalid JSON in ' + file });
  // Replacement decoding would turn this into valid JSON with a different runId.
  const [before, after] = JSON.stringify({ ...examples[1], runId: 'bad-byte-here' }).split('bad-byte-here');
  writeFileSync(file, Buffer.concat([Buffer.from(before), Buffer.from([0xff]), Buffer.from(after)]));
  assert.throws(() => readContract(file, 'result'), { message: 'Invalid JSON in ' + file });
  writeFileSync(file, JSON.stringify(examples[1]));
  assert.deepEqual(readContract(file, 'result'), examples[1]);
  assert.throws(() => readContract(file, 'constructor'), TypeError);
});
