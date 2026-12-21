import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// 合成短版 CLI 輸出，僅測試判讀邏輯。實際證明由 run.sh 另行執行。
function section(name, verified) {
  const prefix = '$ /bin/fstar.exe --smt z3 ' + name + '.fst\n';
  return prefix + (verified
    ? 'exit 0\nF* says: Verified module: ' + name + '\n'
    : 'exit 1\nERROR 19 /out/' + name + '.fst:38: Failed to prove pure property\n');
}

const ok = 'palcs reports no diagnostic.\n';
const implementation = 'Func_Schedule_HasConflict';
const old = 'Func_OutsideDomain_EmptyOld';
const baseline = ok + section(implementation, true) + section('Func_ScheduleSpots_Examples', true)
  + section('TranslationErrors', true) + section(old, false) + section('Func_OutsideDomain_EmptyNew', false);

test('固定版 report 的判讀', { skip: process.platform !== 'linux' }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'schedule-report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'pdd-kit'), '#!/bin/sh\ncat report.txt\nexit "$STATUS"\n', { mode: 0o700 });
  const cases = [
    ['正向成立且兩個負向呼叫被拒絕', baseline, 0],
    ['放寬前置條件', baseline.replace(section(old, false), section(old, true)), 1],
    ['正向證明失敗', baseline.replace(section(implementation, true), section(implementation, false)), 1],
    ['缺少模組', baseline.replace(section(old, false), ''), 125],
    ['重複模組', baseline + section(old, false), 125],
    ['轉譯失敗', baseline.replace(ok, 'PALCS0001\n'), 125],
    ['非預期錯誤', baseline.replace('ERROR 19 ', 'ERROR 42 '), 125],
    ['錯誤檔名不符', baseline.replace('/out/' + old, '/out/Unknown'), 125],
    ['工具失敗', baseline, 125, 2],
    ['空輸出', '', 125],
  ];
  for (const [name, report, expected, status = 0] of cases) {
    await t.test(name, () => {
      writeFileSync(join(dir, 'report.txt'), report);
      const result = spawnSync(process.execPath, [join(import.meta.dirname, 'check-domain.mjs')], {
        cwd: dir, env: { PATH: dir + ':/usr/bin:/bin', STATUS: String(status) }, encoding: 'utf8',
      });
      assert.equal(result.status, expected, result.stderr);
    });
  }
});
