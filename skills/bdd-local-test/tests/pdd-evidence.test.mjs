import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { buffer } from 'node:stream/consumers';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openZip, writeZip } from '../scripts/lib/zip-io.mjs';
import { validateEngineeringChecks } from '../scripts/lib/engineering-checks.mjs';
import { deduplicate, fileEntry } from '../scripts/lib/archive-pack.mjs';
import { writeVerifiedArchive } from '../scripts/lib/archive-store.mjs';
import { expandArchive } from '../scripts/lib/extract.mjs';
import { checkEvidence } from '../scripts/lib/pdd-evidence.mjs';

const source = fileURLToPath(new URL('../../../experiments/pdd-schedule/', import.meta.url));
const options = {
  source, scope: path.join(source, '3b/scope.json'), evidence: path.join(source, '3b/sample.zip'),
  scopeSha256: 'fbc1f8aca1d055fabf8449902630a2af30aad0bdc93e2a2df2bb95427c08cac3',
  manifestSha256: '5bab3858f0c5b404a994de8b552fbebc6317b7e60f39f933140d7331a689b36f',
  run: 'run1', commit: 'e57184dad5ecbc816e59e5ac10a494feafa9417f',
};

/** 依原始位元組計算範圍與原件指紋。 */
function digest(data) {
  return createHash('sha256').update(data).digest('hex');
}

/** 只還原倉庫內固定的測試樣本，避免用外部封存建立測試檔。 */
async function restore(t) {
  // macOS 的 /var 是連結。只解析測試根目錄，保留封存還原時的連結防護。
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'bdd-pdd-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const zip = await openZip(options.evidence);
  try {
    for (const entry of zip.entries) {
      const target = path.resolve(dir, entry.name);
      assert(target.startsWith(dir + path.sep) && !entry.isSymlink);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, await buffer(await entry.open()));
    }
  } finally { await zip.close(); }
  return { ...options, evidence: dir };
}

/** 模擬有新清單指紋、原件語意卻錯誤的輸入，不能只靠雜湊過關。 */
async function alter(t, file, change) {
  const args = await restore(t);
  const base = path.join(args.evidence, args.run);
  const target = path.join(base, file);
  const old = await fs.readFile(target, 'utf8');
  const next = change(old);
  assert.notEqual(old, next);
  await fs.writeFile(target, next);
  const sums = path.join(base, 'SHA256SUMS');
  const manifest = (await fs.readFile(sums, 'utf8')).replace(digest(old), digest(next));
  await fs.writeFile(sums, manifest);
  return { ...args, manifestSha256: digest(manifest) };
}

/** 修改原生 JSON 後保留 PDD Kit 的輸出格式。 */
function editJson(change) {
  return text => {
    const json = JSON.parse(text);
    change(json);
    return JSON.stringify(json, null, 2) + '\n';
  };
}

test('3A 原件從 ZIP 和還原目錄得到相同結論，保留原生失敗，不改寫工程項', async t => {
  const result = await checkEvidence(options);
  assert.equal(result.verdict, 'MATCHED');
  assert.equal(result.grantsProof, false);
  assert.equal(result.ciIdentity, 'UNVERIFIED');
  assert.deepEqual(result.gates, {
    spec: { status: 'fail', killed: 6, generated: 9 },
    code: { status: 'pass', killed: 4, generated: 4 },
    domain: { status: 'pass', killed: 9, generated: 9 },
  });
  assert.deepEqual(await checkEvidence(await restore(t)), result);
  assert.equal(result.engineeringId, 'PDD-SCHEDULE-01');
  assert.equal(result.manifestSha256, options.manifestSha256);
  assert(result.files.includes('run1/logs/ci.log'));
  assert(!('status' in result) && !('counts' in result));
  const item = { id: result.engineeringId, path: 'src/Schedule.cs', action: '核對排程', expected: '保留原生失敗',
    evidence: 'evidence/proofs/PDD-SCHEDULE-01/sidecar.json ' + options.scopeSha256 };
  assert.deepEqual(validateEngineeringChecks([item], [item.path]), [item]);
  assert.throws(() => validateEngineeringChecks([{ ...item, proofId: 'extra' }], [item.path]));
});

test('現有 BDD 封存還原後仍可定位同一工程項與原件，獨立重驗得到相同摘要', async t => {
  const { evidence: dir } = await restore(t);
  const result = await checkEvidence(options);
  const prefix = 'evidence/proofs/' + result.engineeringId + '/';
  const sidecar = path.join(dir, 'sidecar.json');
  await fs.writeFile(sidecar, JSON.stringify(result));
  const plan = deduplicate(await Promise.all([
    fileEntry(prefix + 'sidecar.json', sidecar),
    fileEntry(prefix + 'artifacts.zip', options.evidence),
    fileEntry(prefix + 'scope.json', options.scope),
  ]));
  const archive = path.join(dir, 'bdd.zip');
  await writeVerifiedArchive(archive, plan, { schema: 2, topic: '3B', files: plan.files, aliases: plan.aliases });
  const to = path.join(dir, 'restored');
  const restored = await expandArchive({ archive, to });
  const folder = path.join(restored.folder, prefix);
  const actual = await checkEvidence({ ...options, scope: path.join(folder, 'scope.json'),
    evidence: path.join(folder, 'artifacts.zip') });
  assert.deepEqual(actual, result);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(folder, 'sidecar.json'), 'utf8')), actual);
});

for (const [label, file, change, expected = 'REJECTED'] of [
  ['工具版本漂移', 'environment.log', s => s.replace('0.0.14', '0.0.15')],
  ['舊提交', 'environment.log', s => s.replace(options.commit, '1'.repeat(40))],
  ['原始碼與規格不同', 'sample/src/Schedule.cs', s => s.replace('a < b', 'a <= b')],
  ['空目標', 'logs/ci.log', s => s.replace('Func_Schedule_HasConflict', '')],
  ['未核准的信任', 'logs/ci.log', s => s + 'assume HasConflict\n'],
  ['弱契約反例未被拒絕', 'controls/weak/report.log', s => s.replace('ERROR 19', 'ERROR 42')],
  ['外層成功但內部失敗', 'logs/report.log', s => s.replace('exit 0', 'exit 1')],
  ['逾時', 'logs/domain.json', editJson(j => j.timed_out++), 'BLOCKED'],
  ['等待審核', 'logs/gate-domain.json', editJson(j => j.pending.push('pending')), 'BLOCKED'],
  ['缺變異', 'logs/code.json', editJson(j => j.mutants.pop())],
  ['偽造成功', 'logs/gate-spec.json', editJson(j => { j.pass = true; j.status = 'pass'; })],
  ['偷換存活位置', 'logs/spec.json', editJson(j => {
    j.mutants[0].outcome = 'killed';
    j.mutants[3].outcome = 'survived';
  })],
  ['變更規格門檻', 'logs/gate-spec.json', editJson(j => j.thresholds.mutants.spec--)],
  ['額外錯誤不能和成功混用', 'logs/gate-code.json', editJson(j => j.error = 'failed')],
  ['刪除品質規格差異', 'logs/gate-spec.json', editJson(j => j.gaps[0] = j.survivors[0].mutant.id)],
  ['舊輪次時間', 'logs/domain.json', editJson(j => j.started = '2020-01-01T00:00:00.000Z')],
  ['非原生時間字串', 'logs/gate-domain.json', editJson(j => j.judged = '2026-12-21 04:32:43.696 UTC')],
  ['非字串時間', 'logs/gate-domain.json', editJson(j => j.judged = [j.judged])],
  ['跨輪混入', 'logs/gate-code.json', editJson(j => j.reports[0] = '/tmp/old/logs/code.json')],
  ['不同檔案', 'logs/domain.json', editJson(j => j.inputs[0].sha256 = '2'.repeat(64))],
  ['工具命令遭改寫', 'logs/domain.json', editJson(j => j.check = 'echo unexpected-secret')],
  ['品質報告與變異不符', 'logs/gate-domain.json', editJson(j => j.mutation[0].killed--)],
  ['省略失敗對照', 'final.log', s => s.replace('SPEC QUALITY FAIL', 'SPEC QUALITY PASS')],
]) {
  test(label, async t => {
    const result = await checkEvidence(await alter(t, file, change));
    assert.equal(result.verdict, expected);
    assert.equal(result.grantsProof, false);
    assert(!JSON.stringify(result).includes('unexpected-secret'));
  });
}

test('範圍與結果各自固定，禁止缺少外部指紋或自我核准假設', async t => {
  const args = await restore(t);
  for (const name of ['manifestSha256', 'scopeSha256', 'commit']) {
    assert.equal((await checkEvidence({ ...args, [name]: undefined })).verdict, 'BLOCKED');
    assert.equal((await checkEvidence({ ...args, [name]: 'a'.repeat(options[name].length) })).verdict, 'REJECTED');
  }
  const scope = path.join(args.evidence, 'unapproved.json');
  const text = editJson(j => j.assumptions.push('Schedule.HasConflict'))(await fs.readFile(args.scope, 'utf8'));
  await fs.writeFile(scope, text);
  assert.equal((await checkEvidence({ ...args, scope, scopeSha256: digest(text) })).verdict, 'REJECTED');
});

test('核准範圍有重複假設鍵，即使已更新雜湊仍需拒絕', async t => {
  const args = await restore(t);
  const scope = path.join(args.evidence, 'duplicate.json');
  const text = (await fs.readFile(args.scope, 'utf8')).replace('"assumptions": []',
    '"assumptions": ["Schedule.HasConflict"], "assumptions": []');
  await fs.writeFile(scope, text);
  assert.equal((await checkEvidence({ ...args, scope, scopeSha256: digest(text) })).verdict, 'REJECTED');
});

test('拒絕以硬連結提供 ZIP', async t => {
  const args = await restore(t);
  const evidence = path.join(args.evidence, 'input.zip');
  await fs.copyFile(options.evidence, evidence);
  await fs.link(evidence, evidence + '.link');
  assert.equal((await checkEvidence({ ...args, evidence })).verdict, 'REJECTED');
});

test('受測工作區的規格已更改，不能沿用封存裡的原始碼', async t => {
  const args = await restore(t);
  const current = path.join(args.evidence, 'current');
  await fs.cp(path.join(args.evidence, args.run, 'sample'), current, { recursive: true });
  await fs.appendFile(path.join(current, 'src/Schedule.cs'), '// changed');
  assert.equal((await checkEvidence({ ...args, source: current })).verdict, 'REJECTED');
});

test('缺件阻塞，改動原件拒絕，清單不接受重複、越界或跨平台別名', async t => {
  const args = await restore(t);
  const dir = path.join(args.evidence, args.run);
  const log = path.join(dir, 'logs/ci.log');
  await fs.appendFile(log, '\n');
  assert.equal((await checkEvidence(args)).verdict, 'REJECTED');
  await fs.unlink(log);
  assert.equal((await checkEvidence(args)).verdict, 'BLOCKED');
  const sums = path.join(dir, 'SHA256SUMS');
  const text = await fs.readFile(sums, 'utf8');
  for (const name of ['../outside', 'logs/ci.log', 'logs/CI.log', 'logs/con.txt', 'file:stream']) {
    const next = text + digest('x') + '  ./' + name + '\n';
    await fs.writeFile(sums, next);
    assert.equal((await checkEvidence({ ...args, manifestSha256: digest(next) })).verdict, 'REJECTED');
  }
  assert.equal((await checkEvidence({ ...options, run: '../run1' })).verdict, 'REJECTED');
});

test('拒絕 ZIP 檔名碰撞及指向其他目錄的連結', async t => {
  const args = await restore(t);
  const zip = path.join(args.evidence, 'duplicate.zip');
  await writeZip(zip, ['run1/a', 'run1/A'].map(name => ({ name, data: Buffer.from('x') })));
  assert.equal((await checkEvidence({ ...args, evidence: zip })).verdict, 'REJECTED');
  const logs = path.join(args.evidence, 'run1/logs');
  await fs.rename(logs, logs + '-other');
  await fs.symlink(logs + '-other', logs, 'junction');
  assert.equal((await checkEvidence(args)).verdict, 'REJECTED');
});

test('CLI 只輸出旁路 JSON，結束碼區分吻合、拒絕與缺件', () => {
  const cli = fileURLToPath(new URL('../scripts/pdd-evidence.mjs', import.meta.url));
  for (const [overrides, status] of [[{}, 0], [{ commit: 'c'.repeat(40) }, 1], [{ scope: '' }, 2]]) {
    const flags = Object.entries({ ...options, ...overrides }).flatMap(([key, value]) =>
      ['--' + key.replace('Sha256', '-sha256'), value]);
    const result = spawnSync(process.execPath, [cli, ...flags], { encoding: 'utf8' });
    assert.equal(result.status, status, result.stderr);
    assert.equal(JSON.parse(result.stdout).grantsProof, false);
  }
});
