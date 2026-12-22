import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { digest, encode, principalsFor } from './registry.mjs';

/** 只透過固定容器的標準輸入呼叫，不轉交宿主機環境或掛載目錄。 */
export function rpc(id, message) {
  assert(/^[a-f0-9]{64}$/.test(id));
  const raw = execFileSync('podman', ['exec', '-i', id, 'node', 'rpc.mjs'], {
    input: JSON.stringify(message), encoding: 'utf8', timeout: 20000,
  });
  const response = JSON.parse(raw);
  assert(Object.hasOwn(response, 'value'), '服務拒絕請求');
  return response.value;
}

/** 每次部署獨佔新目錄。任何失敗都不得接管舊容器或覆寫信任根。 */
export function deploy(root, image) {
  assert(/^[a-f0-9]{64}$/.test(image));
  mkdirSync(join(root, 'control'));
  mkdirSync(join(root, 'ledger'));
  const ids = {}, keys = {};
  for (const role of ['owner', 'scopeReviewer', 'proofReviewer', 'registrar']) {
    const id = execFileSync('podman', ['run', '--detach', '--pull=never', '--network=none', '--read-only',
      '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=8m,mode=1777', '--cap-drop=ALL', '--security-opt=no-new-privileges',
      '--user=node', '--name', 'bdd-pdd-mask-' + role.toLowerCase(), image, role],
    { encoding: 'utf8', timeout: 30000 }).trim();
    ids[role] = id;
    writeFileSync(join(root, 'control', role + '.id'), id, { flag: 'wx' });
  }
  for (const [role, id] of Object.entries(ids)) keys[role] = rpc(id, { op: 'public' });
  const principals = principalsFor(keys);
  assert.equal(rpc(ids.registrar, { op: 'enroll', principals }), digest(principals));
  const deployment = { image, ids, principals };
  writeFileSync(join(root, 'control', 'deployment.json'), encode(deployment), { flag: 'wx' });
  console.log('部署摘要', digest(deployment));
}
