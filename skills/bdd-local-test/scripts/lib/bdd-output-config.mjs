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
  return present(fallback) ? fallback : null;
}

export function loadBddOutputConfig(dir, mainCheckout) {
  let text;
  const file = findBddOutputConfig(dir, mainCheckout, candidate => {
    try { text = fs.readFileSync(candidate, 'utf8'); return true; }
    catch (error) {
      if (error.code !== 'ENOENT' && fs.existsSync(candidate)) throw error;
      return false;
    }
  });
  const config = file ? JSON.parse(text.replace(/^\uFEFF/, '')) : {};
  return { file, config };
}

export function readBddOutputConfig(dir, mainCheckout) {
  return loadBddOutputConfig(dir, mainCheckout).config;
}
