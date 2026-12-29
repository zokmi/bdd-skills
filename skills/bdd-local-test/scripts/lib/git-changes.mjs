import { execFileSync } from 'node:child_process';
import { childEnvironment } from './child-environment.mjs';
import { createHash } from 'node:crypto';
import path from 'node:path';

export const fullCommitId = /^(?:[a-f\d]{40}|[a-f\d]{64})$/i;
const emptyBlobIds = new Set(['sha1', 'sha256'].map(algo => createHash(algo).update('blob 0\0').digest('hex')));
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** 只在指定專案執行查詢，隔離工作端的批次憑證。 */
function git(repo, ...args) {
  return utf8.decode(execFileSync('git', ['-C', repo, '--no-optional-locks', ...args], {
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: childEnvironment(), maxBuffer: 64 * 1024 * 1024,
  }));
}

export function commit(repo, ref) {
  return git(repo, 'rev-parse', '--verify', '--end-of-options', ref + '^{commit}').trim();
}

export function repoRoot(repo) {
  const root = git(repo, 'rev-parse', '--show-toplevel');
  return path.resolve(root.replace(process.platform === 'win32' ? /\r?\n$/ : /\n$/, ''));
}

/** 不觸發檔案監控，讀取待核對的工作樹狀態。 */
export function readStatus(repo) {
  const raw = execFileSync('git', ['-C', repo, '--no-optional-locks', '-c', 'core.fsmonitor=false',
    'status', '--porcelain=v2', '-z', '--branch', '--no-ahead-behind', '--no-renames',
    '--ignore-submodules=none', '--untracked-files=all'], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: childEnvironment(), maxBuffer: 64 * 1024 * 1024,
  });
  // A lossy filename decode could bind a different path in the working tree.
  const text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  const entries = [];
  let head;
  for (let start = 0; start < text.length;) {
    const end = text.indexOf('\0', start);
    const row = text.slice(start, end < 0 ? text.length : end);
    if (row.startsWith('# ')) {
      if (head === undefined && row.startsWith('# branch.oid ')) head = row.slice('# branch.oid '.length);
    } else if (row) entries.push(row);
    if (end < 0) break;
    start = end + 1;
  }
  if (!fullCommitId.test(head ?? '')) throw new Error('Expected a committed HEAD for the approved revision.');
  return { head, entries };
}

export function worktreePaths(repo, head, { stagedOnly = false } = {}) {
  let status;
  try { status = readStatus(repo); } catch { return null; }
  if (status.head !== head) return null;
  const tracked = [];
  const untracked = [];
  for (const row of status.entries) {
    if (row.startsWith('? ')) {
      untracked.push(row.slice(2));
      continue;
    }
    // Preserve Git diff's configured submodule behavior, including gitlink type changes.
    // An unmerged index has separate stages and needs the original pinned-commit diffs.
    const fields = /^1 (?<xy>..) N\.\.\. (?<modes>\d{6} \d{6} \d{6}) (?<headBlob>[0-9a-f]+) [0-9a-f]+ (?<path>[\s\S]+)$/.exec(row)?.groups;
    if (!fields || fields.modes.includes('160000')) return null;
    // Git reports a removed intent-to-add as an unstaged deletion of the empty
    // blob, even though both diffs against HEAD are empty.
    if (fields.xy === '.D' && emptyBlobIds.has(fields.headBlob)) return null;
    if (!stagedOnly || fields.xy[0] !== '.') tracked.push(fields.path);
  }
  return { tracked, untracked };
}

// Fall back to the original Git queries if their path order can affect the stable sort.
export function hasCollationTies(sorted) {
  return sorted.some((name, i) => i > 0 && name.localeCompare(sorted[i - 1]) === 0);
}

export function addGitPaths(paths, output) {
  for (let start = 0; start < output.length;) {
    const end = output.indexOf('\0', start);
    const name = output.slice(start, end < 0 ? undefined : end);
    if (name) paths.add(name);
    if (end < 0) break;
    start = end + 1;
  }
  return paths;
}

export function changedPaths(repo, baseline, head) {
  const options = ['--name-only', '--no-renames', '-z'];
  const pinned = fullCommitId.test(head);
  const history = new Set();
  if (baseline !== head || !pinned) addGitPaths(history, git(repo, 'diff', ...options, baseline + '...' + head, '--'));
  const sorted = files => [...files].sort((a, b) => a.localeCompare(b));
  const working = pinned ? worktreePaths(repo, head) : null;
  if (working) {
    const files = working.tracked.length || working.untracked.length ? new Set(history) : history;
    for (const name of working.tracked) files.add(name);
    for (const name of working.untracked) files.add(name);
    const merged = sorted(files);
    if (!hasCollationTies(merged)) return merged;
  }
  addGitPaths(history, git(repo, 'diff', ...options, head, '--'));
  addGitPaths(history, git(repo, 'diff', '--cached', ...options, head, '--'));
  addGitPaths(history, git(repo, 'ls-files', '-z', '--others', '--exclude-standard'));
  return sorted(history);
}
