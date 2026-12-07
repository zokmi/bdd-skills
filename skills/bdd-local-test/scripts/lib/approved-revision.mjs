import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sequentialReadOptions } from './archive-limits.mjs';
import { git } from './verification-git.mjs';
import { readStatus } from './git-changes.mjs';

export { readStatus };

const changedWhileReading = () => new Error('Checkout changed while capturing the approved revision; retry.');

function workingEntry(row) {
  if (row.startsWith('? ')) return { name: row.slice(2), submodule: false };
  if (row.startsWith('u ')) throw new Error('Resolve the unmerged index before capturing the approved revision.');
  // Ordinary porcelain v2 records include the modes and the HEAD and index blob IDs.
  const match = /^1 \S+ \S+ \d+ \d+ (\d+) [0-9a-f]+ [0-9a-f]+ ([\s\S]+)$/.exec(row);
  if (!match) throw new Error('Unexpected Git status record while capturing the approved revision.');
  return match[1] === '000000' ? null : { name: match[2], submodule: match[1] === '160000' };
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function fileDigest(file, stat, buffers) {
  const hash = createHash('sha256');
  if (stat.isSymbolicLink()) return hash.update('link\0').update(fs.readlinkSync(file, { encoding: 'buffer' })).digest('hex');
  if (!stat.isFile()) throw new Error('Cannot capture a changed directory, embedded repository or special file: ' + file);
  const size = sequentialReadOptions(stat.size)?.highWaterMark ?? 64 * 1024;
  if (!buffers.has(size)) buffers.set(size, Buffer.allocUnsafe(size));
  const buffer = buffers.get(size);
  hash.update((stat.mode & 0o100n) !== 0n ? 'executable\0' : 'file\0');
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(file, flags);
  try {
    if (!sameFile(stat, fs.fstatSync(fd, { bigint: true }))) throw changedWhileReading();
    // A short final read matching the sampled size avoids a second syscall
    // for ordinary small files. Virtual files may report a nominal size;
    // the checkout's final metadata check detects real truncation or replacement.
    const expected = Number(stat.size);
    let total = 0;
    while (true) {
      const length = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!length) break;
      hash.update(buffer.subarray(0, length));
      total += length;
      if (length < buffer.length && total === expected) break;
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function captureCheckout(root, checkouts, files, buffers, hardlinks) {
  const coordinates = git(root, ['rev-parse', '--show-prefix', 'HEAD']).split(/\r?\n/);
  if (coordinates.length !== 3 || coordinates[0] !== '') {
    throw new Error('Approved repo must be the checkout root.');
  }
  const { head, entries } = readStatus(root);
  if (coordinates[1] !== head) throw changedWhileReading();
  const parents = new Set();
  checkouts.set(root, { head, entries, parents });
  if (!entries.length) return { head, dirtySha256: null };
  const hash = createHash('sha256').update('bdd-approved-revision-v1\0');
  for (const row of entries) {
    hash.update(row).update('\0');
    const entry = workingEntry(row);
    if (!entry) continue;
    const file = path.join(root, entry.name);
    const parent = path.dirname(file);
    if (!parents.has(parent)) {
      if (path.relative(parent, fs.realpathSync.native(parent))) throw changedWhileReading();
      parents.add(parent);
    }
    const stat = fs.lstatSync(file, { bigint: true });
    if (entry.submodule) {
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Expected a submodule checkout at ' + file);
      const nested = captureCheckout(file, checkouts, files, buffers, hardlinks);
      hash.update(JSON.stringify(nested)).update('\0');
    } else {
      const { dev, ino, mode, size, mtimeNs, ctimeNs } = stat;
      const version = { dev, ino, mode, size, mtimeNs, ctimeNs };
      files.set(file, version);
      const key = stat.isFile() && stat.nlink > 1n && dev !== 0n && ino !== 0n ? dev + ':' + ino : null;
      const prior = key && hardlinks.get(key);
      let digest = prior && sameFile(prior.version, stat) ? prior.digest : null;
      if (!digest) {
        digest = fileDigest(file, stat, buffers);
        if (key) hardlinks.set(key, { version, digest });
      }
      hash.update(digest).update('\0');
    }
  }
  return { head, dirtySha256: hash.digest('hex') };
}

// Bind both the staged blob IDs and the bytes that the application sees on disk.
// Neither file contents nor the list of dirty paths is included in the plan.
export function captureApprovedRevision(repo) {
  const checkouts = new Map();
  const files = new Map();
  const snapshot = captureCheckout(fs.realpathSync.native(repo), checkouts, files, new Map(), new Map());
  if (snapshot.dirtySha256 === null) return snapshot;
  for (const [root, { head, entries, parents }] of checkouts) {
    const after = readStatus(root);
    if (head !== after.head || entries.length !== after.entries.length ||
        entries.some((row, index) => row !== after.entries[index])) throw changedWhileReading();
    for (const parent of parents) if (path.relative(parent, fs.realpathSync.native(parent))) throw changedWhileReading();
  }
  for (const [file, stat] of files) {
    if (!sameFile(stat, fs.lstatSync(file, { bigint: true }))) throw changedWhileReading();
  }
  return snapshot;
}
