import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { byteLimit } from './archive-limits.mjs';

const bufferedBlobLimit = 64 * 1024;
const bufferedBatchLimit = 1024 * 1024;
const newline = Buffer.from('\n');

// Verify every path at the recorded revision before requesting any blob contents.
function checkedBlobs(paths, commit, output) {
  const blobs = new Map();
  const names = new Set();
  let offset = 0;
  let logicalBytes = 0;
  for (const [scenarioPath, { blob, name }] of paths) {
    const end = output.indexOf('\n', offset);
    if (end < 0) throw new Error(`無法核對受測 commit ${commit} 的情境版本`);
    const match = /^([0-9a-f]{40}|[0-9a-f]{64}) blob (\d+)$/.exec(output.slice(offset, end));
    if (!match || match[1] !== blob) {
      throw new Error(`情境檔在受測 commit ${commit} 的版本與紀錄不符：${scenarioPath}`);
    }
    const size = Number(match[2]);
    if (!names.has(name)) {
      names.add(name);
      logicalBytes += size;
    }
    if (!Number.isSafeInteger(size) || size > byteLimit || logicalBytes > byteLimit) throw new Error('封存超出還原位元組上限：' + byteLimit);
    blobs.set(blob, size);
    offset = end + 1;
  }
  if (offset !== output.length) throw new Error(`無法核對受測 commit ${commit} 的情境版本`);
  return blobs;
}

async function readInfo(stdout, count, maxBytes) {
  const chunks = [];
  let bytes = 0, lines = 0;
  // The same pipe carries binary frames after the info response has been validated.
  for await (const chunk of stdout.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new Error('Git 情境版本批次回應超出預期');
    chunks.push(chunk);
    for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, i + 1)) lines++;
    if (lines >= count) break;
  }
  return (chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, bytes)).toString('utf8');
}

// Git frames each response as a header, an exact number of binary bytes and a newline.
// Keep one stdout chunk between responses so a large feature never has to fit in memory.
async function stageBatch(stdout, blobs, staging, privateStaging) {
  const stream = stdout[Symbol.asyncIterator]();
  let pending = Buffer.alloc(0);
  let remaining = bufferedBatchLimit;
  async function* take(size) {
    while (size) {
      if (!pending.length) {
        const next = await stream.next();
        if (next.done) throw new Error('Git blob 資料提前結束');
        pending = next.value;
      }
      const bytes = pending.subarray(0, size);
      pending = pending.subarray(bytes.length);
      size -= bytes.length;
      yield bytes;
    }
  }
  async function expect(expected) {
    if (pending.length >= expected.length) {
      if (pending.compare(expected, 0, expected.length, 0, expected.length)) throw new Error('Git blob 批次回應不符');
      pending = pending.subarray(expected.length);
      return;
    }
    let offset = 0;
    for await (const part of take(expected.length)) {
      if (!expected.subarray(offset, offset + part.length).equals(part)) throw new Error('Git blob 批次回應不符');
      offset += part.length;
    }
  }

  const staged = new Map();
  for (const [oid, size] of blobs) {
    await expect(Buffer.from(oid + ' blob ' + size + '\n'));
    const hash = createHash('sha256');
    let source;
    // A caller-owned staging directory must still reject occupied snapshot paths via 'wx'.
    if (privateStaging && size <= bufferedBlobLimit && size <= remaining) {
      // An exact-sized backing store keeps retained memory within the shared budget.
      const data = Buffer.allocUnsafeSlow(size);
      if (pending.length >= size) {
        pending.copy(data, 0, 0, size);
        pending = pending.subarray(size);
      } else {
        let offset = 0;
        for await (const bytes of take(size)) {
          data.set(bytes, offset);
          offset += bytes.length;
        }
      }
      hash.update(data);
      remaining -= size;
      source = { data, mtime: new Date() };
    } else {
      if (typeof staging === 'function') staging = await staging();
      const file = path.join(staging, 'snapshot-' + oid);
      async function* payload() {
        for await (const bytes of take(size)) {
          hash.update(bytes);
          yield bytes;
        }
      }
      if (pending.length >= size) {
        const bytes = pending.subarray(0, size);
        pending = pending.subarray(size);
        hash.update(bytes);
        await writeFile(file, bytes, { flag: 'wx' });
      } else {
        await writeFile(file, payload(), { flag: 'wx' });
      }
      source = { path: file, mtime: (await stat(file)).mtime };
    }
    await expect(newline);
    staged.set(oid, { ...source, size, sha256: hash.digest('hex').toUpperCase() });
  }
  if (pending.length || !(await stream.next()).done) throw new Error('Git blob 批次回應超出預期');
  return staged;
}

async function withCatFile(repo, args, exchange) {
  const child = spawn('git', ['-C', repo, 'cat-file', ...args], {
    env: { ...process.env, LC_ALL: 'C' }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let diagnostic = '';
  child.stderr.setEncoding('utf8').on('data', chunk => {
    if (diagnostic.length < 4096) diagnostic += chunk.slice(0, 4096 - diagnostic.length);
  });
  const closed = once(child, 'close');
  const streams = [];
  function transfer(response, input, end = true) {
    const writing = pipeline([input], child.stdin, { end });
    streams.push(response, writing);
    return Promise.all([response, writing]).then(([result]) => result);
  }
  const work = exchange(child.stdout, transfer);
  try {
    const [staged, [status]] = await Promise.all([work, closed]);
    if (status !== 0) throw new Error('無法取出受測情境的 Git blob');
    return staged;
  } catch (error) {
    // An unsupported option can close the pipes before Git reports its exit status.
    const closing = child.stdout.readableEnded || error.code === 'EPIPE';
    child.stdin.destroy();
    child.stdout.destroy();
    if (!closing) child.kill();
    const [exit] = await Promise.allSettled([closed, work, ...streams]);
    if (args.includes('--batch-command') && !child.stdout.readableDidRead && exit.status === 'fulfilled' && exit.value[0] === 129 &&
        /unknown option [`']batch-command'/.test(diagnostic)) return null;
    throw error;
  }
}

export async function stageSnapshots(repo, commit, snapshots, staging, { privateStaging = false } = {}) {
  // The path components have already been validated. Keep revisions on one protocol line too.
  if (/[\r\n\0]/.test(commit)) throw new Error('受測 commit 含無效字元');
  const paths = new Map();
  for (const snapshot of snapshots) {
    const { scenarioPath, blob } = snapshot;
    if (paths.has(scenarioPath) && paths.get(scenarioPath).blob !== blob) {
      throw new Error(`情境檔在受測 commit ${commit} 的版本與紀錄不符：${scenarioPath}`);
    }
    paths.set(scenarioPath, snapshot);
  }
  if (!paths.size) return new Map();
  const specs = Array.from(paths.keys(), name => commit + ':' + name);
  const maxBytes = specs.reduce((size, spec) => size + Buffer.byteLength(spec) + 101, 0);
  const staged = await withCatFile(repo, ['--batch-command', '--buffer'], async (stdout, transfer) => {
    const input = specs.map(spec => 'info ' + spec).join('\n') + '\nflush\n';
    const output = await transfer(readInfo(stdout, paths.size, maxBytes), input, false);
    const blobs = checkedBlobs(paths, commit, output);
    const requests = [...blobs.keys()].map(oid => 'contents ' + oid).join('\n') + '\nflush\n';
    return transfer(stageBatch(stdout, blobs, staging, privateStaging), requests);
  });
  if (staged) return staged;

  // Older Git releases split metadata and contents across two batch processes.
  const checked = spawnSync('git', ['-C', repo, 'cat-file', '--batch-check'], {
    input: specs.join('\n') + '\n', encoding: 'utf8', windowsHide: true, maxBuffer: maxBytes,
  });
  if (checked.error) throw checked.error;
  if (checked.status !== 0) throw new Error(`無法核對受測 commit ${commit} 的情境版本`);
  const blobs = checkedBlobs(paths, commit, checked.stdout);
  return withCatFile(repo, ['--batch'], (stdout, transfer) =>
    transfer(stageBatch(stdout, blobs, staging, privateStaging), [...blobs.keys()].join('\n') + '\n'));
}
