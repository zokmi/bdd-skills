// 僅手動於互動桌面執行。所有子程序均隱藏，證據另存於指定的全新目錄。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./watch-windows.ps1', import.meta.url));
const base = resolve(process.argv[2]);
await mkdir(base);

// 監視器就緒後才啟動受測程序，若提早結束就立即報錯。
async function startWatch(name, timeout) {
  const cwd = join(base, name);
  await mkdir(cwd);
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
    '-ExecutionPolicy', 'Bypass', '-File', script, '-Directory', cwd, '-TimeoutSeconds', String(timeout)],
  { cwd, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] });
  const closed = once(child, 'close');
  for (let attempt = 0; attempt < 200; attempt++) {
    const ready = await readFile(join(cwd, 'ready.json'), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (ready) {
      assert.equal(JSON.parse(ready).ready, true, ready);
      return { cwd, closed };
    }
    assert.equal(child.exitCode, null, '監視器未產生就緒回執');
    await delay(50);
  }
  throw Error('逾時仍未就緒');
}

const { cwd, closed } = await startWatch('stop', 20);
const subject = spawn(process.execPath, ['-e', `
  require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 750)'],
    { windowsHide: true, stdio: 'ignore' });
`, 'DO_NOT_LOG_THIS_ARGUMENT'], { cwd, windowsHide: true, stdio: 'ignore' });
const finished = once(subject, 'close');
await delay(250); // 刻意延後，驗證可回溯先發生的子程序。
await writeFile(join(cwd, 'root.pid'), String(subject.pid));
assert.equal((await finished)[0], 0);
await writeFile(join(cwd, 'stop'), '');
const [exitCode] = await closed;
const raw = await readFile(join(cwd, 'windows.json'), 'utf8');
assert.doesNotMatch(raw, /DO_NOT_LOG_THIS_ARGUMENT|[a-z]:\\|"title"|"commandLine"/i);
const report = JSON.parse(raw);
assert.equal(report.reason, 'stop');
assert.equal(report.complete, true, JSON.stringify(report.errors));
assert.equal(exitCode, 0);
assert.ok(report.snapshots > 1 && report.baselineVisible > 0);
assert.ok(report.events.some(event => event.kind === 'initialForeground'));
for (const event of report.events) {
  assert.ok(event.pid > 0 && Number.isFinite(Date.parse(event.at)));
  assert.ok(Object.keys(event).every(key => ['pid', 'at', 'kind', 'image', 'class'].includes(key)));
}
// Windows 可能為隱藏的 Node 另建 conhost，逐一確認其祖先及視窗狀態。
const tree = new Set([subject.pid]);
for (const item of report.processes) {
  assert.ok(item.pid === subject.pid || tree.has(item.parent));
  tree.add(item.pid);
}
assert.ok(!report.events.some(event => tree.has(event.pid)));
assert.ok(report.processes.some(item => item.pid === subject.pid));
assert.ok(report.processes.some(item => item.parent === subject.pid && item.image === 'node.exe'));

const timed = await startWatch('timeout', 1);
assert.notEqual((await timed.closed)[0], 0);
const report2 = JSON.parse(await readFile(join(timed.cwd, 'windows.json'), 'utf8'));
assert.equal(report2.reason, 'timeout');
assert.equal(report2.complete, false);
assert.ok(report2.errors.includes('missingRoot'));
console.log('PASS', { snapshots: report.snapshots, processes: report.processes.length, timeout: report2.reason });
