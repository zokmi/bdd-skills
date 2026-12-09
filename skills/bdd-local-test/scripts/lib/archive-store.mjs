import { closeSync, constants, createReadStream, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { link, lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { appendIndexEvents, previousArchives, withIndexLock } from './archive-index.mjs';
import { git, hashBytes, hashStream } from './archive-pack.mjs';
import { byteLimit, entryLimit, manifestLimit, safePathComponent, sequentialReadOptions } from './archive-limits.mjs';
import { loadBddOutputConfig } from './bdd-output-config.mjs';

async function statIfPresent(file, options) {
  try { return await lstat(file, options); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

function gitOutput(dir, args) {
  const result = git(dir, args);
  if (result.status === 0 && !result.error) return result.stdout;
  const command = 'git ' + args.join(' ');
  if (result.error) throw new Error(`${command}（${dir}）：${result.error.message}`, { cause: result.error });
  const reason = result.signal ? 'signal ' + result.signal : 'exit ' + result.status;
  const detail = result.stderr?.trim().slice(0, 512);
  throw new Error(`${command}（${dir}，${reason}）${detail ? '：' + detail : ''}`);
}

export function repository(source) {
  let dir = path.resolve(source);
  while (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`找不到存在的上層目錄：${source}`);
    dir = parent;
  }
  const top = gitOutput(dir, ['rev-parse', '--show-toplevel']);
  const list = gitOutput(dir, ['worktree', 'list', '--porcelain', '-z']);
  const worktrees = [];
  for (let start = 0; start < list.length;) {
    const end = list.indexOf('\0', start);
    if (list.startsWith('worktree ', start)) worktrees.push(path.resolve(list.slice(start + 9, end < 0 ? undefined : end)));
    if (end < 0) break;
    start = end + 1;
  }
  if (!worktrees.length) throw new Error(`git worktree list 沒有回傳工作樹：${dir}`);
  return { repo: path.resolve(gitPathLine(top)), worktrees };
}

// The final newline belongs to Git. On POSIX even a trailing CR can be part of the directory name.
const gitPathLine = value => value.replace(process.platform === 'win32' ? /\r?\n$/ : /\n$/, '');
function contains(tree, target) {
  const relative = path.relative(tree, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

export async function outsideWorktrees(target, worktrees, warnings, probes) {
  const conflict = tree => new Error(`封存位置不可在受測 repo 的 worktree 內（${tree}）：${target}`);
  for (const tree of worktrees) if (contains(tree, target)) throw conflict(tree);
  let ancestor = target;
  let ancestorStat;
  while (!(ancestorStat = await statIfPresent(ancestor))) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) throw new Error(`找不到存在的上層目錄：${target}`);
    ancestor = parent;
  }
  const resolved = await realpath(ancestor);
  const physical = path.resolve(resolved, path.relative(ancestor, target));
  for (const tree of worktrees) {
    let ref;
    try { ref = await realpath(tree); }
    catch (error) {
      // Missing worktrees keep their lexical boundary; a dangling link must still fail.
      if (error.code !== 'ENOENT' || await statIfPresent(tree)) throw error;
      ref = tree;
    }
    if ((ref !== tree || physical !== target) && contains(ref, physical)) throw conflict(tree);
  }
  if (!warnings) return physical;
  const probe = ancestorStat.isDirectory() ? ancestor : path.dirname(ancestor);
  // A junction can give the same Git working directory spelling a different physical location.
  const physicalProbe = probe === ancestor ? resolved : await realpath(probe);
  const previous = probes?.get(probe);
  const other = previous?.physical === physicalProbe ? previous.result : git(probe, ['rev-parse', '--show-toplevel']);
  if (!other.error && !other.signal) probes?.set(probe, { physical: physicalProbe, result: other });
  if (other.status === 0 && git(probe, ['check-ignore', '-q', '--', physical]).status !== 0) {
    const warning = `封存位置位於另一個 git 工作區 ${gitPathLine(other.stdout)}，且未被忽略`;
    if (!warnings.includes(warning)) warnings.push(warning);
  }
  return physical;
}

export function checkReservedArchiveTarget(base, file) {
  const relative = path.relative(base, file);
  const first = relative.split(path.sep, 1)[0];
  const name = process.platform === 'win32' ? first.toLowerCase() : first;
  if (!relative || name === 'index.jsonl' || name === 'index.jsonl.lock') {
    throw new Error('封存目的地不可與索引檔、鎖或封存根目錄衝突');
  }
}

export async function checkArchiveLocations(root, target, worktrees, warnings) {
  checkReservedArchiveTarget(root, target);
  const probes = new Map();
  const physicalRoot = await outsideWorktrees(root, worktrees, warnings, probes);
  const physicalTarget = await outsideWorktrees(target, worktrees, warnings, probes);
  if (root !== physicalRoot || target !== physicalTarget) checkReservedArchiveTarget(physicalRoot, physicalTarget);
}

export function resolveArchiveRoot({ archiveRoot, outputDir, worktrees, settings }) {
  if (!settings && !archiveRoot && !process.env.BDD_ARCHIVE_ROOT) {
    settings = loadBddOutputConfig(outputDir, worktrees[0]);
  }
  let rootSource = 'parameter', value = archiveRoot;
  if (!value) { rootSource = 'env:BDD_ARCHIVE_ROOT'; value = process.env.BDD_ARCHIVE_ROOT; }
  if (!value && settings?.config.archiveRoot) { rootSource = 'config:' + settings.file; value = settings.config.archiveRoot; }
  if (!value) { rootSource = 'default'; value = path.join(os.homedir(), 'bdd-archives', path.basename(worktrees[0])); }
  const expanded = value.replace(/^~(?=[\\/]|$)/, () => os.homedir());
  if (!path.isAbsolute(expanded) || (process.platform === 'win32' && !/^(?:[a-z]:[\\/]|[\\/]{2})/i.test(expanded))) {
    throw new Error(`封存位置必須是絕對路徑（來源 ${rootSource}）：${value}`);
  }
  return { root: path.resolve(expanded), rootSource };
}

export async function archiveLocation({ options, settings, worktrees, topic, commit, issue, warnings }) {
  const { root, rootSource } = resolveArchiveRoot({ archiveRoot: options['archive-root'], worktrees, settings });
  const date = new Date();
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  const stamp = local.toISOString().slice(0, 19).replace(/[-:]/g, '');
  const target = options.destination ? path.resolve(options.destination) :
    path.join(root, safePathComponent(issue || '_unnumbered'), topic + '-' + safePathComponent(commit.slice(0, 7)) + '-' + stamp + '.zip');
  const index = path.join(root, 'index.jsonl');
  await checkArchiveLocations(root, target, worktrees, warnings);
  if (await statIfPresent(target)) throw new Error(`封存檔已存在，請使用新檔名：${target}`);
  return { root, rootSource, target, index };
}

function sameArchive(version, current, checkChangeTime = true) {
  return current?.isFile() && version.dev === current.dev && version.ino === current.ino &&
    version.size === current.size && version.mtimeNs === current.mtimeNs &&
    (!checkChangeTime || version.ctimeNs === current.ctimeNs);
}

async function unlinkOwned(file, version, checkChangeTime = true) {
  if (sameArchive(version, await statIfPresent(file, { bigint: true }), checkChangeTime)) {
    await unlink(file).catch(err => { if (err.code !== 'ENOENT') throw err; });
  }
}

async function publishFile(temporary, target, verified) {
  if (!sameArchive(verified.version, await statIfPresent(temporary, { bigint: true }))) {
    throw new Error('發布前封存檔已變動：' + temporary);
  }
  try {
    await link(temporary, target);
  } catch (err) {
    if (err.code === 'EEXIST') throw new Error(`封存檔已存在：${target}`);
    if (!['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EXDEV', 'EMLINK', 'ENOSYS'].includes(err.code)) throw err;
    return copyVerifiedFile(temporary, target, verified);
  }
  const saved = await lstat(target, { bigint: true });
  // Creating our hard link changes ctime on POSIX.
  if (!sameArchive(verified.version, saved, false)) throw new Error('發布期間封存檔已變動：' + target);
  return saved;
}

const smallCopyLimit = 256 * 1024;

function readCopyBytes(fd, size) {
  const bytes = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < size) {
    const count = readSync(fd, bytes, offset, size - offset, offset);
    if (!count) break;
    offset += count;
  }
  return bytes.subarray(0, offset);
}

async function writeVerifiedSource(temporary, version, output) {
  const fd = openSync(temporary, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let stream;
  try {
    if (!sameArchive(version, fstatSync(fd, { bigint: true }))) throw new Error('發布前封存檔已變動：' + temporary);
    const size = Number(version.size);
    if (size <= smallCopyLimit) {
      const bytes = readCopyBytes(fd, size);
      if (bytes.length !== size || !sameArchive(version, fstatSync(fd, { bigint: true }))) {
        throw new Error('發布期間封存檔已變動：' + temporary);
      }
      await output.writeFile(bytes);
    } else {
      // At most one extra byte can enter the copy if the verified source grows.
      stream = createReadStream(temporary, { fd, end: size, ...sequentialReadOptions(size) });
      await output.writeFile(stream);
    }
  } finally {
    if (stream) stream.destroy();
    else closeSync(fd);
  }
}

function copiedHash(target, fd, size) {
  if (size <= smallCopyLimit) return hashBytes(readCopyBytes(fd, size));
  return hashStream(createReadStream(target, { ...sequentialReadOptions(size), fd, autoClose: false, start: 0, end: size - 1 }));
}

export async function copyVerifiedFile(temporary, target, verified, mtime) {
  const output = await open(target, 'wx+', Number(verified.version.mode & 0o777n));
  const size = Number(verified.version.size);
  let written, stamped = false;
  try {
    await writeVerifiedSource(temporary, verified.version, output);
    written = fstatSync(output.fd, { bigint: true });
    if (written.size !== verified.version.size) throw new Error('發布副本 SHA-256 不符：' + target);
    if (mtime) {
      // Stamp the owned descriptor before verifying the final data and path version.
      await output.utimes(mtime, mtime);
      stamped = true;
      written = fstatSync(output.fd, { bigint: true });
    }
    await output.sync();
    if (written.size !== verified.version.size || await copiedHash(target, output.fd, size) !== verified.sha256) {
      throw new Error('發布副本 SHA-256 不符：' + target);
    }
    if (!sameArchive(written, await statIfPresent(target, { bigint: true }))) throw new Error('發布期間封存檔已變動：' + target);
    return written;
  } catch (error) {
    if (stamped) {
      // A concurrent edit could have completed while the timestamp was being set.
      const actual = fstatSync(output.fd, { bigint: true });
      if (actual.size === verified.version.size && await copiedHash(target, output.fd, size) === verified.sha256) {
        await unlinkOwned(target, actual);
      }
    } else if (written) await unlinkOwned(target, written);
    else {
      // writeFile may fail after writing some bytes. Only remove a verified prefix of our staged ZIP.
      const partial = await output.stat({ bigint: true });
      if (partial.size === 0n) await unlinkOwned(target, partial);
      else if (partial.size <= verified.version.size && sameArchive(verified.version, await statIfPresent(temporary, { bigint: true }))) {
        const range = { ...sequentialReadOptions(partial.size), start: 0, end: Number(partial.size) - 1 };
        const original = await hashStream(createReadStream(temporary, range));
        const actual = await hashStream(createReadStream(target, { ...range, fd: output.fd, autoClose: false }));
        if (original === actual) await unlinkOwned(target, partial);
      }
    }
    throw error;
  } finally { await output.close(); }
}

async function publish(temporary, location, created, verified) {
  const { index, target } = location;
  return withIndexLock(index, async stat => {
    const previous = await previousArchives(index, stat, created);
    const saved = await publishFile(temporary, target, verified);
    try {
      const events = [created, ...previous.map(archive => ({ event: 'status', archive, status: 'superseded', by: target, at: created.at }))];
      await appendIndexEvents(index, stat, events);
    } catch (err) {
      await unlinkOwned(target, saved);
      throw err;
    }
    return previous;
  });
}

async function buildVerifiedArchive(temporary, plan, manifest) {
  if (plan.stored.length + 1 > entryLimit) throw new Error('封存超出還原項目數上限：' + entryLimit);
  let count = 0, sourceBytes = 0;
  for (const name in plan.files) {
    if (!Object.hasOwn(plan.files, name)) continue;
    if (++count > entryLimit) throw new Error('封存超出還原項目數上限：' + entryLimit);
    sourceBytes += plan.files[name].size;
    if (sourceBytes > byteLimit) throw new Error('封存超出還原位元組上限：' + byteLimit);
  }
  const prefix = manifest.topic + '/';
  // Each UTF-16 code unit occupies one to three UTF-8 bytes. Only measure ambiguous sizes.
  function tooLarge(text) {
    return text.length > manifestLimit || (text.length * 3 > manifestLimit && Buffer.byteLength(text) > manifestLimit);
  }
  let text = JSON.stringify(manifest, null, 2);
  if (tooLarge(text)) {
    text = JSON.stringify(manifest);
    if (tooLarge(text)) throw new Error('封存 manifest 超出 8 MiB 上限');
  }
  const data = Buffer.from(text);
  const { openZip, writeZip } = await import('./zip-io.mjs');
  const metadata = { name: prefix + 'bdd-manifest.json', data, size: data.length };
  const expected = new Map();
  for (const entry of plan.stored) {
    const name = prefix + entry.name;
    if (name === metadata.name || expected.has(name)) throw new Error(`封存內容不符：${name}`);
    expected.set(name, { ...entry, name,
      compress: !/\.(png|jpe?g|webp|gif|avif|zip|gz|7z|br|bz2|xz|zst|woff2|mp4|webm|mp3|aac|flac|opus|pdf)$/i.test(entry.name) });
  }
  expected.set(metadata.name, metadata);
  await writeZip(temporary, expected.values());
  const before = await lstat(temporary, { bigint: true });
  try {
    const zip = await openZip(temporary, { readTimestamps: false });
    try {
      async function verify(entry) {
        const record = expected.get(entry.name);
        if (!record || entry.isDirectory || record.size !== entry.size) {
          throw new Error(`封存內容不符：${entry.name}`);
        }
        expected.delete(entry.name); // Reserve this name before starting its asynchronous read.
        const input = await entry.chunks();
        if (record === metadata) {
          let offset = 0;
          for await (const chunk of input) {
            if (!data.subarray(offset, offset + chunk.length).equals(chunk)) throw new Error(`封存內容不符：${entry.name}`);
            offset += chunk.length;
          }
          if (offset !== data.length) throw new Error(`封存內容不符：${entry.name}`);
        } else if (await hashStream(input) !== record.sha256) throw new Error(`封存內容不符：${entry.name}`);
      }
      for (let start = 0; start < zip.entries.length; start += 4) {
        const batch = await Promise.allSettled(zip.entries.slice(start, start + 4).map(verify));
        for (const result of batch) if (result.status === 'rejected') throw result.reason;
      }
      if (expected.size) throw new Error(`封存缺少檔案：${expected.keys().next().value}`);
    } finally { await zip.close(); }
    const sha256 = await hashStream(createReadStream(temporary, sequentialReadOptions(before.size)));
    const after = await lstat(temporary, { bigint: true });
    if (!sameArchive(before, after)) throw new Error('核對期間封存檔已變動');
    return { sha256, sizeBytes: Number(after.size), version: after, sourceBytes };
  } catch (error) {
    await unlinkOwned(temporary, before);
    throw error;
  }
}

export async function writeVerifiedArchive(temporary, plan, manifest) {
  const { sha256, sizeBytes } = await buildVerifiedArchive(temporary, plan, manifest);
  return { sha256, sizeBytes };
}

export async function storeArchive(location, plan, manifest, event) {
  const dir = path.dirname(location.target);
  await mkdir(dir, { recursive: true });
  const temporary = path.join(dir, '.bdd-' + randomUUID() + '.zip.tmp');
  const verified = await buildVerifiedArchive(temporary, plan, manifest);
  const { sha256, sizeBytes, sourceBytes } = verified;
  try {
    const superseded = await publish(temporary, location, { ...event, sha256, bytes: sizeBytes }, verified);
    return { sha256, sizeBytes, superseded, sourceBytes };
  } finally {
    await unlinkOwned(temporary, verified.version, false);
  }
}
