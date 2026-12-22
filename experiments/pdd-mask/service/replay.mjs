import assert from 'node:assert/strict';
import { copyFileSync, constants, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { reviewMask } from '../../../skills/bdd-local-test/scripts/lib/pdd-authorization.mjs';
import { challenge, checkSnapshot, digest, encode } from './registry.mjs';
import { rpc } from './podman.mjs';

// 僅在隔離副本以第一輪回執替換第二輪，確認有效舊簽章也無法復用。
const [root, pin] = process.argv.slice(2);
const control = join(root, 'control');
const source = join(root, 'attempt2');
const deployment = JSON.parse(readFileSync(join(control, 'deployment.json'), 'utf8'));
assert.equal(digest(deployment), pin);
const { ids, principals } = deployment;
const permit = digest(JSON.parse(readFileSync(join(source, 'permit.json'), 'utf8')));
const nonce = challenge();
const dir = join(root, 'replay-' + nonce);
mkdirSync(dir);
for (const name of ['approved-plan.json', 'scope.json', 'permit.json', 'permit.json.sig', 'scope-review.json',
  'scope-review.json.sig', 'authorization.json', 'authorization.json.sig', 'original.zip', 'result.json',
  'proof-2.json', 'proof-2.json.sig']) {
  copyFileSync(join(source, name.replace('proof-2', 'proof-1')), join(dir, name), constants.COPYFILE_EXCL);
}
const packet = rpc(ids.registrar, { op: 'read', nonce });
const { state, version } = checkSnapshot(packet, nonce, principals, permit);
assert.equal(state.proof.attempt, 2);
assert.throws(() => checkSnapshot(packet, challenge(), principals, permit));
const registry = join(control, nonce + '.json');
writeFileSync(registry, encode(state), { flag: 'wx' });
writeFileSync(join(control, nonce + '.signed.json'), encode(packet), { flag: 'wx' });
const result = await reviewMask({ stage: 'verify', reviewDir: dir, registry, registrySha256: digest(state) });
assert.equal(result.grantsProof, false);
assert.equal(result.productApproved, false);
assert.equal(result.verdict, 'REJECTED');
assert.equal(result.reason, 'digest-proof-2.json');
const report = { ...result, nonce, version, nonceReplayRejected: true };
writeFileSync(join(dir, 'replay.json'), encode(report), { flag: 'wx' });
console.log(JSON.stringify(report));
