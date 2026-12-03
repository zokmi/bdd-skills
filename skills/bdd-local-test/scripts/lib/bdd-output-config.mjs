import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export function findBddOutputConfig(dir, mainCheckout, present = fs.existsSync) {
  const local = path.join(path.dirname(path.resolve(dir)), 'config.json');
  if (present(local)) return local;
  if (mainCheckout === undefined) {
    const output = spawnSync('git', ['-C', dir, 'worktree', 'list', '--porcelain', '-z'], { encoding: 'utf8', windowsHide: true });
    const first = output.stdout?.split('\0', 1)[0];
    if (output.status === 0 && first?.startsWith('worktree ')) mainCheckout = first.slice('worktree '.length);
  }
  if (!mainCheckout) return null;
  const fallback = path.resolve(mainCheckout, '.bdd', 'config.json');
  return path.relative(local, fallback) && present(fallback) ? fallback : null;
}

export function loadBddOutputConfig(dir, mainCheckout) {
  let bytes;
  const file = findBddOutputConfig(dir, mainCheckout, candidate => {
    try { bytes = fs.readFileSync(candidate); return true; }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return false;
    }
  });
  if (!file) return { file: null, config: {} };
  let config;
  try { config = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw new SyntaxError('Invalid UTF-8 or JSON in ' + file); }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('Expected a configuration object in ' + file);
  }
  return { file, config };
}

export function readBddOutputConfig(dir, mainCheckout) {
  return loadBddOutputConfig(dir, mainCheckout).config;
}
