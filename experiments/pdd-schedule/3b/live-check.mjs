// 僅供明確指定 GitHub Actions 原始 ZIP 的連線驗收。不納入離線 npm test。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkEvidence } from '../../../skills/bdd-local-test/scripts/lib/pdd-evidence.mjs';
import { openZip, writeZip } from '../../../skills/bdd-local-test/scripts/lib/zip-io.mjs';

const [evidence, commit, manifestSha256, ciRunId, ciAttempt, ciArtifactId] = process.argv.slice(2);
assert.equal(process.argv.length, 8, '需要原始 ZIP、提交 SHA、清單 SHA-256、run ID、attempt 及 artifact ID');
const source = fileURLToPath(new URL('../', import.meta.url));
const local = { source, scope: join(source, '3b/scope.json'), evidence, run: 'run1', commit, manifestSha256,
  scopeSha256: 'fbc1f8aca1d055fabf8449902630a2af30aad0bdc93e2a2df2bb95427c08cac3' };
const live = { ...local, ciPolicy: join(source, '3b/ci-policy.json'),
  ciPolicySha256: '5681dab9d147a015dc7809d77c88b73922dc08625879f893b417431b39834726',
  ciRunId, ciAttempt, ciArtifactId };

/** 以同一組原件建立不同封裝，確認即使清單相同也不能通過 GitHub 原件核對。 */
async function repack(t, digest) {
  const bytes = await readFile(evidence);
  assert.equal('sha256:' + createHash('sha256').update(bytes).digest('hex'), digest);
  const dir = await mkdtemp(join(tmpdir(), 'pdd-repack-'));
  const target = join(dir, 'copy.zip');
  t.after(async () => {
    await unlink(target).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(dir);
  });
  const zip = await openZip(bytes, { maxEntries: 512, readTimestamps: false });
  const files = [];
  try {
    for (const entry of zip.entries) {
      if (!entry.isDirectory) files.push({ name: entry.name, data: await buffer(await entry.open()) });
    }
  } finally { await zip.close(); }
  await writeZip(target, files.reverse());
  return target;
}

/** 每一條路徑都須保持旁路，且不得授予正式證明。 */
async function verify(args, verdict, identity, reason) {
  const result = await checkEvidence(args);
  assert.equal(result.mode, 'sidecar');
  assert.equal(result.grantsProof, false);
  assert.equal(result.verdict, verdict, result.reason);
  assert.equal(result.ciIdentity, identity);
  assert.equal(result.reason, reason);
  return result;
}

test('場地排程 3B 真實原件', async t => {
  const result = await verify(live, 'MATCHED', 'VERIFIED');
  assert.equal(result.ci.artifactId, Number(ciArtifactId));
  assert.equal(result.commit, commit);
  assert.deepEqual(result.gates, {
    spec: { status: 'fail', killed: 6, generated: 9 },
    code: { status: 'pass', killed: 4, generated: 4 },
    domain: { status: 'pass', killed: 9, generated: 9 },
  });
  await t.test('相同 ZIP 離線重播不授予 CI 身分', () => verify(local, 'MATCHED', 'UNVERIFIED'));
  await t.test('不完整 CI 參數阻塞', () =>
    verify({ ...live, ciPolicy: undefined }, 'BLOCKED', 'UNVERIFIED', 'missing-ci-input'));
  await t.test('錯誤提交遭拒', () =>
    verify({ ...live, commit: '0'.repeat(40) }, 'REJECTED', 'UNVERIFIED', 'commit'));
  await t.test('錯誤輪次遭拒', () =>
    verify({ ...live, ciAttempt: String(Number(ciAttempt) + 1) }, 'REJECTED', 'UNVERIFIED', 'ci-checkout'));
  await t.test('保留清單重新壓縮仍遭 GitHub 摘要攔截', async subtest => {
    const copy = await repack(subtest, result.ci.artifactDigest);
    await verify({ ...local, evidence: copy }, 'MATCHED', 'UNVERIFIED');
    await verify({ ...live, evidence: copy }, 'REJECTED', 'UNVERIFIED', 'github-zip');
  });
});
