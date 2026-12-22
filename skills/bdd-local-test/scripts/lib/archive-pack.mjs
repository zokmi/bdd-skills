import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { entryLimit, rejectFixtureCache, safePathComponent, sequentialReadOptions } from './archive-limits.mjs';

// Keep four reads in flight. Stop scheduling on failure and drain before callers close the ZIP.
export async function readArchiveEntries(items, read) {
  const results = new Array(items.length);
  let next = 0, failure;
  async function worker() {
    while (!failure && next < items.length) {
      const index = next++;
      try {
        results[index] = await read(items[index]);
      } catch (error) {
        // A slower earlier entry takes precedence over the first failure observed.
        if (!failure || index < failure.index) failure = { index, error };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, items.length) }, worker));
  if (failure) throw failure.error;
  return results;
}

export async function hashStream(stream) {
  const hash = createHash('sha256');
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex').toUpperCase();
}

export function hashBytes(data) {
  return createHash('sha256').update(data).digest('hex').toUpperCase();
}

/** 在讀取前核對一般檔案與硬連結數，兼容小型報告使用的 bigint 統計。 */
export async function archiveSourceStat(filePath, options) {
  rejectFixtureCache(filePath);
  const stat = await lstat(filePath, options);
  if (!stat.isFile()) throw new Error(`來源不是一般檔案：${filePath}`);
  if (stat.nlink !== 1 && stat.nlink !== 1n) throw new Error('不可封存多重硬連結來源');
  return stat;
}

/** 核對來源後才開啟串流計算摘要。 */
export async function fileEntry(name, filePath, extra = {}, smallerThan = Infinity) {
  const stat = await archiveSourceStat(filePath);
  if (stat.size >= smallerThan) return null;
  return { name, path: filePath, size: stat.size, mtime: stat.mtime,
    sha256: await hashStream(createReadStream(filePath, sequentialReadOptions(stat.size))), extra };
}

export async function sourceFiles(source, required = []) {
  const files = [];
  let fileCount = 0;
  const names = new Set();
  async function visit(dir, prefix) {
    const items = await readdir(dir, { withFileTypes: true });
    if (!prefix) {
      for (const name of required) {
        let item = items.find(entry => entry.name === name);
        if (!item) {
          // A case-insensitive filesystem may resolve a different directory-entry spelling.
          try { item = await lstat(path.join(dir, name)); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
        if (!item?.isFile()) throw new Error(`缺少 ${name}，不能封存`);
      }
    }
    for (const item of items) {
      rejectFixtureCache(item.name);
      const name = prefix + safePathComponent(item.name);
      if (/^(?:masking\.json\.lock$|\.bdd-(?:mask-stage|extract|prune)-)/i.test(item.name)) {
        throw new Error(`遮罩、還原或清理作業尚未完成，請稍後重試：${name}`);
      }
      if (!prefix && name.toLowerCase() === 'bdd-manifest.json') throw new Error('輸出目錄不可自帶 bdd-manifest.json');
      const key = name.toLowerCase();
      if (names.has(key)) throw new Error(`封存內有重複的路徑：${name}`);
      names.add(key);
      if (item.isSymbolicLink()) throw new Error(`BDD 輸出含符號連結或 junction：${name}`);
      const filePath = path.join(dir, item.name);
      if (item.isDirectory()) await visit(filePath, name + '/');
      else if (item.isFile()) {
        if (key !== 'evidence.zip' && ++fileCount > entryLimit) throw new Error('封存超出還原項目數上限：' + entryLimit);
        files.push({ name, path: filePath });
      }
      else throw new Error(`來源不是一般檔案：${filePath}`);
    }
  }
  await visit(source, '');
  return files;
}

export function git(repo, args) {
  return spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true });
}

export async function addSnapshots(entries, repo, commit, scenarios, staging, options) {
  if (!scenarios.length) return;
  const existing = new Map(entries.map(entry => [entry.name.toLowerCase(), entry]));
  const snapshots = scenarios.map(scenario => {
    const { blob, role } = scenario;
    if (!blob) throw new Error(`情境檔受測時尚未提交：${scenario.path}`);
    const scenarioPath = scenario.path.replaceAll('\\', '/');
    scenarioPath.split('/').forEach(safePathComponent);
    const name = 'features/' + scenarioPath.replace(/^\.bdd\/modules\//, '');
    const key = name.toLowerCase();
    if (!existing.has(key)) existing.set(key, null);
    if (existing.size > entryLimit) throw new Error('封存超出還原項目數上限：' + entryLimit);
    return { name, key, scenarioPath, blob, extra: { scenarioPath: scenario.path, blob, role: role ?? null } };
  });
  const { stageSnapshots } = await import('./archive-snapshots.mjs');
  const staged = await stageSnapshots(repo, commit, snapshots, staging, options);
  for (const { name, key, blob, extra } of snapshots) {
    const content = staged.get(blob);
    const prior = existing.get(key);
    if (prior) {
      if (prior.sha256 !== content.sha256 || prior.name !== name) {
        throw new Error(`輸出資料夾已有 ${name}，但內容與受測 commit 的情境不同`);
      }
      const previousRole = prior.extra?.role;
      const roles = prior.extra?.roles ?? (previousRole == null ? [] : [previousRole]);
      if (extra.role != null && !roles.includes(extra.role)) roles.push(extra.role);
      // Keep the historical last role while retaining every distinct recorded role.
      prior.extra = roles.length > 1 || (roles.length && extra.role == null) ? { ...extra, roles } : extra;
    } else {
      const snapshot = { ...content, name, extra };
      entries.push(snapshot);
      existing.set(key, snapshot);
    }
  }
}

export function deduplicate(entries) {
  const files = Object.create(null);
  const aliases = Object.create(null);
  const canonical = new Map();
  const stored = [];
  const directories = new Set();
  const paths = new Set();
  for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    const key = entry.name.toLowerCase();
    let ancestor = path.posix.dirname(key);
    // A known directory already has its entire parent chain registered.
    while (ancestor !== '.' && !directories.has(ancestor)) {
      if (paths.has(ancestor)) throw new Error(`封存內的檔案與目錄衝突：${entry.name}`);
      directories.add(ancestor);
      ancestor = path.posix.dirname(ancestor);
    }
    if (paths.has(key) || directories.has(key)) throw new Error(`封存內有重複的路徑：${entry.name}`);
    paths.add(key);
    files[entry.name] = { sha256: entry.sha256, size: entry.size, ...entry.extra };
    if (canonical.has(entry.sha256)) aliases[entry.name] = canonical.get(entry.sha256);
    else {
      stored.push(entry);
      canonical.set(entry.sha256, entry.name);
    }
  }
  return { files, aliases, stored };
}
