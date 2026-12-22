import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { openZip } from '../scripts/lib/zip-io.mjs';
import { qualify } from '../scripts/lib/pdd-qualification.mjs';

const source = fileURLToPath(new URL('../../../experiments/pdd-schedule/', import.meta.url));
const historical = {
  source, profile: '3b', evidence: path.join(source, '3b/ci-50740256808-1.zip'),
  scope: path.join(source, '3b/scope.json'), scopeSha256: 'fbc1f8aca1d055fabf8449902630a2af30aad0bdc93e2a2df2bb95427c08cac3',
  run: 'run1', commit: '2b744a7456681cf63220dca4643f0eb1a2067437',
  manifestSha256: '6cadc80a45e094255ff19ca30441adc474b07ef2575be7b022d21153ccaef668',
};

/** 資格試算的每條路徑都不得寫入正式判定。 */
async function expectTrial(args, verdict, reason) {
  const result = await qualify(args);
  assert.equal(result.mode, 'simulation');
  assert.equal(result.grantsProof, false);
  assert.equal(result.verdict, verdict, result.reason);
  assert.equal(result.reason, reason);
  return result;
}

test('3B 真實原件即使重現成功也不能抵銷原生品質失敗', async () => {
  const result = await expectTrial(historical, 'FAIL', 'native-spec');
  assert.equal(result.gates.spec.killed, 6);
  assert.equal(result.gates.domain.killed, 9);
  assert.equal(result.ciIdentity, 'UNVERIFIED');
  await expectTrial({ ...historical, ciAttempt: '1' }, 'BLOCKED', 'missing-ci-input');
  await expectTrial({ ...historical, profile: 'other' }, 'REJECTED', 'profile');
});

const positive = {
  profile: '3c-1', source, evidence: path.join(source, '3c/positive.zip'),
  tree: '0eb7b1e6d875d26c967571176d782880134c1f3d',
  manifestSha256: '050c5d834b69fb07f207302f6d3ca9d31ae5707b6e2ca7b3f11ccafbc6e230e4',
};

test('3C-1 CI 不得降級為本機正例，也不得沿用舊範圍或混用本機樹', async () => {
  const ci = { ...historical, profile: '3c-1-ci', scope: path.join(source, '3c/ci/scope.json'),
    scopeSha256: '1bbf1fc8c531bcf78bdedd3d8d96de9a0b8d079b1ea89e15ac7ad165063f7fbe' };
  await expectTrial(ci, 'BLOCKED', 'missing-ci-input');
  await expectTrial({ ...ci, tree: positive.tree }, 'REJECTED', 'mixed-profile');
  await expectTrial({ ...ci, scopeSha256: historical.scopeSha256 }, 'REJECTED', 'scope-digest');
});

test('真實正例只通過技術試算，三組品質獨立核對', async () => {
  const result = await expectTrial(positive, 'PASS');
  assert.equal(result.ciIdentity, 'UNVERIFIED');
  assert.equal(result.files.length, 32);
  assert.deepEqual(result.gates, {
    spec: { status: 'pass', killed: 9, generated: 9 },
    code: { status: 'pass', killed: 6, generated: 6 },
    domain: { status: 'pass', killed: 9, generated: 9 },
  });
  assert.ok(result.limitations.includes('no-product-approval'));
  await expectTrial({ ...positive, tree: historical.commit }, 'REJECTED', 'tree');
  await expectTrial({ ...positive, commit: positive.tree }, 'REJECTED', 'mixed-profile');
  await expectTrial({ ...positive, ciRunId: '50740256808' }, 'REJECTED', 'mixed-profile');
  await expectTrial({ ...positive, manifestSha256: '0'.repeat(64) }, 'REJECTED', 'manifest-digest');
  await expectTrial({ ...positive, evidence: historical.evidence, manifestSha256: historical.manifestSha256 },
    'BLOCKED', 'missing-file');
});

/** 只修改本機固定樣本的記憶體副本，再重算清單，確定逐項核對有作用。 */
async function modified(t, file, change) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pdd-qualification-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const zip = await openZip(positive.evidence);
  const files = new Map();
  try {
    for (const entry of zip.entries) files.set(entry.name.slice(5), await buffer(await entry.open()));
  } finally { await zip.close(); }
  files.delete('SHA256SUMS');
  const old = files.get(file).toString();
  const next = change(old);
  assert.notEqual(next, old);
  if (next === null) files.delete(file);
  else files.set(file, Buffer.from(next));
  const digest = data => createHash('sha256').update(data).digest('hex');
  let sums = '';
  for (const [name, bytes] of files) {
    assert.match(name, /^[a-zA-Z0-9_./-]+$/);
    assert(!name.includes('..') && !name.startsWith('/'));
    const target = path.join(dir, 'run1', name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, bytes);
    sums += digest(bytes) + '  ./' + name + '\n';
  }
  await fs.writeFile(path.join(dir, 'run1/SHA256SUMS'), sums);
  return { ...positive, evidence: dir, manifestSha256: digest(sums) };
}

for (const [label, file, change, reason, verdict = 'REJECTED'] of [
  ['來源被換', 'sample/src/Schedule.cs', s => s.replace('a < d', 'a <= d'), 'sample:src/Schedule.cs'],
  ['弱契約', 'sample/src/Schedule.cs', s => s.replace('Result ==', 'Result ||'), 'sample:src/Schedule.cs'],
  ['工具漂移', 'environment.log', s => s.replace('0.0.14', '0.0.15'), 'tool-version'],
  ['空驗證', 'logs/report.log', () => '', 'proof-target'],
  ['信任缺失', 'logs/ci.log', s => s.replace('justified', 'unknown'), 'trust'],
  ['多餘錯誤', 'logs/ci.log', s => s + 'ERROR 19\n', 'transcript:logs/ci.log'],
  ['缺少 IL', 'logs/il.log', () => null, 'missing-file', 'BLOCKED'],
  ['逾時', 'logs/spec.json', s => s.replace('"timed_out": 0', '"timed_out": 1'), 'incomplete', 'BLOCKED'],
  ['位置遭換', 'logs/spec.json', s => s.replace('relational@7:18', 'relational@7:19'), 'mutation-sites'],
  ['自訂冒充原生', 'logs/spec.json', s => {
    const report = JSON.parse(s);
    report.check = 'node check-domain.mjs';
    return JSON.stringify(report, null, 2) + '\n';
  }, 'mutation-command'],
  ['偽造全過', 'logs/spec.json', s => s.replace('"outcome": "killed"', '"outcome": "survived"'), 'mutation-outcome'],
  ['品質判定不一致', 'logs/gate-code.json', s => s.replace('"pass": true', '"pass": false'), 'gate-result'],
  ['弱契約反例缺失', 'controls/weak/report.log', () => '', 'transcript:controls/weak/report.log'],
]) test('重算清單仍不通過：' + label, async t => {
  await expectTrial(await modified(t, file, change), verdict, reason);
});

test('CLI 退出碼及重複選項不影響 3B 原契約', () => {
  const cli = fileURLToPath(new URL('../scripts/pdd-qualification.mjs', import.meta.url));
  for (const [args, extra, code] of [[positive, [], 0], [historical, [], 1], [positive, ['--tree', positive.tree], 2]]) {
    const flags = Object.entries(args).flatMap(([name, value]) => ['--' + name.replace('Sha256', '-sha256'), value]);
    const proc = spawnSync(process.execPath, [cli, ...flags, ...extra], { encoding: 'utf8' });
    assert.equal(proc.status, code, proc.stdout);
    assert.equal(JSON.parse(proc.stdout).grantsProof, false);
  }
});
