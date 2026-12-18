import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { constants, createReadStream } from 'node:fs';
import { copyFile, readFile, unlink } from 'node:fs/promises';
import { once } from 'node:events';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { fileEntry, hashBytes, hashStream } from './archive-pack.mjs';
import { sequentialReadOptions } from './archive-limits.mjs';
import { deleteMaskRecord, evidencePathKey, maskRecord, setMaskRecord } from './mask-ledger.mjs';
import { decodeArchiveText } from './archive-text.mjs';

const helper = fileURLToPath(new URL('./bdd_webp.py', import.meta.url));
export const isWebpCandidate = name => /^evidence\/.*\.(?:png|jpe?g|bmp)$/is.test(name);
export const webpDestination = name => name.replace(/\.[^.]+$/, '.webp');

export function reserveWebpDestinations(names, file) {
  // A destination may already be a file or a directory containing other evidence.
  if (!/\.webp(?:\/|$)/i.test(file)) return;
  for (const match of file.matchAll(/\.webp(?=\/|$)/gi)) {
    names.add(file.slice(0, match.index + match[0].length).toLowerCase());
  }
}

async function findPillowBatch() {
  const wanted = (process.env.BDD_WEBP_ENCODER || 'auto').toLowerCase();
  if (wanted === 'none') return null;
  for (const [command, ...args] of [['python'], ['python3'], ['py', '-3']]) {
    const batch = await pillowBatch(command, args);
    if (batch) return batch;
  }
  if (wanted === 'pillow') throw new Error('BDD_WEBP_ENCODER=pillow，但找不到支援 WebP 的 Python Pillow');
  return null;
}

async function pillowBatch(command, args) {
  const child = spawn(command, [...args, helper, 'batch', '--check'], {
    windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' }, stdio: ['pipe', 'pipe', 'ignore'],
  });
  // A worker may exit between two requests. A rejected write or EOF keeps that image in its original format.
  const closed = once(child, 'close').catch(() => {});
  child.stdin.on('error', () => {});
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function readResponse() {
    try { return JSON.parse((await lines.next()).value) ?? {}; }
    catch { return {}; }
  }
  async function close() {
    child.stdin.end();
    await closed;
  }
  if ((await readResponse()).ok !== true) {
    await close();
    return null;
  }
  return {
    fork: () => pillowBatch(command, args),
    async convert(source, destination, sourceExtension, cacheDir) {
      try {
        await new Promise((resolve, reject) => child.stdin.write(JSON.stringify({ source, destination, sourceExtension, onlySmaller: true, cacheDir }) + '\n',
          err => err ? reject(err) : resolve()));
        return readResponse();
      } catch { return {}; }
    },
    close,
  };
}

async function verifyImageSource(entry, input) {
  if (await hashStream(createReadStream(input, sequentialReadOptions(entry.size))) !== entry.sha256) throw new Error(`封存時來源已變動：${entry.name}`);
}

async function convertImage(entry, batch, staging, cacheKey, privateInputs, cacheDir) {
  // The pixels presented to Pillow must be the same bytes whose hash the ledger attests to.
  const extension = path.extname(entry.name);
  const input = privateInputs ? entry.path : path.join(staging, 'input-' + cacheKey + extension);
  const output = path.join(staging, cacheKey + '.webp');
  if (!privateInputs) await copyFile(entry.path, input, constants.COPYFILE_FICLONE);
  try {
    await verifyImageSource(entry, input);
    // Recompressed aliases share a private payload. Decode each using its logical extension.
    const result = await batch.convert(input, output, privateInputs ? extension : undefined, cacheDir);
    if (result.notSmaller === true) return { reason: 'not-smaller' };
    if (result.identical === false) return { reason: 'not-identical' };
    if (result.identical !== true) return { reason: 'encoder-failed' };
    const image = await fileEntry('', output, {}, entry.size);
    return image ? { image, hit: result.cacheHit === true } : { reason: 'not-smaller' };
  } finally {
    if (!privateInputs) await unlink(input);
  }
}

function urlPath(name) {
  return name.split('/').map(part => encodeURIComponent(part).replace(/[!'()*]/g,
    char => '%' + char.charCodeAt(0).toString(16).toUpperCase())).join('/');
}

function replacement(text) {
  const data = Buffer.from(text);
  return { path: undefined, data, sha256: hashBytes(data), size: data.length };
}

const simpleImage = /^evidence\/[a-z0-9_-]+\.(?:png|jpe?g|bmp)$/i;

function completeImagePath(text, start, end) {
  // Relative Markdown links may reach the evidence folder from a nested document.
  while (start >= 2 && text.slice(start - 2, start) === './') {
    start -= text[start - 3] === '.' ? 3 : 2;
  }
  const before = text[start - 1], after = text[end];
  if (before && !/[\s([<"'\x60=:：|]/u.test(before)) return false;
  if (before === '=' || before === ':') {
    // A path in a URI parameter or named fragment is part of that reference's suffix.
    let key = start - 1;
    while (key && !/[\s()[\]<>"'\x60|=:#?&]/u.test(text[key - 1])) key--;
    if (key && /[?#&]/.test(text[key - 1])) return false;
  }
  if (!after || after === '?' || after === '#') return true;
  if (before === '<') return after === '>';
  if (before === '"' || before === "'" || before === '`') return after === before;
  return /[\s)\]>"'\x60|，。；、]/u.test(after) ||
    (/[.,;:!]/.test(after) && (end + 1 === text.length || /\s/.test(text[end + 1])));
}

function rewriteMarkdown(text, pairs, lengths) {
  // Both literal and URL-encoded conversion paths start inside evidence/.
  if (!/evidence\//i.test(text)) return null;
  if (lengths) {
    // Raw and encoded spellings share the evidence/ prefix. Check only lengths that
    // actually occur, longest first so a longer filename wins over a prose boundary.
    const prefix = /evidence\//gi, pieces = [];
    let start = 0, match;
    while ((match = prefix.exec(text))) {
      for (const length of lengths) {
        const end = match.index + length;
        // All candidate suffixes are three or four letters; avoid hashing other slices.
        if (end > text.length || (text[end - 4] !== '.' && text[end - 5] !== '.')) continue;
        const to = pairs.get(text.slice(match.index, end));
        if (to === undefined || !completeImagePath(text, match.index, end)) continue;
        pieces.push(text.slice(start, match.index), to);
        start = prefix.lastIndex = end;
        break;
      }
    }
    if (!pieces.length) return null;
    const count = pieces.length / 2;
    pieces.push(text.slice(start));
    return { text: pieces.join(''), count };
  }
  let count = 0;
  function replace(from, offset, source) {
    const to = pairs.get(from);
    if (to === undefined || !completeImagePath(source, offset, offset + from.length)) return from;
    count++;
    return to;
  }
  text = text.replace(/evidence\/[a-z0-9_-]+\.(?:png|jpe?g|bmp)/gi, replace);
  return count ? { text, count } : null;
}

function rewriteResult(text, convertedPaths) {
  // Escaped JSON strings may spell either the directory or its separator with escapes.
  if (!text.includes('\\') && !/evidence\//i.test(text)) return null;
  let result;
  try { result = JSON.parse(text); } catch { return null; }
  if (![1, 2].includes(result?.contractVersion) || !Array.isArray(result.scenarios)) return null;
  let count = 0;
  for (const row of result.scenarios.concat(Array.isArray(result.engineeringChecks) ? result.engineeringChecks : [])) {
    if (!Array.isArray(row?.evidence)) continue;
    for (let i = 0; i < row.evidence.length; i++) {
      const ref = row.evidence[i];
      if (typeof ref !== 'string') continue;
      const fragment = ref.indexOf('#');
      const name = fragment < 0 ? ref : ref.slice(0, fragment);
      let to = convertedPaths.get(evidencePathKey(name));
      if (!to && /\\|\/\/|(?:^|\/)\.{1,2}(?:\/|$)/.test(name)) {
        to = convertedPaths.get(evidencePathKey(path.posix.normalize(name.replaceAll('\\', '/'))));
      }
      if (!to) continue;
      count++;
      row.evidence[i] = to + ref.slice(name.length);
    }
  }
  return count ? { text: JSON.stringify(result, null, 2) + '\n', count } : null;
}

async function rewriteReferences(entries, ledger, converted, rewrittenLinks, privateInputs) {
  const pairs = new Map();
  const convertedPaths = new Map();
  let ledgerChanged = false;
  let complexPaths = false;
  for (const image of converted) {
    const { originalName, originalSha256 } = image.extra;
    convertedPaths.set(evidencePathKey(originalName), image.name);
    // Raw URI delimiters belong to the link's query or fragment. A literal
    // filename with those characters (or with a percent escape) uses its encoded URL.
    if (!/[?#]|%[\da-f]{2}/i.test(originalName)) {
      pairs.set(originalName, image.name);
      if (!simpleImage.test(originalName)) complexPaths = true;
    }
    // URL encoding only changes names containing characters outside this path alphabet.
    if (/[^A-Za-z0-9_./~-]/.test(originalName)) {
      const encoded = urlPath(originalName);
      pairs.set(encoded, urlPath(image.name));
      complexPaths = true;
    }
    const old = maskRecord(ledger, originalName);
    if (!old || String(old.sha256).toUpperCase() !== originalSha256) continue;
    deleteMaskRecord(ledger, originalName);
    setMaskRecord(ledger, image.name, { ...old, sha256: image.sha256, derivedFrom: { name: originalName, sha256: old.sha256 } });
    ledgerChanged = true;
  }
  // Recompression aliases refer to the same private, previously verified payload.
  const lengths = complexPaths
    ? [...new Set(Array.from(pairs.keys(), name => name.length))].sort((a, b) => b - a) : null;
  const markdownCache = privateInputs ? new Map() : null, resultCache = privateInputs ? new Map() : null;
  for (const [i, entry] of entries.entries()) {
    if (ledgerChanged && entry.name.toLowerCase() === 'masking.json') {
      entries[i] = { ...entry, ...replacement(JSON.stringify(ledger, null, 2) + '\n') };
    } else {
      const result = /^(?:coordination\/attempt-[1-9]\d*\/)?result\.json$/i.test(entry.name);
      if (!result && !/\.(?:md|markdown)$/i.test(entry.name)) continue;
      const cache = entry.path && (result ? resultCache : markdownCache);
      let record = cache?.get(entry.path);
      if (!record) {
        const bytes = entry.data ?? await readFile(entry.path);
        const digest = hashBytes(bytes);
        if (digest !== entry.sha256) throw new Error(`封存時來源已變動：${entry.name}`);
        const text = decodeArchiveText(bytes);
        const revised = result ? rewriteResult(text, convertedPaths) : rewriteMarkdown(text, pairs, lengths);
        record = { digest, count: revised?.count ?? 0, update: revised && replacement(revised.text) };
        cache?.set(entry.path, record);
      } else if (record.digest !== entry.sha256) throw new Error(`封存時來源已變動：${entry.name}`);
      if (record.update) {
        entries[i] = { ...entry, ...record.update };
        rewrittenLinks[entry.name] = record.count;
      }
    }
  }
}

function imageKey(entry) {
  const format = path.extname(entry.name).slice(1).toLowerCase().replace(/^jpg$/, 'jpeg');
  return entry.sha256 + '-' + format;
}

export async function optimizeImages(entries, ledger, setting, staging, warnings, {
  privateInputs = false, cacheDir, stats = {}, workers = Math.min(4, availableParallelism()),
} = {}) {
  const webp = { encoder: null, converted: 0, skipped: [], savedBytes: 0 };
  const rewrittenLinks = Object.create(null);
  if (setting === 'off') {
    return { webp, rewrittenLinks, verifiedOriginalSha256: [] };
  }
  const candidates = [], names = new Set();
  for (const [i, { name }] of entries.entries()) {
    if (isWebpCandidate(name)) candidates.push(i);
    reserveWebpDestinations(names, name);
  }
  if (setting !== 'required' && candidates.every(i => names.has(webpDestination(entries[i].name).toLowerCase()))) {
    webp.skipped = candidates.map(i => ({ file: entries[i].name, reason: 'name-conflict' }));
    return { webp, rewrittenLinks, verifiedOriginalSha256: [] };
  }
  const batch = await findPillowBatch();
  if (!batch) {
    if (setting === 'required') throw new Error('沒有可用的 WebP 編碼器（需要支援 WebP 的 Python Pillow），無法重新壓縮');
    warnings.push('webpUnavailable：找不到支援 WebP 的 Python Pillow，截圖保留原格式');
    return { webp, rewrittenLinks, verifiedOriginalSha256: [] };
  }
  webp.encoder = 'pillow';
  const converted = [];
  const pool = [batch];
  try {
    const cache = new Map();
    const jobs = new Map(), reserved = new Set(names);
    // Only the first candidate for each destination can be scheduled unconditionally.
    for (const i of candidates) {
      const entry = entries[i], dest = webpDestination(entry.name).toLowerCase();
      if (reserved.has(dest)) continue;
      reserved.add(dest);
      const key = imageKey(entry);
      if (!jobs.has(key)) jobs.set(key, entry);
    }
    if (jobs.size && typeof staging === 'function') staging = await staging();
    const count = Math.min(workers, jobs.size);
    for (let i = 1; i < count; i++) {
      const child = await batch.fork();
      if (!child) break;
      pool.push(child);
    }
    stats.workers = pool.length;
    stats.hits = 0;
    const queue = jobs.entries();
    let failure;
    async function processJobs(worker) {
      while (!failure) {
        const next = queue.next();
        if (next.done) return;
        const [key, entry] = next.value;
        try {
          cache.set(key, await convertImage(entry, worker, staging, key, privateInputs, cacheDir));
        } catch (error) { failure ??= error; }
      }
    }
    await Promise.all(pool.map(processJobs));
    if (failure) throw failure;
    for (const i of candidates) {
      const entry = entries[i];
      const name = webpDestination(entry.name);
      if (names.has(name.toLowerCase())) {
        webp.skipped.push({ file: entry.name, reason: 'name-conflict' });
        continue;
      }
      const cacheKey = imageKey(entry);
      if (!cache.has(cacheKey)) {
        cache.set(cacheKey, await convertImage(entry, batch, staging, cacheKey, privateInputs, cacheDir));
      } else if (!privateInputs && jobs.get(cacheKey) !== entry && cache.get(cacheKey).image) {
        // A second checkout file may have been edited since both were inventoried.
        await verifyImageSource(entry, entry.path);
      }
      const { image, reason, hit } = cache.get(cacheKey);
      if (hit) stats.hits++;
      if (reason) { webp.skipped.push({ file: entry.name, reason }); continue; }
      names.add(name.toLowerCase());
      const extra = { ...entry.extra, originalName: entry.name, originalSha256: entry.sha256, encoder: 'pillow', lossless: true };
      entries[i] = { ...image, name, mtime: entry.mtime, extra };
      converted.push(entries[i]);
      webp.savedBytes += entry.size - image.size;
    }
  } finally {
    await Promise.all(pool.map(worker => worker.close()));
  }
  webp.converted = converted.length;
  if (converted.length) {
    const records = typeof ledger === 'function' ? await ledger() : ledger;
    await rewriteReferences(entries, records, converted, rewrittenLinks, privateInputs);
  }
  const verifiedOriginalSha256 = [...new Set(converted.map(image => image.extra.originalSha256))];
  return { webp, rewrittenLinks, verifiedOriginalSha256 };
}
