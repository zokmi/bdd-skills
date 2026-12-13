import { constants, createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { access, copyFile, link, lstat, mkdir, mkdtemp, open, realpath, rename, rmdir, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { appendIndexEvents, countArchiveStatuses, findArchiveIndexRoot, readArchiveStates, withIndexLock } from './archive-index.mjs';
import { safePathComponent, sequentialReadOptions } from './archive-limits.mjs';

async function indexRoot(opts, repoInfo) {
  if (opts['archive-root']) return opts['archive-root'];
  if (opts.archive && !opts.import) {
    try { return await findArchiveIndexRoot(opts.archive); }
    catch (error) { if (!opts.repo || error.code !== 'ENOENT') throw error; }
  }
  if (!opts.repo) throw new Error('找不到封存索引，請指定 --archive-root、--archive 或 --repo');
  const { repository, resolveArchiveRoot } = await import('./archive-store.mjs');
  const { repo, worktrees } = repoInfo ?? repository(opts.repo);
  return resolveArchiveRoot({ outputDir: path.join(repo, '.bdd', '_'), worktrees }).root;
}

async function exists(file) {
  try { await access(file); return true; }
  catch (error) { if (error.code !== 'ENOENT') throw error; return false; }
}

function briefArchive(root, { archive, issue, topic, status, exists, attachments, legacy, recompressed }) {
  const relative = path.relative(root, archive);
  return {
    archive: insideRelativePath(relative) ? relative || '.' : path.resolve(archive),
    issue, topic, status, exists, attachments,
    ...(legacy && { legacy }), ...(recompressed && { recompressed }),
  };
}

async function listArchives(index, opts) {
  const root = path.dirname(index);
  const archive = opts.entry?.map(entry => path.resolve(root, entry));
  const filters = { archive, issue: opts.issue, topic: opts.topic, status: opts['only-status'] };
  if (opts['count-by-status']) return countArchiveStatuses(index, filters);
  const archives = await readArchiveStates(index, { ...filters, brief: opts.brief });
  for (let start = 0; start < archives.length; start += 32) {
    const batch = archives.slice(start, start + 32);
    await Promise.all(batch.map(async (state, i) => {
      state.exists = Boolean((await optionalArchiveStat(state.archive))?.isFile());
      if (opts.brief) archives[start + i] = briefArchive(root, state);
    }));
  }
  return { count: archives.length, archives };
}

const archiveStat = file => lstat(file, { bigint: true });

async function optionalArchiveStat(file) {
  try { return await archiveStat(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs;
}

function sameVersion(a, b) {
  return b.isFile() && sameFile(a, b) && a.ctimeNs === b.ctimeNs;
}

function assertArchiveVersion(file, before, after) {
  if (!sameVersion(before, after)) throw new Error(`封存檔在核對期間變動：${file}`);
}

async function checkedHash(file, beforeRead) {
  const { hashStream } = await import('./archive-pack.mjs');
  const before = await archiveStat(file);
  if (!before.isFile()) throw new Error(`不是一般封存檔：${file}`);
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    assertArchiveVersion(file, before, await handle.stat({ bigint: true }));
    if (beforeRead) await beforeRead(before);
    const options = sequentialReadOptions(Number(before.size));
    const sha256 = await hashStream(createReadStream(file, { ...options, fd: handle.fd, autoClose: false }));
    const after = await archiveStat(file);
    assertArchiveVersion(file, before, after);
    return { sha256, stat: after };
  } finally {
    await handle.close();
  }
}

function archiveStatus(value) {
  const status = value.toLowerCase();
  if (!['local-only', 'uploaded', 'uploaded-verified', 'superseded'].includes(status)) throw new Error('不支援的封存狀態：' + value);
  return status;
}

function markOptions(opts) {
  if (!opts.archive || !opts.status) throw new Error('--mark 需要 --archive 與 --status');
  const status = archiveStatus(opts.status);
  const attachments = (opts.attachment ?? []).flatMap(item => item.split(',')).map(item => item.trim()).filter(Boolean);
  if (status.startsWith('uploaded') && !attachments.length) throw new Error(status + ' 必須以 --attachment 指定 issue 附件 ID 或網址');
  return { archive: opts.archive, status, attachments, note: opts.note ?? '' };
}

async function markArchive(index, { archive, status, attachments, note }) {
  if (!(await exists(index))) throw new Error(`索引裡沒有這個封存檔：${archive}`);
  const registeredState = async (version, digest) => {
    const [state] = await readArchiveStates(index, { archive, digest, markOnly: true }, version);
    if (!state) throw new Error(`索引裡沒有這個封存檔：${archive}`);
    if (typeof state.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(state.sha256)) {
      throw new Error('封存索引的 SHA-256 無效：' + archive);
    }
    return state;
  };
  const initial = await withIndexLock(index, async version => {
    if (!version) throw new Error(`索引裡沒有這個封存檔：${archive}`);
    const digest = createHash('sha256');
    const state = await registeredState(version, digest);
    return { version, state, sha256: digest.digest('hex').toUpperCase() };
  }, { bigint: true });
  const { sha256, stat: verified } = await checkedHash(archive);
  return withIndexLock(index, async version => {
    if (!version) throw new Error(`索引裡沒有這個封存檔：${archive}`);
    // Equal timestamps can hide an in-place edit while the ZIP was being hashed.
    let state;
    if (sameVersion(initial.version, version)) {
      const { hashStream } = await import('./archive-pack.mjs');
      const digest = await hashStream(createReadStream(index, sequentialReadOptions(version.size)));
      if (digest === initial.sha256) state = initial.state;
    }
    state ??= await registeredState(version);
    const after = await archiveStat(index);
    if (after.nlink !== 1n || !sameVersion(version, after)) throw new Error('封存索引已變動，請重試');
    assertArchiveVersion(archive, verified, await archiveStat(archive));
    if (sha256 !== String(state.sha256).toUpperCase()) throw new Error(`封存檔 SHA-256 與建立時不同（建立 ${state.sha256}、目前 ${sha256}），拒絕登記`);
    await appendIndexEvents(index, version, [{ event: 'status', archive: state.archive, status, attachments,
      note, at: new Date().toISOString() }]);
    return { archive: state.archive, previousStatus: state.status, status, attachments, sha256 };
  }, { bigint: true });
}

function within(root, file) {
  return insideRelativePath(path.relative(root, file));
}

function insideRelativePath(relative) {
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

async function legacyDirectory(root, issue) {
  await mkdir(root, { recursive: true });
  let dir = root;
  for (const name of [issue, 'legacy']) {
    dir = path.join(dir, name);
    try { await mkdir(dir); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    if (!(await lstat(dir)).isDirectory()) throw new Error('匯入位置不是獨立目錄：' + dir);
  }
  return dir;
}

async function linkOrCopy(source, destination) {
  try { await link(source, destination); return true; }
  catch (error) {
    if (!['EMLINK', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EXDEV'].includes(error.code)) throw error;
    await copyFile(source, destination, constants.COPYFILE_EXCL);
    return false;
  }
}

// Capture the named source before deleting it. A replacement or an edit during
// import must survive, even if a different writer recreates the original path.
async function removeImportedSource(source, verified, target, warnings) {
  let dir, held;
  let captured = false;
  try {
    dir = await mkdtemp(path.join(path.dirname(source), '.bdd-import-move-'));
    held = path.join(dir, path.basename(source));
    await rename(source, held);
    captured = true;
    const actual = await checkedHash(held);
    if (!sameFile(actual.stat, verified.stat) || actual.sha256 !== verified.sha256) throw new Error('來源在匯入期間變動');
    if ((await checkedHash(target)).sha256 !== verified.sha256) throw new Error('封存副本在匯入期間變動');
    await unlink(held);
    captured = false;
    return true;
  } catch (error) {
    warnings.push(`已登記封存並保留來源：${error.message}`);
    if (captured) {
      try {
        await linkOrCopy(held, source);
        await unlink(held);
        captured = false;
      } catch { warnings.push('保留待復原的來源：' + held); }
    }
    return false;
  } finally {
    if (dir && !captured) await rmdir(dir);
  }
}

async function importArchive(root, index, opts, repoInfo) {
  const issue = safePathComponent(opts.issue);
  const source = opts.archive;
  const name = safePathComponent(path.basename(source));
  const warnings = [];
  const target = path.join(root, issue, 'legacy', name);
  const { checkArchiveLocations, checkReservedArchiveTarget } = await import('./archive-store.mjs');
  if (repoInfo) await checkArchiveLocations(root, target, repoInfo.worktrees, warnings);
  else checkReservedArchiveTarget(root, target);
  if (within(root, source)) throw new Error('來源已在封存庫內，不需要匯入：' + source);
  async function requireUnregistered(stat) {
    const [state] = await readArchiveStates(index, { archive: target, statusOnly: true }, stat);
    if (state) throw new Error('索引已有這個封存檔：' + target);
  }
  let existing;
  const verified = await checkedHash(source, async sourceStat => {
    if (await exists(root)) {
      if (within(await realpath(root), await realpath(source))) throw new Error('來源已在封存庫內，不需要匯入：' + source);
    }
    existing = await optionalArchiveStat(target);
    if (existing) {
      await withIndexLock(index, requireUnregistered);
      if (!existing.isFile() || existing.size !== sourceStat.size) throw new Error('封存庫已有同名但內容不同的檔案：' + target);
    }
  });
  const dir = await legacyDirectory(root, issue);
  if (within(await realpath(root), await realpath(source))) throw new Error('來源已在封存庫內，不需要匯入：' + source);
  let stageDir, staged, stagedHash, movedSource = false;
  async function stageSource() {
    stageDir = await mkdtemp(path.join(dir, '.bdd-import-'));
    staged = path.join(stageDir, 'archive');
    await copyFile(source, staged, constants.COPYFILE_EXCL);
    stagedHash = await checkedHash(staged);
    if (stagedHash.sha256 !== verified.sha256) throw new Error('複製後 SHA-256 不符，保留來源：' + source);
  }
  try {
    if (!existing) await stageSource();
    await withIndexLock(index, async stat => {
      await requireUnregistered(stat);
      let published;
      try {
        let linked = false;
        // Adopt an existing copy only after verifying its actual bytes under the lock.
        if (!staged && !await optionalArchiveStat(target)) await stageSource();
        if (staged) {
          try {
            linked = await linkOrCopy(staged, target);
            published = linked ? stagedHash.stat : await archiveStat(target);
          } catch (error) { if (error.code !== 'EEXIST') throw error; }
        }
        const saved = linked && sameFile(stagedHash.stat, await archiveStat(target)) ? stagedHash : await checkedHash(target);
        if (saved.sha256 !== verified.sha256) throw new Error('封存庫已有同名但內容不同的檔案：' + target);
        await appendIndexEvents(index, stat, [{ event: 'created', archive: target, name, issue, topic: opts.topic,
          commit: opts.commit ?? '', sha256: saved.sha256, bytes: Number(saved.stat.size), repo: repoInfo?.worktrees[0] ?? null,
          sourceDir: null, legacy: true, importedFrom: source, note: opts.note ?? '', at: new Date().toISOString() }]);
      } catch (error) {
        if (published && await exists(target) && sameFile(published, await archiveStat(target))) await unlink(target);
        throw error;
      }
      if (opts.move) movedSource = await removeImportedSource(source, verified, target, warnings);
    });
  } finally {
    if (stageDir) {
      await unlink(staged).catch(error => { if (error.code !== 'ENOENT') throw error; });
      await rmdir(stageDir);
    }
  }
  return { archive: target, sha256: verified.sha256, movedSource, warnings };
}

export async function archiveIndexCommand(args) {
  const flag = { type: 'boolean' }, string = { type: 'string' };
  const { values: opts } = parseArgs({ args, options: {
    list: flag, brief: flag, 'count-by-status': flag, entry: { ...string, multiple: true },
    mark: flag, import: flag, move: flag, commit: string, archive: string, status: string,
    attachment: { ...string, multiple: true }, note: string, 'archive-root': string, repo: string, issue: string, topic: string, 'only-status': string,
  } });
  if ([opts.list, opts.mark, opts.import].filter(Boolean).length !== 1) throw new Error('請擇一指定 --list、--mark 或 --import');
  if (!opts.list && (opts.brief || opts.entry !== undefined)) throw new Error('--brief 與 --entry 僅適用於 --list');
  if (!opts.list && opts['count-by-status']) throw new Error('--count-by-status 僅適用於 --list');
  if (!opts.list && opts['only-status'] !== undefined) throw new Error('--only-status 僅適用於 --list');
  if (!opts.mark && (opts.status !== undefined || opts.attachment)) {
    throw new Error('--status 與 --attachment 僅適用於 --mark；清單依狀態篩選請用 --only-status');
  }
  if (!opts.import && (opts.move || opts.commit !== undefined)) throw new Error('--move 與 --commit 僅適用於 --import');
  if (opts.mark && (opts.issue !== undefined || opts.topic !== undefined)) throw new Error('--issue 與 --topic 適用於 --import 或 --list');
  if (opts.list && opts.note !== undefined) throw new Error('--note 適用於 --import 或 --mark');
  if (opts.entry?.some(entry => !entry.trim())) throw new Error('--entry 需要指定非空值');
  for (const key of ['repo', 'archive', 'archive-root', 'issue', 'topic', 'status', 'only-status']) {
    if (opts[key] !== undefined && !opts[key].trim()) throw new Error('--' + key + ' 需要指定非空值');
  }
  if (opts['only-status']) opts['only-status'] = archiveStatus(opts['only-status']);
  if (opts.import && (!opts.archive || !opts.issue || !opts.topic)) throw new Error('--import 需要 --archive、--issue 與 --topic');
  for (const key of ['repo', 'archive', 'archive-root']) {
    if (opts[key]) opts[key] = path.resolve(opts[key].replace(/^~(?=[\\/]|$)/, () => os.homedir()));
  }
  const mark = opts.mark && markOptions(opts);
  const repoInfo = opts.import && opts.repo ? (await import('./archive-store.mjs')).repository(opts.repo) : undefined;
  const root = await indexRoot(opts, repoInfo);
  const index = path.join(root, 'index.jsonl');
  let result;
  if (opts.list) result = await listArchives(index, opts);
  else if (mark) result = await markArchive(index, mark);
  else result = await importArchive(root, index, opts, repoInfo);
  console.log(JSON.stringify({ archiveRoot: root, ...result }));
  return 0;
}
