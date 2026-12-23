import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scheduleRules } from '../experiments/pdd-schedule/coverage/rules.mjs';
import { createProfile } from '../skills/bdd-local-test/scripts/lib/run-profile.mjs';

const cli = fileURLToPath(new URL('../skills/bdd-local-test/scripts/bdd.mjs', import.meta.url));
const folder = fileURLToPath(new URL('../skills/bdd-scenario-audit/evals/fixtures/schedule/', import.meta.url));

/** 只執行插件內建的本機命令並核對其結束碼。 */
function invoke(args, input) {
  const result = spawnSync(process.execPath, [cli, ...args], { input, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

/** 使用既有排程範例跑查漏、留證和查回，從另一個程序核實時間摘要。 */
async function pilot(dir, id) {
  fs.mkdirSync(dir);
  const recorder = createProfile(id);
  const report = await recorder.measure('schedule', 'planning', () =>
    invoke(['scenario-gaps', '--rules', '-', '--dir', folder], JSON.stringify({ contractVersion: 1, rules: scheduleRules() })));
  const file = path.join(dir, 'gaps.json');
  await recorder.measure('save', 'evidence', () => fs.writeFileSync(file, JSON.stringify(report), { flag: 'wx' }));
  await recorder.measure('check', 'review', () => assert.equal(JSON.parse(fs.readFileSync(file)).counts.missingInput, 1));
  const expected = recorder.save(dir, { cliCalls: 1 });
  const actual = invoke(['run', 'profile', '--dir', dir, '--run-id', id]);
  assert.deepEqual(actual, expected);
  console.log(JSON.stringify(actual));
}

if (!process.argv[2]) throw Error('請指定已存在的本機輸出目錄');
const root = fs.mkdtempSync(path.join(process.argv[2], 'pilot-'));
console.log(root);
for (const id of ['sample-1', 'sample-2', 'sample-3']) await pilot(path.join(root, id), id);
