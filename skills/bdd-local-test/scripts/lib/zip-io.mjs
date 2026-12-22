import fs from 'node:fs';
import zlib from 'node:zlib';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { openReader, openBufferReader, ZipWriter, fallbackCrc32 } from './zip-runtime.mjs';
import { entryLimit, rejectFixtureCache, sequentialReadOptions } from './archive-limits.mjs';

const crc32 = zlib.crc32 ?? fallbackCrc32;

async function* checkedChunks(input, entry) {
  let crc = 0, bytes = 0;
  for await (const chunk of input) {
    bytes += chunk.length;
    if (bytes > entry.uncompressedSize) throw new Error('ZIP entry exceeds its declared size: ' + entry.fileName);
    crc = crc32(chunk, crc);
    yield chunk;
  }
  if (bytes !== entry.uncompressedSize || crc !== entry.crc32) throw new Error('ZIP CRC32 or size mismatch: ' + entry.fileName);
}

export async function openZip(file, { maxEntries = entryLimit, readTimestamps = true } = {}) {
  const inMemory = Buffer.isBuffer(file);
  const zip = inMemory ? await openBufferReader(file, { validateEntrySizes: true, strictFileNames: true })
    : await openReader(file, { autoClose: false, validateEntrySizes: true });
  const entries = [];
  let closed;
  function close() {
    if (!closed) {
      // 記憶體讀取器沒有檔案描述元，不會發出檔案關閉事件。
      closed = inMemory ? Promise.resolve() : once(zip, 'close');
      zip.close();
    }
    return closed;
  }
  try {
    if (zip.entryCount > maxEntries) throw new Error('封存超出 ZIP 項目數上限：' + maxEntries);
    for await (const entry of zip.eachEntry()) {
      const size = entry.uncompressedSize;
      const name = entry.fileName;
      const mode = entry.externalFileAttributes >>> 16;
      const chunks = async () => checkedChunks(await zip.openReadStreamPromise(entry), entry);
      entries.push({
        name, size, crc32: entry.crc32, mtime: readTimestamps ? entry.getLastModDate() : undefined,
        isDirectory: name.endsWith('/') || (mode & 0xf000) === 0x4000 || Boolean(entry.externalFileAttributes & 0x10),
        isSymlink: (mode & 0xf000) === 0xa000 || Boolean(entry.externalFileAttributes & 0x400),
        chunks,
        async open() { return Readable.from(await chunks(), { objectMode: false }); },
      });
    }
    return { entries, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function writeZip(target, entries) {
  const writer = new ZipWriter();
  const file = await fs.promises.open(target, 'wx', 0o600);
  let owned, input, finished;
  try {
    owned = await file.stat({ bigint: true });
    const out = file.createWriteStream();
    writer.on('error', error => writer.outputStream.destroy(error));
    finished = pipeline(writer.outputStream, out);
    let bufferBudget = 1024 * 1024;
    let directDeflates = 4;
    for (const entry of entries) {
      rejectFixtureCache(entry.name);
      if (entry.path) rejectFixtureCache(entry.path);
      // addBuffer avoids the streaming transforms but starts deflate immediately.
      // Bound both queued bytes and simultaneous compressors for in-memory entries.
      if ((entry.compress === false || directDeflates > 0) && Buffer.isBuffer(entry.data) &&
          entry.data.length <= 64 * 1024 && entry.data.length <= bufferBudget) {
        writer.addBuffer(entry.data, entry.name, { compress: entry.compress ?? true, mtime: entry.mtime });
        bufferBudget -= entry.data.length;
        if (entry.compress !== false) directDeflates--;
        continue;
      }
      const stat = entry.data === undefined ? fs.lstatSync(entry.path) : undefined;
      if (stat) {
        if (!stat.isFile() || stat.nlink !== 1) throw new Error('Expected a regular file: ' + entry.path);
        rejectFixtureCache(fs.realpathSync.native(entry.path));
      }
      const options = {
        compress: entry.compress ?? true,
        mtime: entry.mtime ?? stat?.mtime,
        size: stat?.size ?? entry.data.length,
      };
      writer.addReadStreamLazy(entry.name, options, cb => {
        input = stat ? fs.createReadStream(entry.path, sequentialReadOptions(stat.size)) : Readable.from([entry.data]);
        input.on('error', error => writer.emit('error', error));
        cb(null, input);
      });
    }
    writer.end();
    await finished;
  } catch (error) {
    if (finished) {
      input?.destroy();
      writer.emit('error', error);
      await finished.catch(() => {});
    }
    if (!owned) {
      // If the initial stat failed, retry on the still-open descriptor before considering removal.
      try { owned = fs.fstatSync(file.fd, { bigint: true }); } catch { /* ownership unknown */ }
    }
    await file.close();
    const current = owned && fs.lstatSync(target, { throwIfNoEntry: false, bigint: true });
    if (current?.isFile() && current.dev === owned.dev && current.ino === owned.ino) {
      await fs.promises.unlink(target).catch(err => { if (err.code !== 'ENOENT') throw err; });
    }
    throw error;
  }
}
