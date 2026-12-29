import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { protectLaunches } from './windows-background.mjs';

// 只由專用宿主載入。在第三方套件解構 child_process 之前同步 CommonJS 與 ESM。
if (process.platform === 'win32') {
  protectLaunches(childProcess);
  syncBuiltinESMExports();
}
