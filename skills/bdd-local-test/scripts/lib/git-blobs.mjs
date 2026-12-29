import { spawnSync } from 'node:child_process';
import { childEnvironment } from './child-environment.mjs';

const batchBytes = 8 * 1024 * 1024;
// The existing single-blob Git reader accepts up to 64 MiB per Feature.
const maxBlobBytes = 64 * 1024 * 1024;

/** 核對 Git 歷史內容時不交付工作端的任何批次權杖。 */
function catFile(repo, args, options) {
  const result = spawnSync('git', ['-C', repo, '--no-optional-locks', '-c', 'core.quotepath=false', 'cat-file', ...args], {
    windowsHide: true, ...options, env: childEnvironment(),
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr.toString('utf8').trim() || 'git cat-file ' + args[0] + ' failed');
  return result.stdout;
}

export function readGitBlob(repo, revisionPath) {
  return catFile(repo, ['blob', revisionPath], { maxBuffer: maxBlobBytes });
}

function* readBatch(repo, entries, requests, outputBytes, shareDuplicateBytes) {
  const output = catFile(repo, ['--batch'], {
    input: [...requests.keys()].join('\n') + '\n', maxBuffer: Math.max(outputBytes, 64 * 1024),
  });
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
  for (const request of entries) {
    // Mutable consumers get independent bytes for each occurrence.
    let bytes = request.bytes;
    if (!shareDuplicateBytes && request.copies > 1) {
      bytes = Buffer.from(bytes);
      request.copies--;
    }
    yield { oid: request.oid, bytes };
  }
}

// Sizes come from ls-tree -l, so the common path needs one Git process and
// large groups never share an unbounded stdout buffer.
export function* readGitBlobs(repo, entries, { shareDuplicateBytes = false } = {}) {
  let batch = [], budget = 0, outputBytes = 0;
  const requests = new Map();
  for (const { oid, size } of entries) {
    if (!/^(?:[a-f\d]{40}|[a-f\d]{64})$/.test(oid) || !Number.isSafeInteger(size) || size < 0 || size > maxBlobBytes) {
      throw new Error('Invalid or oversized Git blob: ' + oid + ' (' + size + ' bytes)');
    }
    let request = requests.get(oid);
    const header = request?.size === size ? request.header : oid + ' blob ' + size + '\n';
    // Count payload bytes once per request, but charge a header for every occurrence
    // to bound the batch's metadata even when an iterable repeats the same blob.
    const overhead = header.length + 1;
    // A single large payload can occupy a batch by itself. Its repeated OIDs
    // add only headers and must not launch another process for the same bytes.
    const used = request && requests.size === 1 ? budget - request.size : budget;
    if (batch.length && used + overhead + (request ? 0 : size) > batchBytes) {
      yield* readBatch(repo, batch, requests, outputBytes, shareDuplicateBytes);
      batch = [];
      requests.clear();
      request = undefined;
      budget = 0;
      outputBytes = 0;
    }
    budget += overhead;
    if (!request) {
      request = { oid, size, header, copies: 1 };
      requests.set(oid, request);
      outputBytes += overhead + size;
      budget += size;
    } else {
      if (request.size !== size) throw new Error('Inconsistent Git blob size: ' + oid);
      request.copies++;
    }
    batch.push(request);
  }
  if (batch.length) yield* readBatch(repo, batch, requests, outputBytes, shareDuplicateBytes);
}
