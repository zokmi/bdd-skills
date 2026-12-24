import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** 解析與編譯共用的 Windows Framework 編譯器。 */
export function windowsCompiler(name) {
  if (process.platform !== 'win32') throw new Error(name + ' requires Windows.');
  const framework = path.join(process.env.SystemRoot, 'Microsoft.NET');
  const csc = ['Framework64', 'Framework'].map(dir => path.join(framework, dir, 'v4.0.30319', 'csc.exe')).find(file => fs.existsSync(file));
  if (!csc) throw new Error('The Windows .NET Framework C# compiler is unavailable.');
  return csc;
}

/** 宿主退出時無法等待非同步回呼，給 Windows 時間釋放剛結束的監控程序及目錄。 */
function removeTemporaryTool(dir) {
  for (let retry = 0; ; retry++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (retry >= 9 || !['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, (retry + 1) * 100);
    }
  }
}

/** 建立宿主獨有的工具目錄，避免直接啟動快取內的檔案或載入旁邊的組件。 */
export function temporaryWindowsTool(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-' + name + '-'));
  const exe = path.join(dir, name + '.exe');
  process.once('exit', () => removeTemporaryTool(dir));
  return exe;
}

/** 產生快取識別及實際編譯使用的固定選項。 */
export function windowsCompilerArgs(references) {
  return ['/nologo', '/noconfig', '/target:exe', '/optimize+', ...references.map(ref => '/r:' + ref)];
}

/** 以隱藏的 .NET Framework 編譯器產生專屬執行檔。 */
export async function compileWindowsTool(name, source, references) {
  const csc = windowsCompiler(name);
  const exe = temporaryWindowsTool(name);
  const dir = path.dirname(exe);
  try {
    await run(csc, [...windowsCompilerArgs(references), '/out:' + exe, source], {
      cwd: dir, windowsHide: true, env: { ...process.env, TMP: dir, TEMP: dir },
    });
  } catch (error) {
    throw new Error('Cannot compile ' + name + ': ' + (error.stdout || error.stderr || error.message).trim());
  }
  return exe;
}
