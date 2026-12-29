import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

test('重用環境預覽拒絕輪次、介面版本或實際來源不一致，不啟動服務', t => {
  const dir = mkdtempSync(join(tmpdir(), 'reuse-contract-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, 'plan.json');
  const target = 'http://127.0.0.4:5244';
  const ui = { url: target + '/home', tenant: 'local', version: 'v6',
    batches: [{ id: 'first', steps: [{ id: 'check', action: 'visible', selector: 'h1' }] }] };
  writeFileSync(file, JSON.stringify({ version: 1, runId: 'R1', kind: 'workflow', spec: { ui } }));
  const identity = { version: 'v6', runId: 'R1', databaseTarget: 'daily', instance: 'a1a65221-0a9e-45c8-a873-a610c523a67b' };
  /** 預覽僅讀取子程序輸出，Windows 不開啟主控台。 */
  const preview = (reuse, url = target) => spawnSync(process.execPath, [
    join(root, JSON.parse(read('package.json')).bin.bdd), 'run', 'execute', '--file', file, '--run-id', 'R1',
    '--preview', '--', '--url', url + '/health', '--verified', 'native', '--expect', 'ready', '--reuse', JSON.stringify(reuse),
  ], { windowsHide: true, encoding: 'utf8' });
  assert.equal(preview(identity).status, 0);
  assert.equal(preview({ ...identity, runId: 'R2' }).status, 2);
  assert.equal(preview({ ...identity, version: 'other' }).status, 2);
  assert.equal(preview(identity, target + '1').status, 2);
});

const root = fileURLToPath(new URL('../', import.meta.url));
const read = file => readFileSync(join(root, file), 'utf8');

test('bdd 提供版本、說明與原有失敗結束碼，無須在插件根目錄操作', () => {
  const entry = JSON.parse(read('package.json')).bin?.bdd;
  assert.ok(entry);
  assert.match(read(entry), /^#!\/usr\/bin\/env node\r?\n/);
  /** 從工具目錄在背景驗證已宣告的 CLI 入口。 */
  const run = (...args) => spawnSync(process.execPath, [join(root, entry), ...args], {
    cwd: join(root, 'tools'), windowsHide: true, encoding: 'utf8',
  });
  const version = run('--version');
  assert.equal(version.status, 0, version.stderr);
  assert.equal(version.stdout.trim(), JSON.parse(read('plugin.json')).version);
  assert.match(run('--help').stdout, /bdd [\s\S]*run/);
  const failure = run('run', 'profile');
  assert.equal(failure.status, 2);
  assert.ok(JSON.parse(failure.stderr).error);
});

test('移除舊入口，使用者指引與評測不得直接呼叫入口腳本', () => {
  for (const file of ['bdd.mjs', 'bdd.cjs']) {
    assert.equal(existsSync(join(root, 'skills/bdd-local-test/scripts', file)), false);
  }
  const files = readdirSync(join(root, 'skills'), { recursive: true })
    .filter(name => /\.md$|evals\.json$/.test(name)).map(name => join('skills', name));
  for (const file of ['README.md', 'README.zh-TW.md', 'tools/profile-pilot.mjs', 'tools/installed-cli.mjs', ...files]) {
    assert.doesNotMatch(read(file), /\bbdd\.[cm]js\b|scripts[\\/]cli\.mjs\b|node \$(?:bdd(?:Tool)?|cli)\b/i, file);
  }
});
