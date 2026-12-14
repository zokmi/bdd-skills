import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { snapshotFixture } from './fixture-snapshot.mjs';

let restore;
export function copyEmptyGitDir(repo) {
  const dir = path.join(repo, '.git');
  if (fs.existsSync(dir)) throw Error('Expected fresh Git fixture');
  // Windows CI can lose Git discovery when a .git directory is copied into a Unicode path.
  // Initialize at that path so Git creates its own metadata there.
  const local = process.platform === 'win32' && /[^\x00-\x7f]/.test(repo);
  if (!restore || local) {
    fs.mkdirSync(repo, { recursive: true });
    execFileSync('git', ['-C', repo, 'init', '-q', '--template='], { windowsHide: true });
    if (!local) restore = snapshotFixture(dir);
  } else {
    fs.mkdirSync(repo, { recursive: true });
    restore(dir);
  }
}
