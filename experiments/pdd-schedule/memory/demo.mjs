import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixtureMemory } from '../../../skills/bdd-local-test/scripts/lib/fixture-memory.mjs';
import { scheduleRules } from '../coverage/rules.mjs';

const marker = 'SYNTHETIC-VENUE-4C';
const folder = 'bdd-skills-fixtures-v1';

/** 模擬專案既有登入及唯讀查回，沒有寫入預約的入口。 */
async function round(name) {
  const tenant = 'sample', account = 'operator', role = 'scheduler', subject = name === 'different' ? 'second' : 'first';
  const resourceId = 'venue-a', owner = 'seed', type = 'venue';
  const dataScope = [resourceId, 'venue-b'];
  const venues = [
    { id: marker, resourceId, owner, type, target: 'example-test', tenant, subject, role, visible: true,
      authorized: true, schedule: name === 'changed' ? '540-660' : '540-600' },
    { id: 'SYNTHETIC-VENUE-B', resourceId: 'venue-b', owner, type, target: 'example-test', tenant, subject, role,
      visible: true, authorized: true, schedule: 'empty' },
  ];
  const options = {
    enabled: true, repo: process.cwd(), url: 'http://localhost:4200', api: 'http://localhost:5000/api/',
    environment: 'sample', databaseTarget: 'example-test', tenant, account, role, dataScope,
    session: async () => ({ tenant, account, role, subject, authorized: true, dataScope }),
    read: async ({ id }) => {
      const primary = venues.find(row => row.id === id);
      const other = venues.find(row => row.resourceId === 'venue-b');
      if (!primary || !other || !dataScope.includes(other.resourceId) || !other.visible || !other.authorized ||
          other.tenant !== tenant || other.subject !== subject || other.target !== primary.target) return null;
      return { ...primary, state: primary.schedule + '/' + other.schedule };
    },
  };
  const memory = fixtureMemory(options);
  const query = { type, alias: 'BDD-甲', owner, resourceId, requiredState: '540-600/empty' };
  if (name === 'save') return memory.remember({ ...query, id: marker, tenant, target: options.databaseTarget,
    reusable: true, decision: 'keep', state: 'ready', origin: 'existing' });
  let selected = 0;
  const result = await memory.reuse(query, id => {
    assert.equal(id, marker);
    for (const rule of scheduleRules().filter(rule => !rule.source.includes('反向推導'))) {
      const venue = venues[rule.values.場地 === 'BDD-甲' ? 0 : 1];
      assert.ok(dataScope.includes(venue.resourceId) && venue.visible && venue.authorized);
      selected++;
    }
  });
  return { ...result, selected };
}

/** 在不同程序間重放相同索引，只交接暫存位置，不把測資放入命令列或輸出。 */
async function demo() {
  // Windows 暫存路徑可能是 8.3 短檔名。先解析測試根目錄，保留私有索引的實體路徑核對。
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'bdd-venue-demo-'));
  try {
    const outcomes = [];
    for (const [name, expected] of [['save', 'saved'], ['same', 'reused'], ['different', 'miss'],
      ['changed', 'invalidated'], ['again', 'miss']]) {
      const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), name], {
        env: { ...process.env, LOCALAPPDATA: root }, encoding: 'utf8', windowsHide: true,
      });
      assert.equal(child.status, 0);
      assert.ok(!(child.stdout + child.stderr).includes(marker));
      const result = JSON.parse(child.stdout);
      assert.equal(result.status, expected);
      assert.equal(result.selected ?? 0, name === 'same' ? 4 : 0);
      assert.equal(result.grantsProof, false);
      assert.equal(result.productApproved, false);
      outcomes.push([name, result.status, result.selected ?? 0]);
      const dir = path.join(root, folder);
      for (const file of fs.readdirSync(dir)) assert.ok(!fs.readFileSync(path.join(dir, file)).includes(marker));
    }
    return { outcomes, synthetic: true, grantsProof: false, productApproved: false };
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
}

if (process.argv.length === 2) {
  if (process.platform === 'win32') console.log(JSON.stringify(await demo()));
  else console.log(JSON.stringify({ status: 'unavailable', grantsProof: false, productApproved: false }));
} else if (path.basename(process.env.LOCALAPPDATA ?? '').startsWith('bdd-venue-demo-')) {
  console.log(JSON.stringify(await round(process.argv[2])));
} else process.exitCode = 2;
