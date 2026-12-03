import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkIgnoredPaths, isIgnoredPath } from './gitignore.mjs';
import { git } from './verification-git.mjs';

function within(relative) {
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

// All names are below the same directory. Git delegates tracked gitlink contents
// to the submodule; ordinary nested checkouts still need their parent's rules.
export function* reviewedIgnoreChecks(repos, directory, names) {
  for (const repo of repos) {
    const relative = path.relative(repo, directory);
    if (!within(relative)) continue;
    let ignored;
    try { ignored = checkIgnoredPaths(repo, names.map(name => path.join(relative, name))); }
    catch (error) {
      let nested = repo, submodule;
      for (const part of relative.split(path.sep)) {
        if (!part) break;
        nested = path.join(nested, part);
        if (!fs.existsSync(path.join(nested, '.git'))) continue;
        const parent = git(nested, ['rev-parse', '--show-superproject-working-tree']).replace(/\r?\n$/, '');
        if (parent && fs.realpathSync.native(parent) === repo) submodule = nested;
        break;
      }
      if (!submodule) throw error;
      repos.add(submodule);
      continue;
    }
    yield { repo, ignored };
  }
}

function outputName(requested, option) {
  const name = path.basename(requested);
  if (!requested.trim() || !name || name === '.' || name === '..' || requested.endsWith(path.sep) ||
      (process.platform === 'win32' && requested.endsWith('/'))) throw new Error(option + ' 須指定新檔案');
  return name;
}

// On retries, diagnose an occupied path before scanning Features or capturing revisions.
// For a fresh path the Git visibility check stays close to publication.
export function preflightNewOutput(repos, requested, option) {
  outputName(requested, option);
  if (fs.lstatSync(requested, { throwIfNoEntry: false })) resolveNewOutput(repos, requested, option);
}

// Saving a plan or its review table must leave every reviewed worktree at its captured revision.
export function resolveNewOutput(repos, requested, option) {
  const name = outputName(requested, option);
  const parent = fs.realpathSync.native(path.dirname(path.resolve(requested)));
  const file = path.join(parent, name);
  // Distinct checkout spellings can resolve to the same physical worktree.
  const roots = [...new Set(Array.from(new Set(repos), repo => fs.realpathSync.native(repo)))];
  const affected = new Set(roots.filter(repo => within(path.relative(repo, parent))));
  // A rule may ignore just the destination. A concurrent Git status must not see the staging name either.
  const extension = path.extname(file);
  const tempName = '.bdd-tmp-' + randomUUID() + (affected.size && extension.length <= 16 ? extension : '');
  const sibling = path.join(parent, tempName);
  let canStageBesideFile = true;
  for (const { ignored: [fileIgnored, siblingIgnored] } of reviewedIgnoreChecks(affected, parent, [name, tempName])) {
    if (!fileIgnored) throw new Error(option + ' 請使用被 Git 忽略的輸出目錄或工作區外的新檔案');
    if (!siblingIgnored) canStageBesideFile = false;
  }
  if (fs.lstatSync(file, { throwIfNoEntry: false })) {
    throw Object.assign(new Error('EEXIST: output already exists: ' + file), { code: 'EEXIST', path: file });
  }
  if (canStageBesideFile) return { file, staged: sibling };

  const device = fs.statSync(parent, { bigint: true }).dev;
  const tried = new Set();
  for (const repo of [...affected, null]) {
    const dir = repo ? git(repo, ['rev-parse', '--absolute-git-dir']).trimEnd() : os.tmpdir();
    if (tried.has(dir)) continue;
    tried.add(dir);
    const realDir = fs.realpathSync.native(dir);
    if (fs.statSync(realDir, { bigint: true }).dev !== device) continue;
    const staged = path.join(realDir, tempName);
    const hidden = roots.every(repo => {
      const relative = path.relative(repo, staged);
      return !within(relative) || relative.split(path.sep).includes('.git') || isIgnoredPath(repo, relative);
    });
    if (hidden) return { file, staged };
  }
  throw new Error(option + ' 找不到與目的檔同磁碟且不影響受審工作樹的暫存位置，請使用被 Git 忽略的目錄');
}

export function writeNewFile(file, content, mode = 0o666, staged = path.join(path.dirname(file), '.bdd-tmp-' + randomUUID())) {
  const fd = fs.openSync(staged, 'wx', mode);
  try {
    try { fs.writeFileSync(fd, content); } finally { fs.closeSync(fd); }
    // Publish complete contents without replacing a destination won by another writer.
    fs.linkSync(staged, file);
  } finally { fs.unlinkSync(staged); }
}
