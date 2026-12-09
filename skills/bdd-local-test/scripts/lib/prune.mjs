import fs from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';
import { archiveKey, readArchiveStates, withIndexLock } from './archive-index.mjs';
import { sequentialReadOptions } from './archive-limits.mjs';
import { git, hashStream } from './archive-pack.mjs';
import { outsideWorktrees, repository, resolveArchiveRoot } from './archive-store.mjs';
import { pathspecBatches } from './verification-git.mjs';

const samePath = (a, b) => a === b || path.relative(a, b) === '';
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
const sameIdentity = (a, b) => b && a.dev === b.dev && a.ino === b.ino && a.mode === b.mode;
const sameVersion = (a, b) => sameIdentity(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

let archiveReaders;
function loadArchiveReaders() {
  return archiveReaders ??= Promise.all([import('./zip-io.mjs'), import('./extract.mjs')])
    .then(([{ openZip }, { planArchiveInventory }]) => ({ openZip, planArchiveInventory }));
}

function checkPhysical(file, entry) {
  if (entry?.isSymbolicLink() || !samePath(fs.realpathSync.native(file), file)) {
    throw new Error('含符號連結或 junction，不自動清理：' + file);
  }
}

function evidenceRoots(topic, entries = fs.readdirSync(topic)) {
  const roots = [];
  let duplicate = false;
  for (const entry of entries) {
    const name = typeof entry === 'string' ? entry : entry.name;
    if (/^\.bdd-(?:prune|extract|mask-stage)-|^masking\.json\.lock$/i.test(name)) {
      throw new Error('上次作業留有暫存證據或作業仍在執行，請先確認：' + path.join(topic, name));
    }
    if (!/^evidence(?:\.zip)?$/i.test(name)) continue;
    // Only the two supported names reach this point; their lengths distinguish them.
    if (roots.some(root => root.length === name.length)) duplicate = true;
    else roots.push(name);
  }
  if (duplicate) throw new Error('證據目錄或檔名的大小寫不明確');
  return roots;
}

function snapshot(topic, roots) {
  const files = new Map(), dirs = new Map();
  const entries = fs.readdirSync(topic, { withFileTypes: true });
  const currentRoots = evidenceRoots(topic, entries);
  if (currentRoots.length !== roots.length || !roots.every(name => currentRoots.includes(name))) throw new Error('證據入口已變動');
  let bytes = 0;
  function walk(relative, evidence, topLevel = false, type) {
    // Only evidence files need a version snapshot. A directory entry already identifies an unrelated regular file.
    if (!evidence && type?.isFile()) return;
    const full = path.join(topic, relative);
    const current = stat(full);
    if (topLevel && evidence && !(relative.toLowerCase() === 'evidence' ? current?.isDirectory() : current?.isFile())) {
      throw new Error('證據入口類型異常或含符號連結或 junction：' + relative);
    }
    if (!current || current.isSymbolicLink()) throw new Error('含符號連結或 junction，或證據已變動：' + full);
    if (current.isDirectory()) {
      if (evidence) dirs.set(relative, current);
      if (evidence) {
        for (const child of fs.readdirSync(full)) walk(path.join(relative, child), true);
      } else {
        for (const child of fs.readdirSync(full, { withFileTypes: true })) walk(path.join(relative, child.name), false, false, child);
      }
    } else if (evidence) {
      if (!current.isFile()) throw new Error('證據不是一般檔案：' + full);
      files.set(relative, current);
      bytes += Number(current.size);
    }
  }
  for (const entry of entries) walk(entry.name, roots.includes(entry.name), true, entry);
  return { files, dirs, bytes };
}

function evidencePaths(repo, topic, roots) {
  return roots.map(n => path.relative(repo, path.join(topic, n)).split(path.sep).join('/'));
}

function trackedFiles(repo, names) {
  return git(repo, ['--literal-pathspecs', 'ls-files', '-z', '--', ...names]);
}

async function trackedPreflight(repo, topics) {
  const firstTracked = new Map();
  // Each topic has its own directory and evidenceRoots already checked its distinct names.
  function* evidencePaths() {
    for (const topic of topics) yield* topic.names;
  }
  for (const batch of pathspecBatches(evidencePaths(), { distinct: true })) {
    const found = new Map();
    for (const name of batch) found.set(name, '');
    let remaining = found.size;
    const child = spawn('git', ['-C', repo, '--literal-pathspecs', 'ls-files', '-z', '--', ...batch],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const closed = new Promise(resolve => {
      child.once('error', () => resolve(false));
      child.once('close', code => resolve(code === 0));
    });
    let tail = '', previousPrefix;
    try {
      for await (const chunk of child.stdout.setEncoding('utf8')) {
        const output = tail + chunk;
        let start = 0, end;
        while ((end = output.indexOf('\0', start)) >= 0) {
          if (end > start && !(previousPrefix && output.startsWith(previousPrefix, start))) {
            const file = output.slice(start, end);
            // Each literal root is .bdd/<topic>/evidence or .bdd/<topic>/evidence.zip.
            const root = file.split('/', 3).join('/');
            if (!found.has(root)) { found.clear(); break; }
            if (!found.get(root)) {
              found.set(root, file);
              if (--remaining === 0) break;
            }
            previousPrefix = root + '/';
          }
          start = end + 1;
        }
        // Every root already has a positive witness. No unseen row can make a root untracked.
        if (!remaining) { child.kill(); break; }
        tail = output.slice(start);
        if (!found.size || tail.length > 1024 * 1024) { found.clear(); child.kill(); break; }
      }
    } catch { found.clear(); child.kill(); }
    // Partial, oversized or unexpected output is never used as proof that a root is untracked.
    const completed = await closed;
    if (!remaining || (completed && !tail)) for (const [root, file] of found) firstTracked.set(root, file);
  }
  return firstTracked;
}

function checkTracked(repo, names, preflight) {
  let first;
  let complete = Boolean(preflight);
  if (preflight) for (const name of names) {
    const file = preflight.get(name);
    if (file === undefined) { complete = false; break; }
    if (file && (!first || file < first)) first = file;
  }
  if (!complete) {
    const result = trackedFiles(repo, names);
    if (result.status !== 0 || result.error) throw new Error('不能確認證據的 git 追蹤狀態');
    first = result.stdout.split('\0', 1)[0];
  }
  if (first) throw new Error('證據檔已被 git 追蹤，不自動刪除：' + first);
}

async function missingSourceCount(topic, files, known) {
  let missing = 0;
  async function check(stream) {
    if (!known.has(await hashStream(stream))) missing++;
  }
  for (const [name, version] of files) {
    const full = path.join(topic, name);
    checkPhysical(full);
    if (!sameVersion(version, stat(full))) throw new Error('證據已變動：' + full);
    if (name.toLowerCase() === 'evidence.zip') {
      const { openZip, planArchiveInventory } = await loadArchiveReaders();
      const zip = await openZip(full, { readTimestamps: false });
      try {
        const inventory = await planArchiveInventory(zip.entries, path.parse(full).root, { evidenceZip: true });
        for (const item of inventory.files.values()) await check(await item.entry.chunks());
      } finally { await zip.close(); }
    } else await check(fs.createReadStream(full, sequentialReadOptions(version.size)));
    if (!sameVersion(version, stat(full))) throw new Error('證據已變動：' + full);
  }
  return missing;
}

async function archiveCoverage(state, worktrees) {
  const file = state.archive;
  if (!path.isAbsolute(file)) throw new Error('索引封存位置不是絕對路徑');
  if (typeof state.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(state.sha256)) throw new Error('封存 SHA-256 不符');
  await outsideWorktrees(file, worktrees);
  checkPhysical(file);
  const version = stat(file);
  if (!version?.isFile() || await hashStream(fs.createReadStream(file, sequentialReadOptions(version.size))) !== state.sha256.toUpperCase()) {
    throw new Error('封存 SHA-256 不符');
  }
  const { openZip, planArchiveInventory } = await loadArchiveReaders();
  const zip = await openZip(file, { readTimestamps: false });
  const hashes = new Set();
  try {
    // An imported manifest cannot attest to original bytes without a verified recompression event.
    const verifiedOriginals = state.legacy ? new Set(state.verifiedOriginalSha256) : null;
    function addOriginal(name, record) {
      if (record.lossless !== true || record.encoder !== 'pillow' || !/^evidence\/.*\.webp$/is.test(name)) return;
      if (typeof record.originalName !== 'string' || !/\.(png|jpe?g|bmp)$/i.test(record.originalName)) return;
      if (record.originalName.replace(/\.[^.]+$/, '.webp') !== name || !/^[0-9a-f]{64}$/i.test(record.originalSha256)) return;
      const original = record.originalSha256.toUpperCase();
      if (!verifiedOriginals || verifiedOriginals.has(original)) hashes.add(original);
    }
    const { files, manifest, verifiedFiles } = await planArchiveInventory(zip.entries, path.parse(file).root, {
      onFileRecord: verifiedOriginals?.size === 0 ? undefined : addOriginal,
    });
    const importedFolder = state.legacy && state.recompressed && manifest?.legacy === true;
    if (!manifest?.files || (!importedFolder && !samePath(manifest.topic, state.topic))) {
      throw new Error('封存 manifest 主題或檔案清單不符');
    }
    if (verifiedFiles < files.size) {
      for (const item of files.values()) if (item.expectedHash && item.original) item.original.verifyAlias = true;
    }
    for (const item of files.values()) {
      if (!item.expectedHash && !item.verifyAlias) {
        // Even an unattested legacy payload must pass the stream's size and CRC checks.
        if (item.entry) for await (const _ of await item.entry.chunks()) { /* consume */ }
        continue;
      }
      const hash = item.entry ? await hashStream(await item.entry.chunks()) : item.original.hash;
      item.hash = hash;
      if (!item.expectedHash) continue;
      if (hash !== item.expectedHash) throw new Error('封存內容與 manifest 的 SHA-256 不符');
      hashes.add(hash);
    }
  } finally { await zip.close(); }
  if (!sameVersion(version, stat(file))) throw new Error('封存檔已變動');
  return { state, version, hashes };
}

function checkSnapshot(before, current, roots, moved = false) {
  if (current.files.size !== before.files.size || current.dirs.size !== before.dirs.size) throw new Error('清理前證據清單已變動');
  for (const [name, version] of before.dirs) {
    if (!sameIdentity(version, current.dirs.get(name))) throw new Error('證據目錄已變動：' + name);
  }
  for (const [name, version] of before.files) {
    const after = current.files.get(name);
    // Moving a top-level ZIP may change its ctime, but not its identity, mtime or size.
    const unchanged = moved && roots.includes(name)
      ? sameIdentity(version, after) && after.size === version.size && after.mtimeNs === version.mtimeNs
      : sameVersion(version, after);
    if (!unchanged) throw new Error('證據檔已變動：' + name);
  }
}

function applyPrune(repo, topic, roots, names, before) {
  checkPhysical(topic, stat(topic));
  checkTracked(repo, names);
  const latest = evidenceRoots(topic);
  if (latest.length !== roots.length || latest.some(name => !roots.includes(name))) throw new Error('證據入口已變動');
  const stage = fs.mkdtempSync(path.join(topic, '.bdd-prune-'));
  const moved = [];
  let removed = 0;
  try {
    for (const name of roots) {
      const source = path.join(topic, name);
      const current = stat(source);
      const stable = before.dirs.has(name) ? sameIdentity(before.dirs.get(name), current) : sameVersion(before.files.get(name), current);
      if (!stable) throw new Error('清理前證據入口已變動：' + source);
      fs.renameSync(source, path.join(stage, name));
      moved.push(name);
    }
    const current = snapshot(stage, roots);
    checkSnapshot(before, current, roots, true);
    checkTracked(repo, names);
    // Only remove the exact verified files. A concurrently added file makes rmdir fail and is retained.
    for (const [name, version] of current.files) {
      const full = path.join(stage, name);
      checkPhysical(full);
      if (!sameVersion(version, stat(full))) throw new Error('清理前證據已變動：' + name);
      fs.unlinkSync(full);
      removed++;
    }
    for (const [name, version] of [...current.dirs].reverse()) {
      const full = path.join(stage, name);
      checkPhysical(full);
      if (!sameIdentity(version, stat(full))) throw new Error('清理前證據目錄已變動：' + name);
      fs.rmdirSync(full);
    }
    fs.rmdirSync(stage);
  } catch (error) {
    try {
      checkPhysical(stage);
      checkPhysical(topic, stat(topic));
      for (const name of moved.reverse()) {
        const saved = path.join(stage, name);
        if (!stat(saved)) continue;
        const original = path.join(topic, name);
        if (stat(original)) throw new Error('原路徑已重新使用：' + original);
        fs.renameSync(saved, original);
      }
      fs.rmdirSync(stage);
    } catch (recovery) {
      throw new PruneFailure(error.message + '；未移除的證據留在 ' + stage + '。' + recovery.message);
    }
    if (removed) throw new PruneFailure('清理中止；已清理 ' + removed + ' 個已封存的檔案，其餘已保留。' + error.message);
    throw error;
  }
}

class PruneFailure extends Error {}

// Topic names are single directory entries under the same parent.
const topicKey = name => process.platform === 'win32' ? name.toLowerCase() : name;

function groupCandidates(states, main, accepted, topics) {
  const byTopic = new Map(topics.map(({ item }) => [topicKey(item.topic), []]));
  const allowLocal = accepted.includes('local-only');
  for (const state of states) {
    if (!state.repo || !path.isAbsolute(state.repo) || typeof state.topic !== 'string') continue;
    const matches = byTopic.get(topicKey(state.topic));
    if (!matches || state.topic !== path.basename(state.topic) || !samePath(state.repo, main) || !accepted.includes(state.status)) continue;
    if (!allowLocal && !state.attachments.some(a =>
      (typeof a === 'string' && a.trim() !== '') || (typeof a === 'number' && Number.isSafeInteger(a) && a > 0))) continue;
    matches.push(state);
  }
  return byTopic;
}

async function readCandidates(index, main, accepted, topics, version, requestedTopic, lockedStat) {
  const digest = reusableIndex(version) ? createHash('sha256') : null;
  const topic = requestedTopic ?? (topics.length === 1 ? topics[0].item.topic : undefined);
  // Keep replay order and cross-issue replacement checks, but expand only eligible topics.
  const wantedTopics = topic === undefined ? new Set(topics.map(({ item }) => item.topic.toLowerCase())) : undefined;
  let states = await readArchiveStates(index, { includeVerifiedOriginals: true, digest, topic, topics: wantedTopics }, lockedStat);
  let byTopic;
  function candidates(topic) {
    // Defer candidate validation to the per-topic checks that report a keep decision.
    if (!byTopic) {
      byTopic = groupCandidates(states, main, accepted, topics);
      states = undefined;
    }
    return byTopic.get(topicKey(topic));
  }
  return { candidates, version, sha256: digest?.digest('hex').toUpperCase() };
}

function sameProof(previous, current) {
  if (!current || previous.sha256 !== current.sha256 || previous.legacy !== current.legacy) return false;
  // The locked replay can reuse the assessed state when the exact index bytes match.
  if (previous === current || !previous.verifiedOriginalSha256?.length) return true;
  const verified = new Set(current.verifiedOriginalSha256);
  return previous.verifiedOriginalSha256.every(hash => verified.has(hash));
}

async function assess({ item, roots, names }, context, preflight) {
  const { repo, worktrees, candidates, accepted } = context;
  checkPhysical(item.path, stat(item.path));
  const before = snapshot(item.path, roots);
  item.bytes = before.bytes;
  checkTracked(repo, names, preflight);
  const matches = candidates(item.topic);
  if (!matches.length) throw new Error('沒有符合 ' + accepted.join('／') + ' 清理條件的同 repo 同主題封存');
  const covered = [];
  let known, firstFailure;
  for (const state of matches) {
    try {
      const proof = await archiveCoverage(state, worktrees);
      if (!known) known = proof.hashes;
      else for (const hash of proof.hashes) known.add(hash);
      covered.push({ state, version: proof.version });
    } catch (error) {
      firstFailure ??= state.archive + '：' + error.message;
    }
  }
  if (!covered.length) throw new Error('同主題封存皆未通過核對。' + firstFailure);
  item.coveredBy = covered.map(c => c.state.archive);
  const missing = await missingSourceCount(item.path, before.files, known);
  if (missing) throw new Error('有 ' + missing + ' 個證據檔的內容不在已核對的封存裡');
  item.action = 'prune';
  item.reason = accepted.length > 1 ? '證據內容全部收在本機封存庫的封存中' : '證據內容全部收在已上傳並確認的封存中';
  return { item, roots, names, before, covered };
}

const maxBatchTopics = 4;

function applyVerifiedTopic({ item, roots, names, before, covered }, latest, repo) {
  let byArchive;
  for (const [i, { state, version }] of covered.entries()) {
    let current = latest[i];
    // The two replays usually have the same order. An ineligible or changed
    // entry can shift positions, so resolve mismatches by archive identity.
    if (current?.archive !== state.archive) {
      byArchive ??= new Map(latest.map(s => [archiveKey(s.archive), s]));
      current = byArchive.get(archiveKey(state.archive));
    }
    if (!sameProof(state, current) ||
        !sameVersion(version, stat(state.archive))) throw new Error('封存檔或索引狀態已變動，請重試');
    checkPhysical(state.archive);
  }
  applyPrune(repo, item.path, roots, names, before);
  item.action = 'pruned';
}

function keepItem(item, error) {
  if (error instanceof PruneFailure) throw error;
  item.action = 'keep';
  item.reason = error.message;
}

function reusableIndex(version) {
  return version?.isFile() && version.nlink === 1n && version.size > 0n && version.dev > 0n && version.ino > 0n &&
    typeof version.mtimeNs === 'bigint' && typeof version.ctimeNs === 'bigint';
}

function indexVersion(index) {
  try { return stat(index); } catch { return undefined; }
}

function indexUnchanged(index, version) {
  const current = indexVersion(index);
  return version && current?.nlink === 1n && sameVersion(version, current);
}

async function applyBatch(pending, context) {
  const { index } = context;
  let next = 0;
  while (next < pending.length) {
    const first = next;
    try {
      await withIndexLock(index, async version => {
        const cached = context.indexCache;
        const reusable = reusableIndex(version);
        // Even a same-inode, same-size rewrite can retain both timestamps between locks.
        let latest;
        if (cached && reusable && sameVersion(cached.version, version)) {
          const input = fs.createReadStream(index, { ...sequentialReadOptions(version.size), end: Number(version.size) - 1 });
          if (await hashStream(input) === cached.sha256) latest = cached;
        }
        latest ??= await readCandidates(index, context.worktrees[0], context.accepted,
          reusable ? context.topics : pending.slice(next), version, undefined, version);
        if (!indexUnchanged(index, version)) throw new Error('封存索引已變動，請重試');
        context.indexCache = reusable ? latest : null;
        const deadline = performance.now() + 1000;
        do {
          const plan = pending[next++];
          try { applyVerifiedTopic(plan, latest.candidates(plan.item.topic), context.repo); }
          catch (error) { keepItem(plan.item, error); }
          // Writers using the index lock cannot invalidate this read. Yield between
          // topics after a slow deletion or if the index was edited outside the lock.
        } while (next < pending.length && performance.now() < deadline && indexUnchanged(index, version));
      }, { bigint: true });
    } catch (error) {
      if (next !== first) throw error; // Partial deletion or lock release failure: stop with its original error.
      keepItem(pending[next++].item, error);
    }
  }
  pending.length = 0;
}

function compactSummary(summary) {
  const reasonIndexes = new Map();
  const items = summary.items.map(({ topic, action, bytes, reason, coveredBy }) => {
    if (!reasonIndexes.has(reason)) reasonIndexes.set(reason, reasonIndexes.size);
    const item = { topic, action, bytes, reasonIndex: reasonIndexes.get(reason) };
    if (coveredBy.length) item.coveredBy = coveredBy;
    return item;
  });
  return { ...summary, reasons: [...reasonIndexes.keys()], items };
}

export async function pruneCommand(args) {
  const { values } = parseArgs({ args, options: {
    repo: { type: 'string' }, 'archive-root': { type: 'string' }, apply: { type: 'boolean' }, 'allow-local-only': { type: 'boolean' },
    topic: { type: 'string', multiple: true }, compact: { type: 'boolean' },
  } });
  if (!values.repo) throw new Error('請以 --repo 指定工作區');
  if (values.topic?.length > 1) throw new Error('--topic 只能指定一個主題目錄');
  const topicName = values.topic?.[0];
  const { repo, worktrees } = repository(path.resolve(values.repo));
  const bdd = path.join(repo, '.bdd');
  const applied = Boolean(values.apply);
  const summary = { repo, applied, items: [] };
  const tree = stat(bdd);
  if (!tree && topicName !== undefined) throw new Error('找不到 .bdd 目錄，無法選取 --topic：' + topicName);
  if (tree) {
    if (!tree.isDirectory()) throw new Error('.bdd 不是一般目錄：' + bdd);
    checkPhysical(bdd);
    const directories = fs.readdirSync(bdd, { withFileTypes: true }).filter(dir =>
      (dir.isDirectory() || dir.isSymbolicLink()) && dir.name.toLowerCase() !== 'modules' &&
      (topicName === undefined || dir.name === topicName));
    if (topicName !== undefined && !directories.length) throw new Error('找不到 --topic 指定的 .bdd 主題目錄：' + topicName);
    const { root } = resolveArchiveRoot({ archiveRoot: values['archive-root'], outputDir: path.join(bdd, '_'), worktrees });
    const index = path.join(root, 'index.jsonl');
    await outsideWorktrees(root, worktrees);
    const accepted = values['allow-local-only'] ? ['uploaded-verified', 'uploaded', 'local-only'] : ['uploaded-verified'];
    const topics = [], pending = [];
    summary.archiveRoot = root;
    summary.prunableBytes = 0;
    for (const dir of directories) {
      const topic = path.join(bdd, dir.name);
      const item = { topic: dir.name, path: topic, bytes: 0, action: 'keep', reason: '', coveredBy: [] };
      try {
        checkPhysical(topic, dir);
        const roots = evidenceRoots(topic);
        if (!roots.length) continue;
        topics.push({ item, roots, names: evidencePaths(repo, topic, roots) });
      } catch (error) {
        keepItem(item, error);
      }
      summary.items.push(item);
    }
    const version = applied && topics.length ? indexVersion(index) : null;
    // A reusable version already establishes the regular, single-link index required for replay.
    const initial = await readCandidates(index, worktrees[0], accepted, topics, version, topicName,
      reusableIndex(version) ? version : undefined);
    const indexCache = initial.sha256 && indexUnchanged(index, version) ? initial : null;
    const context = { repo, worktrees, candidates: initial.candidates, index, accepted, topics, indexCache };
    const preflight = await trackedPreflight(repo, topics);
    for (const topic of topics) {
      try {
        const plan = await assess(topic, context, preflight);
        if (applied) pending.push(plan);
      } catch (error) {
        keepItem(topic.item, error);
      }
      if (pending.length === maxBatchTopics) await applyBatch(pending, context);
    }
    await applyBatch(pending, context);
    for (const item of summary.items) if (item.action !== 'keep') summary.prunableBytes += item.bytes;
  }
  console.log(JSON.stringify(values.compact ? compactSummary(summary) : summary));
  return 0;
}
