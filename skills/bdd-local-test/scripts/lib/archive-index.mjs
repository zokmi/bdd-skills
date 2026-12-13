import { constants, createReadStream } from 'node:fs';
import { lstat, mkdir, open, unlink } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { sequentialReadOptions } from './archive-limits.mjs';
import { isCliEntry } from './cli-entry.mjs';

async function indexStat(index, options) {
  try {
    const stat = await lstat(index, options);
    if (!stat.isFile() || Number(stat.nlink) !== 1) throw new Error(`封存索引不是獨立的一般檔案：${index}`);
    return stat;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return null;
  }
}

export async function withIndexLock(index, callback, statOptions) {
  const lockPath = index + '.lock';
  const expiration = Date.now() + 5000;
  let lock, createdParent = false;
  while (!lock) {
    try { lock = await open(lockPath, 'wx', 0o600); }
    catch (err) {
      if (err.code === 'ENOENT' && !createdParent) {
        await mkdir(path.dirname(index), { recursive: true });
        createdParent = true;
        continue;
      }
      if (err.code !== 'EEXIST') throw err;
      if (Date.now() >= expiration) throw new Error(`封存索引正由其他程序使用：${lockPath}`);
      await delay(50);
    }
  }
  try {
    return await callback(await indexStat(index, statOptions));
  } finally {
    try {
      const owned = await lock.stat({ bigint: true });
      if (await namesSameFile(lockPath, owned)) await unlink(lockPath);
    } finally { await lock.close(); }
  }
}

async function namesSameFile(file, owned) {
  try {
    const current = await lstat(file, { bigint: true });
    return current.isFile() && current.dev === owned.dev && current.ino === owned.ino;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return false;
  }
}

export async function findArchiveIndexRoot(archivePath) {
  let dir = path.dirname(path.resolve(archivePath));
  for (let i = 0; i < 4; i++) {
    if (await indexStat(path.join(dir, 'index.jsonl'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const error = new Error(`找不到封存索引 index.jsonl（從 ${archivePath} 往上 4 層），請以 --archive-root 指定`);
  error.code = 'ENOENT';
  throw error;
}

export function archiveKey(archive) {
  const normalized = path.resolve(archive);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function replayKeys(selection) {
  const wanted = selection && new Set([].concat(selection).map(archiveKey));
  const names = wanted && new Set(Array.from(wanted, key => path.basename(key)));
  let previousArchive, previousKey;
  const recent = new Map();
  return archive => {
    if (previousKey && archive === previousArchive) return previousKey;
    const known = recent.get(archive);
    if (known) {
      previousArchive = archive;
      return previousKey = known;
    }
    // Both replacement checks and state replay use this lookup. Dot segments
    // need a full resolution even when the final component looks unrelated.
    if (names && typeof archive === 'string') {
      const name = path.basename(archive);
      if (name && name !== '.' && name !== '..' &&
          !names.has(process.platform === 'win32' ? name.toLowerCase() : name)) return;
    }
    const key = archiveKey(archive);
    if (wanted && !wanted.has(key)) return;
    // A relative path can resolve differently if the working directory changes between reads.
    previousArchive = path.isAbsolute(archive) ? archive : undefined;
    previousKey = previousArchive && key;
    if (previousArchive) {
      if (recent.size >= 64) recent.delete(recent.keys().next().value);
      recent.set(archive, key);
    }
    return key;
  };
}

async function replayIndex(index, stat, priorIssue, keyFor, visit, digest) {
  if (!stat?.size) return;
  const input = createReadStream(index, { ...sequentialReadOptions(stat.size), end: Number(stat.size) - 1 });
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const fragments = [];
  let bytesRead = 0;
  let replacement, replacementIssue;
  function processLine(line) {
    if (!line || (line[0] !== '{' && !line.trim())) return;
    const event = JSON.parse(line.charCodeAt(0) === 0xFEFF ? line.slice(1) : line);
    // Older writers assigned replacement statuses by repo/topic alone.
    if (replacement && event.event === 'status' && event.status === 'superseded' &&
        event.by === replacement.archive && event.at === replacement.at) {
      const previous = priorIssue(keyFor(event.archive));
      if (previous) {
        replacementIssue ??= archiveIssue(replacement);
        if (replacementIssue && previous !== replacementIssue) return;
      }
    } else {
      replacement = event.event === 'created' && typeof event.at === 'string' && event.at ?
        event : null;
      replacementIssue = undefined;
    }
    visit(event);
  }
  // Only unfinished rows survive across reads. Work within each chunk is synchronous.
  for await (const chunk of input) {
    digest?.update(chunk);
    bytesRead += chunk.length;
    const block = decoder.decode(chunk, { stream: true });
    let start = 0, lf = block.indexOf('\n'), cr = block.indexOf('\r');
    while (lf >= 0 || cr >= 0) {
      const end = cr < 0 || (lf >= 0 && lf < cr) ? lf : cr;
      const line = block.slice(start, end);
      if (fragments.length) {
        fragments.push(line);
        processLine(fragments.join(''));
        fragments.length = 0;
      } else processLine(line);
      start = end + 1;
      if (end === cr && lf === start) start++;
      if (cr >= 0 && cr < start) cr = block.indexOf('\r', start);
      if (lf >= 0 && lf < start) lf = block.indexOf('\n', start);
    }
    if (start < block.length) fragments.push(block.slice(start));
  }
  if (bytesRead !== Number(stat.size)) throw new Error('封存索引讀取不完整：' + index);
  fragments.push(decoder.decode());
  processLine(fragments.join(''));
}

const isDigest = value => typeof value === 'string' && /^[a-f\d]{64}$/i.test(value);

export function archiveIssue({ issue, sourceDir, topic }, { includeBatchDirectory = false } = {}) {
  if (issue != null && issue !== '') return String(issue);
  // New archives store the inferred issue explicitly. Replaying older events keeps
  // their original direct-group rule when the recorded issue is missing.
  const group = sourceDir?.match(/(?:^|[/\\])\.bdd[/\\](\d+)-[^/\\]+[/\\](?:([^/\\]+)[/\\])?groups[/\\][^/\\]+$/i);
  if (group && (!group[2] || includeBatchDirectory)) return group[1];
  return topic?.match(/^(\d+)-/)?.[1] ?? '';
}

async function replayArchiveStates(index, { archive, issue, topic, topics, brief, statusOnly, unorderedCount, markOnly, includeVerifiedOriginals, digest }, lockedStat) {
  const states = new Map();
  const wantedIssue = issue?.toLowerCase(), wantedTopic = topic?.toLowerCase();
  const keyFor = replayKeys(archive);
  const stat = lockedStat === undefined ? await indexStat(index) : lockedStat;
  await replayIndex(index, stat, key => states.get(key)?.issue, keyFor, event => {
    const key = keyFor(event.archive);
    if (!key) return;
    if (event.event === 'created') {
      const eventIssue = archiveIssue(event) || (event.issue ?? null);
      if ((wantedIssue && String(eventIssue ?? '').toLowerCase() !== wantedIssue) ||
          (wantedTopic && String(event.topic ?? '').toLowerCase() !== wantedTopic) ||
          (topics && (typeof event.topic !== 'string' || !topics.has(event.topic.toLowerCase())))) {
        // Keep the original position if a later creation at this path matches the filters.
        if (unorderedCount) states.delete(key); // Counting one status exposes no path order.
        else states.set(key, null);
        return;
      }
      if (statusOnly) {
        // Historical cross-issue replacement checks need the issue as well as the final status.
        states.set(key, { issue: eventIssue, status: 'local-only' });
        return;
      }
      if (markOnly) {
        states.set(key, { archive: event.archive, issue: eventIssue, sha256: event.sha256, status: 'local-only' });
        return;
      }
      if (brief) {
        states.set(key, { archive: event.archive, issue: eventIssue, topic: event.topic ?? null, status: 'local-only',
          attachments: [], legacy: Boolean(event.legacy), recompressed: false });
        return;
      }
      states.set(key, {
        archive: event.archive, name: event.name ?? null, issue: eventIssue, topic: event.topic ?? null,
        commit: event.commit ?? null, sha256: event.sha256, bytes: event.bytes, repo: event.repo ?? null,
        ...(typeof event.sourceDir === 'string' && { sourceDir: event.sourceDir }),
        createdAt: event.at, status: 'local-only', attachments: [], statusAt: event.at,
        legacy: Boolean(event.legacy), recompressed: false, issueCopySha256: null,
        ...(includeVerifiedOriginals && { verifiedOriginalSha256: event.legacy === true ? new Set() : null }),
      });
      return;
    }
    const state = states.get(key);
    if (!state) return;
    if (event.event === 'status') {
      state.status = event.status;
      if (statusOnly || markOnly) return;
      if (!brief) state.statusAt = event.at;
      if (event.attachments?.length) state.attachments = [].concat(event.attachments);
    } else if (event.event === 'recompressed' && !statusOnly) {
      if (markOnly) { state.sha256 = event.sha256; return; }
      state.recompressed = true;
      if (brief) return;
      if (state.verifiedOriginalSha256) {
        const linked = isDigest(event.sha256) && isDigest(event.previousSha256) &&
          event.previousSha256.toUpperCase() === String(state.sha256).toUpperCase();
        if (!linked) state.verifiedOriginalSha256.clear();
        else if (Array.isArray(event.verifiedOriginalSha256) && event.verifiedOriginalSha256.every(isDigest)) {
          for (const hash of event.verifiedOriginalSha256) state.verifiedOriginalSha256.add(hash.toUpperCase());
        }
      }
      state.issueCopySha256 ??= event.previousSha256;
      state.sha256 = event.sha256;
      state.bytes = event.bytes;
    }
  }, digest);
  return states;
}

export async function readArchiveStates(index, options = {}, lockedStat) {
  const states = await replayArchiveStates(index, options, lockedStat);
  const result = [];
  for (const state of states.values()) {
    if (!state || (options.status && state.status !== options.status)) continue;
    if (options.includeVerifiedOriginals) state.verifiedOriginalSha256 = Array.from(state.verifiedOriginalSha256 ?? []);
    result.push(state);
  }
  return result;
}

export async function countArchiveStatuses(index, filters) {
  const states = await replayArchiveStates(index, { ...filters, statusOnly: true, unorderedCount: Boolean(filters.status) });
  const byStatus = Object.create(null);
  let count = 0;
  for (const state of states.values()) {
    if (!state || (filters.status && state.status !== filters.status)) continue;
    byStatus[state.status] = (byStatus[state.status] ?? 0) + 1;
    count++;
  }
  return { count, byStatus };
}

export async function previousArchives(index, stat, created) {
  const active = new Map();
  const issue = archiveIssue(created);
  const keyFor = replayKeys();
  const topic = created.topic.toLowerCase(), target = archiveKey(created.archive);
  await replayIndex(index, stat, key => active.has(key) ? issue : null, keyFor, event => {
    // Only statuses of active predecessors affect publication. Keep malformed path diagnostics.
    if (typeof event.archive === 'string' && event.event !== 'created' && (event.event !== 'status' || !active.size)) return;
    const key = keyFor(event.archive);
    if (event.event === 'created') {
      if (event.topic?.toLowerCase() === topic && archiveIssue(event) === issue && event.repo &&
          (event.repo === created.repo || path.relative(event.repo, created.repo) === '') && key !== target) {
        active.set(key, { archive: event.archive, status: 'local-only' });
      } else active.delete(key);
    } else if (event.event === 'status') {
      const previous = active.get(key);
      if (previous) previous.status = event.status;
    }
  });
  const previous = [];
  for (const item of active.values()) if (item.status !== 'superseded') previous.push(item.archive);
  return previous;
}

function sameIndexVersion(current, expected) {
  return current.isFile() && Number(current.nlink) === 1 &&
    current.dev === expected.dev && current.ino === expected.ino && current.size === expected.size &&
    (current.mtimeNs ?? current.mtimeMs) === (expected.mtimeNs ?? expected.mtimeMs) &&
    (current.ctimeNs ?? current.ctimeMs) === (expected.ctimeNs ?? expected.ctimeMs);
}

async function rollbackAppend(index, output, prior, data, written) {
  const owned = await output.stat({ bigint: true });
  const start = Number(prior?.size ?? 0);
  const length = Number(owned.size) - start;
  if (length < 0 || length > data.length || (written !== undefined && length !== written) ||
      Number(owned.nlink) !== 1 || !(await namesSameFile(index, owned))) return;
  // A failed write may have appended a prefix. Only roll back bytes belonging to this append.
  const chunk = Buffer.allocUnsafe(Math.min(length, 65536));
  for (let offset = 0; offset < length;) {
    const count = Math.min(chunk.length, length - offset);
    const { bytesRead } = await output.read(chunk, 0, count, start + offset);
    if (!bytesRead || !chunk.subarray(0, bytesRead).equals(data.subarray(offset, offset + bytesRead))) return;
    offset += bytesRead;
  }
  if (!prior) {
    if (sameIndexVersion(await output.stat({ bigint: true }), owned) && await namesSameFile(index, owned)) await unlink(index);
    return;
  }
  if (!length) return;
  // Windows append handles cannot truncate. Recheck the identity on the writable handle.
  const recovery = process.platform === 'win32' ? await open(index, 'r+') : output;
  try {
    if (sameIndexVersion(await recovery.stat({ bigint: true }), owned)) await recovery.truncate(start);
  } finally { if (recovery !== output) await recovery.close(); }
}

export async function appendIndexEvents(index, stat, events) {
  // Finish serialization before opening the file. The entire publication is one append.
  const rows = events.length === 1 ? JSON.stringify(events[0]) ?? '' : events.map(event => JSON.stringify(event)).join('\n');
  const existingFlags = constants.O_RDWR | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0);
  const output = await open(index, stat ? existingFlags : 'ax+', 0o600);
  let data, written;
  try {
    if (stat && !sameIndexVersion(await output.stat({ bigint: typeof stat.size === 'bigint' }), stat)) {
      throw new Error(`封存索引已變動，請重試：${index}`);
    }
    let prefix = '';
    if (stat?.size) {
      const last = Buffer.alloc(1);
      await output.read(last, 0, 1, Number(stat.size) - 1);
      if (last[0] !== 10) prefix = '\n';
    }
    data = Buffer.from(prefix + rows + '\n');
    written = (await output.write(data)).bytesWritten;
    if (written !== data.length) throw new Error(`封存索引寫入不完整：${index}`);
    await output.sync();
  } catch (err) {
    if (data) await rollbackAppend(index, output, stat, data, written);
    throw err;
  } finally {
    await output.close();
  }
}

// Append a JSON event from standard input under the same lock used by archive and recompress.
if (isCliEntry(import.meta)) {
  try {
    const index = path.resolve(process.argv[2], 'index.jsonl');
    process.stdin.setEncoding('utf8');
    let input = '';
    for await (const chunk of process.stdin) input += chunk;
    const event = JSON.parse(input.replace(/^\uFEFF/, ''));
    await withIndexLock(index, stat => appendIndexEvents(index, stat, [event]));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
