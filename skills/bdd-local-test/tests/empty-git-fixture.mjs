import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';

let seed;
after(() => {
  if (seed) fs.rmSync(seed, { recursive: true, force: true, maxRetries: 3 });
});

export function copyEmptyGitDir(repo) {
  // Windows CI can lose Git discovery when a .git directory is copied into a Unicode path.
  // Initialize at that path so Git creates its own metadata there.
  if (process.platform === 'win32' && /[^\x00-\x7f]/.test(repo)) {
    execFileSync('git', ['-C', repo, 'init', '-q', '--template='], { windowsHide: true });
    return;
  }
  if (!seed) {
    seed = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-empty-git-'));
    execFileSync('git', ['init', '-q', '--template=', seed], { windowsHide: true });
  }
  // Each copy has its own index, refs and configuration.
  fs.cpSync(path.join(seed, '.git'), path.join(repo, '.git'), { recursive: true, verbatimSymlinks: true });
}
