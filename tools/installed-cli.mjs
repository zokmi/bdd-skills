import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

/** 透過安裝的 bdd 量測實際呼叫成本，Windows 以固定 PowerShell 指令接收獨立參數。 */
export function invoke(args) {
  const options = { encoding: 'utf8', windowsHide: true };
  const result = process.platform === 'win32'
    ? spawnSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', [
      "$ErrorActionPreference = 'Stop'",
      '$items = ConvertFrom-Json $env:BDD_PILOT_ARGS',
      'bdd @items',
      'exit $LASTEXITCODE',
    ].join('; ')], { ...options, env: { ...process.env, BDD_PILOT_ARGS: JSON.stringify(args) } })
    : spawnSync('bdd', args, options);
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}
