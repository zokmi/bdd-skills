import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeRegressions } from '../../../skills/bdd-local-test/scripts/lib/pdd-regression.mjs';

const source = fileURLToPath(new URL('../', import.meta.url));
const dir = fileURLToPath(new URL('../../../skills/bdd-scenario-audit/evals/fixtures/schedule/', import.meta.url));
const sample = {
  source, scope: path.join(source, '3b/scope.json'), evidence: path.join(source, '3b/sample.zip'),
  scopeSha256: 'fbc1f8aca1d055fabf8449902630a2af30aad0bdc93e2a2df2bb95427c08cac3',
  manifestSha256: '5bab3858f0c5b404a994de8b552fbebc6317b7e60f39f933140d7331a689b36f',
  run: 'run1', commit: 'e57184dad5ecbc816e59e5ac10a494feafa9417f',
};
const savedCi = { ...sample, evidence: path.join(source, '3b/ci-50740256808-1.zip'),
  commit: '2b744a7456681cf63220dca4643f0eb1a2067437',
  manifestSha256: '6cadc80a45e094255ff19ca30441adc474b07ef2575be7b022d21153ccaef668' };

/** 明列預期，避免以工具自己的結果生成驗收答案。 */
async function inspect(folder, actions) {
  const report = await analyzeRegressions([sample, savedCi, sample], folder);
  assert.equal(report.verdict, 'ANALYZED', report.reason);
  assert.deepEqual(report.sources.map(s => s.ciIdentity), ['UNVERIFIED', 'UNVERIFIED']);
  assert.equal(report.grantsProof, false);
  assert.equal(report.executionApproved, false);
  assert.equal(report.productApproved, false);
  assert.deepEqual(report.diagnostics.map(d => [d.variant, d.action]), [['weak', 'reviewSpec']]);
  assert.deepEqual(report.findings.map(f => f.action), actions);
  assert.deepEqual(report.findings.map(f => f.targets[0].id), ['SC-01', 'SC-02', 'SC-02']);
  assert.ok(report.findings.every(f => f.references.length === 2));
  return report.findings.map(({ variant, key, action, targets, suggestedRow }) =>
    ({ variant, key, action, targets, suggestedRow }));
}

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-schedule-4d-')));
try {
  const row = '| BDD-甲 | 10:00 | 11:00 |';
  const complete = await inspect(dir, ['rerun', 'rerun', 'rerun']);
  const file = path.join(temp, '02-accepted.feature');
  const original = fs.readFileSync(path.join(dir, '02-accepted.feature'), 'utf8');
  fs.copyFileSync(path.join(dir, '01-rejected.feature'), path.join(temp, '01-rejected.feature'));
  fs.writeFileSync(file, original.replace(row, ''));
  const gap = await inspect(temp, ['rerun', 'addRow', 'rerun']);
  assert.deepEqual(gap.filter(f => f.suggestedRow).map(f => f.suggestedRow), [row]);
  assert.equal(gap[1].key, complete[1].key);
  fs.writeFileSync(file, original);
  const restored = await inspect(temp, ['rerun', 'rerun', 'rerun']);
  assert.deepEqual(restored, complete);
  console.log(JSON.stringify({ complete, gap, restored, grantsProof: false, productApproved: false }, null, 2));
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
