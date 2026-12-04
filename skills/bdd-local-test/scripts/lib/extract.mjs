import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import { openZip } from './zip-io.mjs';
import { hashBytes, hashStream } from './archive-pack.mjs';
import { entryLimit, byteLimit, manifestLimit, safePathComponent, sequentialReadOptions } from './archive-limits.mjs';
import { decodeArchiveText } from './archive-text.mjs';

const pathKey = file => process.platform === 'win32' ? file.toLowerCase() : file;
const alternateSeparator = path.sep === '/' ? '\\' : '/';
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function zipPath(root, name) {
  if (typeof name !== 'string') throw new Error('封存項目缺少路徑');
  const parts = name.replaceAll('\\', '/').split('/');
  for (const part of parts) safePathComponent(part);
  return path.join(root, ...parts);
}

// Consecutive ZIP siblings share a validated directory. No unvalidated component
// is passed to path.join, even if an entry uses a different slash spelling.
function siblingPaths(root) {
  let lastParent, lastDirectory;
  return name => {
    const slash = name.lastIndexOf('/');
    if (slash < 0) return path.join(root, safePathComponent(name));
    const parent = name.slice(0, slash);
    if (parent !== lastParent) {
      lastDirectory = zipPath(root, parent);
      lastParent = parent;
    }
    return path.join(lastDirectory, safePathComponent(name.slice(slash + 1)));
  };
}

function inspect(file, directory, bigint = false) {
  const parent = path.dirname(file);
  if (parent !== file && !inspect(parent, true)) return undefined;
  return inspectEntry(file, directory, bigint);
}

function inspectEntry(file, directory, bigint = false) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false, bigint });
  if (stat?.isSymbolicLink()) throw new Error('解壓路徑含重新解析點：' + file);
  if (stat && !(directory ? stat.isDirectory() : stat.isFile())) {
    throw new Error('解壓路徑與現有檔案或目錄衝突：' + file);
  }
  return stat;
}

async function boundedBytes(entry, sizeError) {
  let data, size = 0;
  for await (const bytes of await (entry.chunks ? entry.chunks() : entry.open())) {
    if (size + bytes.length > entry.size) throw new Error(sizeError);
    if (!bytes.length) continue;
    if (!data) {
      // A complete frame can be decoded in place. For split frames retain just the bounded destination.
      data = bytes.length === entry.size ? bytes : Buffer.allocUnsafeSlow(entry.size);
    }
    if (data !== bytes) data.set(bytes, size);
    size += bytes.length;
  }
  if (size !== entry.size) throw new Error(sizeError);
  return data ?? Buffer.alloc(0);
}

async function readManifest(entry) {
  if (entry.size > manifestLimit) throw new Error('封存 manifest 超出 8 MiB 上限');
  return JSON.parse(decodeArchiveText(await boundedBytes(entry, '封存 manifest 實際大小與宣告不符')));
}

export async function planArchiveInventory(entries, destination, {
  evidenceZip = false, maxEntries = entryLimit, maxOutputBytes = byteLimit, includeFileRecords = false, onFileRecord,
} = {}) {
  destination = path.resolve(destination);
  if (entries.length > maxEntries) throw new Error('封存超出 ZIP 項目數上限：' + maxEntries);
  const files = new Map();
  const directories = new Set();
  const entryPath = siblingPaths(destination);
  let remaining = maxOutputBytes;
  function reserveBytes(size) {
    remaining -= size;
    if (remaining < 0) throw new Error('封存超出還原位元組上限：' + maxOutputBytes);
  }
  let header, headerKey, folder = null, manifest = null, verifiedFiles = 0;
  for (const entry of entries) {
    if (entry.isSymlink) throw new Error('封存項目不可為連結：' + entry.name);
    const normalized = entry.name.replaceAll('\\', '/');
    const name = entry.isDirectory ? normalized.replace(/\/$/, '') : normalized;
    let outputName = name;
    if (evidenceZip) {
      const hasPrefix = /^evidence\//i.test(normalized);
      outputName = hasPrefix ? 'evidence' + name.slice('evidence'.length) : 'evidence/' + name;
    }
    const file = entryPath(outputName);
    if (entry.isDirectory) {
      directories.add(pathKey(file));
      continue;
    }
    if (!evidenceZip && /^[^/]+\/bdd-manifest\.json$/i.test(name)) {
      if (header) throw new Error('封存含多個 manifest');
      header = entry;
      headerKey = pathKey(file);
      continue;
    }
    const key = pathKey(file);
    if (files.has(key)) throw new Error('封存路徑重複：' + name);
    reserveBytes(entry.size);
    files.set(key, { file, entry, size: entry.size, mtime: entry.mtime });
  }
  if (header) {
    manifest = await readManifest(header);
    const prefix = header.name.replaceAll('\\', '/').split('/')[0];
    if (typeof manifest?.topic !== 'string' || /[/\\]/.test(manifest.topic) ||
        (manifest.topic !== prefix && manifest.legacy !== true)) throw new Error('封存 manifest 的 topic 無效');
    zipPath(destination, manifest.topic);
    folder = zipPath(destination, prefix);
    for (const field of ['aliases', 'files']) {
      if (manifest[field] != null && !isObject(manifest[field])) throw new Error('封存 manifest 的 ' + field + ' 無效');
    }
    const folderPrefix = folder + path.sep;
    const aliasPath = siblingPaths(folder);
    let previousSource, previousOriginal;
    for (const name of Object.keys(manifest.aliases ?? {})) {
      const source = manifest.aliases[name];
      const file = aliasPath(name.replaceAll('\\', '/'));
      const key = pathKey(file);
      let original = source === previousSource ? previousOriginal : undefined;
      if (!original) {
        if (typeof source === 'string') original = files.get(pathKey(folderPrefix + source.replaceAll(alternateSeparator, path.sep)));
        if (!original) zipPath(folder, source); // Keep diagnostics for invalid components and types.
      }
      if (files.has(key) || !original?.entry || key === headerKey) {
        throw new Error('封存 manifest 的 alias 無效：' + name);
      }
      if (files.size >= maxEntries) throw new Error('封存超出還原檔案數上限：' + maxEntries);
      reserveBytes(original.size);
      files.set(key, { file, original, size: original.size, mtime: original.mtime });
      previousSource = source;
      previousOriginal = original;
    }
    let lastDigest, normalizedDigest;
    for (const name of Object.keys(manifest.files ?? {})) {
      const record = manifest.files[name];
      // Lookup only: every stored key has already passed zipPath, including aliases.
      // No normalization here may collapse an unsafe "..", "." or empty component.
      const item = files.get(pathKey(folderPrefix + name.replaceAll(alternateSeparator, path.sep)));
      if (!item) {
        zipPath(folder, name);
        throw new Error('還原後缺少檔案：' + name);
      }
      if (item.expectedHash) throw new Error('封存 manifest 的檔案路徑重複：' + name);
      const digest = record?.sha256;
      if (typeof digest !== 'string') throw new Error('封存 SHA-256 無效：' + name);
      if (Object.hasOwn(record, 'size') && record.size !== item.size) throw new Error('封存 manifest 的檔案大小不符：' + name);
      if (digest !== lastDigest) {
        if (!/^[a-f0-9]{64}$/i.test(digest)) throw new Error('封存 SHA-256 無效：' + name);
        normalizedDigest = digest.toUpperCase();
        lastDigest = digest;
      }
      item.expectedHash = normalizedDigest;
      if (includeFileRecords) item.record = record;
      onFileRecord?.(name, record);
      verifiedFiles++;
    }
    if (manifest.schema === 2 && verifiedFiles !== files.size) {
      throw new Error('封存 manifest 沒有列出所有還原檔案的 SHA-256');
    }
  }
  const checkedParents = new Set();
  const rootKey = pathKey(destination);
  let previousParent;
  function checkParents(parent) {
    if (parent === previousParent) return;
    previousParent = parent;
    for (let dir = parent; ; dir = path.dirname(dir)) {
      const key = pathKey(dir);
      if (key === rootKey || checkedParents.has(key)) break;
      if (files.has(key) || key === headerKey) throw new Error('封存檔案與目錄路徑衝突：' + dir);
      // Always cache direct parents for siblings. Bound extra keys for deep ZIP names.
      if (dir === parent || checkedParents.size < files.size) checkedParents.add(key);
    }
  }
  for (const item of files.values()) {
    checkParents(path.dirname(item.file));
    if (item.original && item.expectedHash) {
      const source = item.original;
      const expected = source.expectedHash ?? source.aliasHash;
      if (expected && item.expectedHash !== expected) throw new Error('還原後內容不符（alias SHA-256）：' + item.file);
      source.aliasHash = item.expectedHash;
    }
  }
  for (const dir of directories) {
    if (files.has(dir) || dir === headerKey) throw new Error('封存檔案與目錄路徑衝突：' + dir);
    checkParents(path.dirname(dir));
  }
  if (header) checkParents(path.dirname(headerKey));
  return { files, manifest, folder, verifiedFiles };
}

export async function stageEntry(entry, file, stagedFiles, mtime) {
  const bytes = entry.size <= 64 * 1024 ? await boundedBytes(entry, 'ZIP entry size mismatch: ' + entry.name) : null;
  if (bytes && !stagedFiles) {
    await fs.promises.writeFile(file, bytes, { flag: 'wx' });
    return hashBytes(bytes);
  }
  return writeStaged(entry, file, stagedFiles, mtime, bytes);
}

async function writeStaged(entry, file, stagedFiles, mtime, bytes, verifiedHash) {
  const handle = await fs.promises.open(file, 'wx');
  let openedInput = false;
  try {
    let hash;
    if (bytes) {
      await fs.promises.writeFile(handle, bytes);
      hash = verifiedHash ?? hashBytes(bytes);
    } else {
      const digest = createHash('sha256');
      const hashAndForward = new Transform({
        transform(chunk, encoding, done) {
          digest.update(chunk);
          done(null, chunk);
        },
      });
      // The pipeline may destroy its stream on error. The caller of open owns the
      // descriptor until it has recorded which inode received even partial bytes.
      const output = fs.createWriteStream(file, {
        fd: handle.fd, ...sequentialReadOptions(entry.size),
        fs: { write: fs.write, writev: fs.writev, close: (_fd, done) => done(null) },
      });
      await pipeline(async function* () {
        const input = await entry.open();
        openedInput = true;
        yield* input;
      }, hashAndForward, output);
      hash = digest.digest('hex').toUpperCase();
    }
    if (mtime) fs.futimesSync(handle.fd, mtime, mtime);
    return hash;
  } finally {
    try {
      if (stagedFiles) stagedFiles.set(file, fs.fstatSync(handle.fd, { bigint: true }));
      else if (!openedInput) {
        const created = fs.fstatSync(handle.fd, { bigint: true });
        const current = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
        if (sameStagedFile(created, current)) fs.unlinkSync(file);
      }
    } finally { await handle.close(); }
  }
}

async function identicalExisting(item, stat = inspect(item.file, false)) {
  if (!stat) return null;
  if (stat.size === item.size && (item.size === 0 ||
      await hashStream(fs.createReadStream(item.file, sequentialReadOptions(stat.size))) === item.hash)) return stat;
  throw new Error('目的地已有同名但內容不同的檔案，不覆蓋：' + item.file);
}

function sameFileVersion(a, b) {
  return b && a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function sameNode(a, b) {
  return a && b && a.dev === b.dev && a.ino === b.ino;
}

function sameStagedFile(staged, current) {
  return sameNode(staged, current) && staged.size === current.size && staged.ctimeNs === current.ctimeNs &&
    staged.mtimeNs === current.mtimeNs;
}

function removeEmpty(dir) {
  try { fs.rmdirSync(dir); }
  catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; }
}

function ensureDirectory(dir, created) {
  const parent = path.dirname(dir);
  if (parent !== dir) ensureDirectory(parent, created);
  if (inspectEntry(dir, true)) return;
  try {
    fs.mkdirSync(dir);
  } catch (error) {
    if (error.code !== 'EEXIST' || !inspect(dir, true)) throw error;
    return;
  }
  // Creating a directory can race with replacement of the directory or an ancestor.
  created.push({ dir, stat: inspect(dir, true, true) });
}

async function publishFile(item, staged) {
  const current = fs.lstatSync(item.staged, { bigint: true });
  if (!sameStagedFile(staged, current)) throw new Error('解壓暫存檔已變動：' + item.staged);
  try {
    // link() is an atomic, no-overwrite publication on the same filesystem.
    fs.linkSync(item.staged, item.file);
  } catch (error) {
    if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EMLINK', 'ENOSYS'].includes(error.code)) throw error;
    const { copyVerifiedFile } = await import('./archive-store.mjs');
    inspect(path.dirname(item.file), true);
    return copyVerifiedFile(item.staged, item.file, { version: staged, sha256: item.hash }, item.mtime);
  }
  const saved = fs.lstatSync(item.file, { bigint: true });
  if (!sameNode(staged, saved)) throw new Error('發布期間還原檔已變動：' + item.file);
  // The user may edit a file as soon as the link becomes visible. Do not roll back that edit.
  return staged.size === saved.size && staged.mtimeNs === saved.mtimeNs ? saved : null;
}

export async function expandArchive({
  archive, to, evidenceZip = false, maxEntries = entryLimit, maxOutputBytes = byteLimit, summaryOnly = false, includeHashes = true,
}) {
  if (!archive || !to) throw new Error('請指定 --archive 與 --to');
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > entryLimit ||
      !Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1 || maxOutputBytes > byteLimit) {
    throw new Error('解壓限制無效');
  }
  const archivePath = path.resolve(archive);
  const destination = path.resolve(to);
  const destinationExists = Boolean(inspect(destination, true));
  const zip = await openZip(archivePath, { maxEntries });
  let staging, stagingStat;
  const stagedFiles = new Map();
  const createdDirs = [];
  const published = [];
  let complete = false;
  try {
    const { files, manifest, folder, verifiedFiles } = await planArchiveInventory(zip.entries, destination, {
      evidenceZip, maxEntries, maxOutputBytes,
    });
    function scanDestinations(afterStaging) {
      let lastParent, parentExists;
      for (const item of files.values()) {
        const payload = item.original ?? item;
        if (!afterStaging && payload.needsStaging) continue;
        const parent = path.dirname(item.file);
        // Scope this cache to the synchronous prescan. Publication rechecks the full path.
        if (parent !== lastParent) {
          parentExists = inspect(parent, true);
          lastParent = parent;
        }
        const stat = parentExists && inspectEntry(item.file, false);
        if (stat && stat.size !== item.size) throw new Error('目的地已有同名但內容不同的檔案，不覆蓋：' + item.file);
        if (afterStaging) item.existing = stat;
        else if (!stat) payload.needsStaging = true;
      }
    }
    if (destinationExists) scanDestinations(false);
    ensureDirectory(destination, createdDirs);
    let index = 0, written = 0, restoredAliases = 0, skippedIdentical = 0;
    function stagedPath() {
      if (!staging) {
        inspect(destination, true);
        staging = fs.mkdtempSync(path.join(destination, '.bdd-extract-'));
        stagingStat = fs.lstatSync(staging, { bigint: true });
        if (!stagingStat.isDirectory()) throw new Error('解壓暫存目錄已變動：' + staging);
      }
      return path.join(staging, String(index++));
    }
    function openStagedSource(file, size) {
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        if (!sameStagedFile(stagedFiles.get(file), fs.fstatSync(fd, { bigint: true }))) {
          throw new Error('解壓暫存檔已變動：' + file);
        }
        return fs.createReadStream(file, { fd, ...sequentialReadOptions(size), ...(size && { end: size - 1 }) });
      } catch (error) {
        fs.closeSync(fd);
        throw error;
      }
    }
    let cachedSource, cachedBytes;
    async function readAliasBytes(entry, expectedHash) {
      const bytes = await boundedBytes(entry, '解壓暫存檔大小已變動：' + entry.name);
      if (hashBytes(bytes) !== expectedHash) throw new Error('還原後內容不符：' + entry.name);
      return bytes;
    }
    async function prepareMissing(item, privateSource) {
      if (item.staged) return;
      item.staged = stagedPath();
      // Before publication, aliases can reuse the decoded source but own their new files.
      const entry = privateSource
        ? { name: item.file, size: item.size, open: () => openStagedSource(privateSource, item.size) }
        : (item.original ?? item).entry;
      let hash;
      if (privateSource && item.size <= 4 * 1024 * 1024) {
        // Only the most recent source stays cached. Concurrent aliases share its verified bytes.
        if (privateSource !== cachedSource) {
          cachedSource = privateSource;
          cachedBytes = readAliasBytes(entry, item.hash);
        }
        hash = await writeStaged(entry, item.staged, stagedFiles, item.mtime, await cachedBytes, item.hash);
      } else {
        hash = await stageEntry(entry, item.staged, stagedFiles, item.mtime);
      }
      if (item.hash !== undefined && hash !== item.hash) throw new Error('還原後內容不符：' + item.file);
      item.hash = hash;
    }
    async function prepare(item) {
      if (item.original) item.hash = item.original.hash;
      else if (!destinationExists || item.needsStaging) {
        await prepareMissing(item);
      } else {
        item.hash = await hashStream(await item.entry.chunks());
      }
      if (item.expectedHash && item.hash !== item.expectedHash) throw new Error('還原後內容不符：' + item.file);
      if (destinationExists) item.existing = await identicalExisting(item);
      if (!item.existing) await prepareMissing(item, item.original?.staged);
    }
    const batch = [];
    async function drain() {
      const results = await Promise.allSettled(batch.map(prepare));
      batch.length = 0;
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    }
    let preparingAliases = false;
    for (const item of files.values()) {
      if (item.original && !preparingAliases) {
        // Finish every physical entry before aliases start reading their sources.
        if (batch.length) await drain();
        preparingAliases = true;
      }
      batch.push(item);
      if (batch.length === 4) await drain();
    }
    if (batch.length) await drain();
    cachedBytes = undefined;
    if (!destinationExists) {
      // The destination was absent at preflight. Check for competing files in one
      // synchronous pass before publishing anything; only hash names that now exist.
      scanDestinations(true);
      for (const item of files.values()) if (item.existing) await identicalExisting(item, item.existing);
    }
    for (const item of files.values()) {
      if (item.existing) {
        const current = inspect(item.file, false);
        if (sameFileVersion(item.existing, current) || (current && await identicalExisting(item, current))) {
          skippedIdentical++;
          continue;
        }
        // A staged source may already be linked to an editable published file. Reopen
        // the ZIP when a previously verified destination disappears during publication.
        await prepareMissing(item);
      }
      ensureDirectory(path.dirname(item.file), createdDirs);
      inspectEntry(item.file, false);
      let stat;
      try { stat = await publishFile(item, stagedFiles.get(item.staged)); }
      catch (error) {
        if (error.code === 'EEXIST' && await identicalExisting(item)) { skippedIdentical++; continue; }
        throw error;
      }
      published.push({ file: item.file, stat });
      if (item.original) restoredAliases++; else written++;
    }
    complete = true;
    const summary = {
      archive: archivePath, destination, folder, hasManifest: manifest !== null,
      written, restoredAliases, skippedIdentical, verifiedFiles,
    };
    if (summaryOnly) return summary;
    let hashes;
    if (includeHashes) {
      hashes = {};
      for (const item of files.values()) hashes[item.file] = item.hash;
    }
    return {
      ...summary, manifest, ...(includeHashes && { hashes }),
      writtenPaths: published.map(p => p.file),
    };
  } finally {
    try {
      if (!complete) {
        for (const { file, stat } of published.reverse()) {
          if (!stat) continue;
          inspect(path.dirname(file), true);
          const now = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
          if (sameNode(stat, now) && stat.size === now.size && stat.mtimeNs === now.mtimeNs && stat.ctimeNs === now.ctimeNs) fs.unlinkSync(file);
        }
      }
    } finally {
      try {
        if (staging && inspect(path.dirname(staging), true) &&
            sameNode(stagingStat, fs.lstatSync(staging, { throwIfNoEntry: false, bigint: true }))) {
          for (const [file, owned] of stagedFiles) {
            const now = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
            if (sameNode(owned, now) && (now.nlink > 1n || (owned.size === now.size && owned.mtimeNs === now.mtimeNs))) fs.unlinkSync(file);
          }
          removeEmpty(staging);
        }
        if (!complete) {
          for (const { dir, stat } of createdDirs.reverse()) {
            if (inspect(path.dirname(dir), true) && sameNode(stat, fs.lstatSync(dir, { throwIfNoEntry: false, bigint: true }))) removeEmpty(dir);
          }
        }
      } finally { await zip.close(); }
    }
  }
}

export async function extractCommand(args) {
  const { values } = parseArgs({ args, options: { archive: { type: 'string' }, to: { type: 'string' } } });
  const summary = await expandArchive({ ...values, summaryOnly: true });
  console.log(JSON.stringify(summary));
  return 0;
}
