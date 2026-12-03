import { spawnSync } from 'node:child_process';

const batchBytes = 8 * 1024 * 1024;
// The existing single-blob Git reader accepts up to 64 MiB per Feature.
const maxBlobBytes = 64 * 1024 * 1024;

function* readBatch(repo, entries) {
  const requests = new Map();
  let outputBytes = 0;
  for (const entry of entries) {
    const previous = requests.get(entry.oid);
    if (!previous) {
      requests.set(entry.oid, entry);
      outputBytes += entry.header.length + entry.size + 1;
    } else {
      if (previous.size !== entry.size) throw new Error('Inconsistent Git blob size: ' + entry.oid);
      previous.copies = (previous.copies ?? 1) + 1;
    }
  }
  const result = spawnSync('git', ['-C', repo, '--no-optional-locks', 'cat-file', '--batch'], {
    input: [...requests.keys()].join('\n') + '\n', windowsHide: true,
    maxBuffer: Math.max(outputBytes, 64 * 1024),
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr.toString('utf8').trim() || 'git cat-file --batch failed');

  const output = result.stdout;
  if (output.length !== outputBytes) throw new Error('Unexpected git cat-file batch length');
  let offset = 0;
  for (const request of requests.values()) {
    const { oid, size, header } = request;
    const start = offset + header.length;
    const end = start + size;
    if (output.toString('ascii', offset, start) !== header || output[end] !== 10) {
      throw new Error('Invalid git cat-file batch response for ' + oid);
    }
    request.bytes = output.subarray(start, end);
    offset = end + 1;
  }
  for (const entry of entries) {
    const request = requests.get(entry.oid);
    // Each occurrence must retain independent bytes, even when its consumer mutates the result.
    let bytes = request.bytes;
    if (request.copies > 1) {
      bytes = Buffer.from(bytes);
      request.copies--;
    }
    yield { oid: entry.oid, bytes };
  }
}

// Sizes come from ls-tree -l, so the common path needs one Git process and
// large groups never share an unbounded stdout buffer.
export function* readGitBlobs(repo, entries) {
  let batch = [], budget = 0;
  const queued = new Set();
  for (const { oid, size } of entries) {
    if (!/^(?:[a-f\d]{40}|[a-f\d]{64})$/.test(oid) || !Number.isSafeInteger(size) || size < 0 || size > maxBlobBytes) {
      throw new Error('Invalid or oversized Git blob: ' + oid + ' (' + size + ' bytes)');
    }
    const header = oid + ' blob ' + size + '\n';
    // Count payload bytes once per request, but charge a header for every occurrence
    // to bound the batch's metadata even when an iterable repeats the same blob.
    const overhead = header.length + 1;
    if (batch.length && budget + overhead + (queued.has(oid) ? 0 : size) > batchBytes) {
      yield* readBatch(repo, batch);
      batch = [];
      queued.clear();
      budget = 0;
    }
    budget += overhead;
    if (!queued.has(oid)) {
      queued.add(oid);
      budget += size;
    }
    batch.push({ oid, size, header });
  }
  if (batch.length) yield* readBatch(repo, batch);
}
