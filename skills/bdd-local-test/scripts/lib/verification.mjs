import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { captureApprovedRevision } from './approved-revision.mjs';
import { hasEngineeringCoverage, validateEngineeringChecks } from './engineering-checks.mjs';
import { readGitBlobs } from './git-blobs.mjs';
import { commit, repoRoot } from './git-changes.mjs';
import { checkScenarioIds, declaredScenarioIds, parseFeature, readFeature } from './module-index.mjs';
import { readContract } from './parallel-contracts.mjs';
import { checkoutMetadata, git, repoIdentity, treeEntriesAt, dirtyPaths, selectedCommitPaths, testedChanges, commitInfo, mapCommits, isAncestor } from './verification-git.mjs';
import { captureWorktreeSnapshot, pinWorktreeSnapshot } from './worktree-snapshot.mjs';

function readDocument(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const doc = JSON.parse(raw.replace(/^\uFEFF/, ''));
  if (!Array.isArray(doc?.rounds)) throw new Error('verification.json 的 rounds 必須是陣列');
  return doc;
}

export function readVerificationRound(args) {
  const string = { type: 'string' };
  const { values } = parseArgs({ args, options: {
    file: string, index: string, head: string, part: { type: 'string', default: 'round' },
  } });
  if (!values.file || !values.head) throw new Error('請以 --file 與 --head 指定回執的驗證紀錄及受測 HEAD');
  const index = Number(values.index);
  if (!Number.isSafeInteger(index) || index < 0 || String(index) !== values.index) throw new Error('roundIndex 無效');
  const doc = readDocument(values.file);
  if (!doc) throw new Error('找不到驗證紀錄：' + values.file);
  if (index >= doc.rounds.length) throw new Error('roundIndex 無效');
  const round = doc.rounds[index];
  if (round?.head !== values.head) throw new Error('受測 HEAD 與回執不符');
  if (values.part === 'round') {
    console.log(JSON.stringify(round));
    return 0;
  }
  const parts = {
    commits: ['commits'],
    scenarios: ['scenarios'],
    files: ['files', 'fileModes', 'fileScope', 'base', 'baseRef', 'dirtyPaths'],
    engineering: ['engineeringChecks', 'engineeringSources'],
  };
  if (!Object.hasOwn(parts, values.part)) throw new Error('--part 須為 round、commits、scenarios、files 或 engineering');
  const result = { roundIndex: index, head: round.head };
  for (const field of parts[values.part]) result[field] = round[field];
  console.log(JSON.stringify(result));
  return 0;
}

// Cooperating writers append under the same lock. Rename publishes the complete
// JSON in one filesystem operation, so readers see either the old or new rounds.
async function appendRound(file, round, root) {
  const lock = file + '.lock';
  const deadline = Date.now() + 10000;
  let fd;
  while (fd === undefined) {
    try { fd = fs.openSync(lock, 'wx', 0o600); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (Date.now() >= deadline) throw new Error('驗證紀錄鎖定中。若寫入程序仍在執行，請等待後重試。若程序已終止，先備份並檢查此鎖檔的未發布紀錄，再移走鎖檔重試：' + lock);
      await delay(40);
    }
  }
  let published = false;
  try {
    const doc = readDocument(file) ?? { rounds: [] };
    doc.rounds.push(round);
    fs.writeFileSync(fd, JSON.stringify(doc, null, 2) + '\n');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    if (round.worktreeSnapshot) pinWorktreeSnapshot(root, round.worktreeSnapshot);
    fs.renameSync(lock, file);
    published = true;
    return doc.rounds.length - 1;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (!published) fs.unlinkSync(lock);
  }
}

function recordedAt(now) {
  const pad = n => String(n).padStart(2, '0');
  const offset = -now.getTimezoneOffset();
  const zone = (offset < 0 ? '-' : '+') + pad(Math.floor(Math.abs(offset) / 60)) + ':' + pad(Math.abs(offset) % 60);
  const day = [now.getFullYear(), pad(now.getMonth() + 1), pad(now.getDate())].join('-');
  return day + ' ' + [now.getHours(), now.getMinutes(), now.getSeconds()].map(pad).join(':') + ' ' + zone;
}

function scenarioSelections(entries, role) {
  return (entries || []).flatMap(v => v.split(';')).map(s => s.trim()).filter(Boolean).map(entry => {
    const separator = entry.indexOf('::');
    const rel = (separator === -1 ? entry : entry.slice(0, separator)).replaceAll('\\', '/').replace(/^\.\//, '');
    if (!rel || path.isAbsolute(rel) || path.win32.isAbsolute(rel) || rel.split('/').includes('..')) {
      throw new Error('情境檔必須使用 repo 相對路徑：' + rel);
    }
    const ids = separator === -1 ? null : entry.slice(separator + 2).split(/[,\s]+/).filter(Boolean);
    return { path: rel, ids, role };
  });
}

function historicalScenarioIds(root, selections, { blobs, sizes }) {
  const entries = new Map();
  for (const { path: file } of selections) {
    const oid = blobs[file];
    if (sizes[file] !== null) entries.set(oid, { oid, size: sizes[file], file });
  }
  const ids = new Map();
  for (const { oid, bytes } of readGitBlobs(root, entries.values())) {
    ids.set(oid, declaredScenarioIds(parseFeature(bytes, entries.get(oid).file)));
  }
  return ids;
}

function sameFeatureVersion(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function workingScenarioIds(root, rel, cache) {
  const file = path.join(root, rel);
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isFile()) throw new Error('找不到情境檔：' + rel);
  if (!cache.has(rel)) return declaredScenarioIds(readFeature(file, root));
  const cached = cache.get(rel);
  if (cached && sameFeatureVersion(cached.stat, stat)) return cached.ids;

  const fd = fs.openSync(file, 'r');
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    const ids = declaredScenarioIds(parseFeature(fs.readFileSync(fd), rel));
    // Bind the cached IDs to the file actually read, including a symlink's target.
    const stable = sameFeatureVersion(before, fs.fstatSync(fd, { bigint: true }));
    cache.set(rel, stable ? { stat: before, ids } : null);
    return ids;
  } finally {
    fs.closeSync(fd);
  }
}

function scenarioRecords(root, selections, tree, historicalHead) {
  const historical = historicalHead ? historicalScenarioIds(root, selections, tree) : null;
  const working = new Map();
  if (!historical) {
    const seen = new Set();
    for (const { path } of selections) {
      if (seen.has(path)) working.set(path, null);
      seen.add(path);
    }
  }
  return selections.map(({ path: rel, ids, role }) => {
    const blob = tree.blobs[rel];
    let available;
    if (historical) {
      // Non-blobs, missing files and legacy path spellings retain Git's revision:path semantics.
      available = historical.get(blob) ?? declaredScenarioIds(parseFeature(
        git(root, ['cat-file', 'blob', historicalHead + ':' + rel]), rel));
    } else {
      available = workingScenarioIds(root, rel, working);
    }
    if (ids !== null) checkScenarioIds(available, ids, rel);
    return { path: rel, blob, ids: ids ?? [...available], role };
  });
}

function intOption(value, name) {
  if (!/^[+-]?\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('--' + name + ' 必須為整數');
  return Number(value);
}

function assignedSources(file, ids, root, currentHead, head) {
  const { target, engineeringChecks = [] } = readContract(file, 'assignment');
  const checkout = fs.realpathSync.native(root);
  const exactWorkDir = target.workDir === root && root === checkout;
  if (target.head !== head || currentHead !== head || !path.isAbsolute(target.repo) || !path.isAbsolute(target.workDir) ||
      fs.realpathSync.native(target.repo) !== checkout ||
      fs.realpathSync.native(exactWorkDir ? root : repoRoot(target.workDir)) !== checkout) {
    throw new Error('--engineering-assignment 的 checkout 與受測 HEAD 須符合目前工作區');
  }
  // The assignment carries the paths from the batch selection, including paths since deleted from HEAD.
  validateEngineeringChecks(engineeringChecks, engineeringChecks.map(check => check.path));
  const paths = new Map(engineeringChecks.map(check => [check.id, check.path]));
  return ids.map(id => {
    if (!paths.has(id)) throw new Error('派工未指定工程檢查：' + id);
    return { id, path: paths.get(id) };
  });
}

async function record(file, opts) {
  const result = Object.fromEntries(['passed', 'failed', 'blocked', 'not-run'].map(name => {
    const count = intOption(opts[name] ?? '0', name);
    if (count < 0) throw new Error('--' + name + ' 必須為非負整數');
    return [name === 'not-run' ? 'notRun' : name, count];
  }));
  const checkout = checkoutMetadata('.', { forWorktreeSnapshot: !opts.head || opts.head === 'HEAD' });
  const { root, head: currentHead, branch } = checkout;
  const resolveCommit = ref => ref === 'HEAD' ? currentHead : commit(root, ref);
  const head = resolveCommit(opts.head || 'HEAD');
  const sources = opts['engineering-assignment']
    ? assignedSources(opts['engineering-assignment'], opts['engineering-check'], root, currentHead, head) : [];
  let revision;
  if (opts['capture-revision']) {
    // A clean status pinned to this HEAD already describes the initial revision.
    revision = checkout.status?.head === head && checkout.status.entries.length === 0
      ? { head, dirtySha256: null } : captureApprovedRevision(root);
    if (revision.head !== head) throw new Error('記錄受測快照時，指定的 HEAD 須與實際 checkout 相同');
  }
  const base = opts.base ? resolveCommit(opts.base) : null;
  const refs = (opts.commits || []).flatMap(s => s.split(/[,\s]+/)).filter(Boolean);
  const subjects = new Map();
  const changes = testedChanges(root, refs, base, head, { resolved: true, subjects });
  const paths = [...new Set([...changes.paths, ...sources.map(s => s.path)])];
  const selections = [
    ...scenarioSelections(opts['changed-scenarios'], 'changed'),
    ...scenarioSelections(opts['regression-scenarios'], 'regression'),
  ];
  const historicalHead = selections.length && head !== currentHead ? head : null;
  const allPaths = [...paths, ...selections.map(s => s.path)];
  const tree = treeEntriesAt(root, head, allPaths, { includeSizes: Boolean(historicalHead) });
  const { blobs, modes } = tree;
  const scenarios = scenarioRecords(root, selections, tree, historicalHead);
  const round = {
    recordedAt: recordedAt(new Date()), repo: repoIdentity(root), branch,
    head, base, baseRef: opts.base || '', dirtyPaths: dirtyPaths(root, allPaths), commits: await commitInfo(root, changes.shas, subjects),
    fileScope: refs.length ? 'commits-first-parent' : 'base',
    fileModes: modes,
    files: Object.fromEntries(paths.map(p => [p, blobs[p]])), scenarios, result, note: opts.note || '',
  };
  if (opts['engineering-check']) round.engineeringChecks = opts['engineering-check'];
  if (sources.length) round.engineeringSources = sources;
  if (revision) round.revision = revision;
  if (head === currentHead) {
    round.worktreeSnapshot = captureWorktreeSnapshot(root, head, file, opts.issue, checkout, revision);
  }
  const roundIndex = await appendRound(file, round, root);
  if (!opts.brief) return round;
  return {
    verificationPath: path.resolve(file), roundIndex, head, result, dirtyPathCount: round.dirtyPaths.length,
    dirtySha256: revision?.dirtySha256,
  };
}

const normalizedUrl = url => url.trim().toLowerCase().replace(/\/+$/, '').replace(/\.git$/, '');

function checkedScope(root, last, sameRepo, reasons) {
  if (!sameRepo || last.fileScope === 'base' || last.fileScope === 'commits-first-parent') return last;
  try {
    const selected = last.commits.map(c => c.sha);
    let paths;
    if (!last.fileScope && last.base) {
      // Older records also kept a base when explicit commits overrode --base.
      if (!/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(last.base)) throw new Error('基準 SHA 無效');
      const range = testedChanges(root, [], last.base, last.head);
      const ids = new Set(selected);
      if (ids.size === range.shas.length && range.shas.every(sha => ids.has(sha))) paths = range.paths;
    }
    paths ??= selectedCommitPaths(root, selected);
    const omitted = paths.filter(p => !Object.hasOwn(last.files, p));
    if (!omitted.length) return last;
    // Committed blobs are recoverable. The omitted paths' working-tree state
    // at test time was never captured, even if their committed blobs still match.
    reasons.push('舊驗證紀錄未涵蓋以下受測路徑，無法確認實測當時的工作區狀態：' + omitted.join('、'));
    const { blobs, modes } = treeEntriesAt(root, last.head, omitted);
    return { ...last, files: { ...last.files, ...blobs }, fileModes: last.fileModes && { ...last.fileModes, ...modes } };
  } catch (error) {
    reasons.push('無法重建舊驗證紀錄的受測範圍：' + error.message);
    return last;
  }
}

async function check(last, depth) {
  if (!last?.repo || typeof last.repo.url !== 'string' || !Array.isArray(last.commits) ||
      !last.files || typeof last.files !== 'object' || Array.isArray(last.files) ||
      !/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(last.head)) throw new Error('verification.json 缺少有效的版本紀錄');
  const { root, head, branch } = checkoutMetadata('.');
  const repo = repoIdentity(root);
  const reasons = [];
  if (!hasEngineeringCoverage(last)) reasons.push('工程檢查缺少對應的受測來源與檔案版本，請依派工重新驗證');
  const sameUrl = normalizedUrl(repo.url) === normalizedUrl(last.repo.url);
  const sameRepo = sameUrl && (repo.url || last.repo.name === repo.name);
  if (!sameRepo) reasons.push('repo 不同：紀錄於 ' + last.repo.name + '（' + last.repo.url + '），目前為 ' + repo.name + '（' + repo.url + '）');
  const mapping = await mapCommits(root, head, last, depth);
  const testedHead = mapping.find(entry => entry.source === last.head);
  const descended = head === last.head || (testedHead ? testedHead.status === 'same' : isAncestor(root, last.head, head));
  if (!descended) reasons.push('目前 HEAD 並非由受測版本前進');
  const cherry = mapping.filter(m => m.status === 'patch');
  const sameSubject = mapping.filter(m => m.status === 'subject');
  const missing = mapping.filter(m => m.status === 'missing');
  if (cherry.length) reasons.push(cherry.length + ' 個受測 commit 以 cherry-pick 形式存在（SHA 不同、內容相同）');
  if (sameSubject.length) reasons.push(sameSubject.length + ' 個受測 commit 僅標題相符，須比對內容：' + sameSubject.map(m => m.subject).join('；'));
  if (missing.length) reasons.push(missing.length + ' 個受測 commit 在搜尋範圍內找不到對應：' + missing.map(m => m.subject).join('；'));
  const scenarios = last.scenarios ?? [];
  const { files: recordedFiles, fileModes } = checkedScope(root, last, sameRepo, reasons);
  const files = Object.keys(recordedFiles);
  const paths = [...files, ...scenarios.map(s => s.path)];
  const { blobs, modes } = treeEntriesAt(root, head, paths);
  // Older rounds stored only object IDs. Recover the modes from their immutable tested tree.
  let recordedModes = fileModes;
  if (!recordedModes && (descended || git(root, ['cat-file', '-e', last.head + '^{commit}'], [0, 1, 128]) !== null)) {
    recordedModes = head === last.head ? modes : treeEntriesAt(root, last.head, paths).modes;
  }
  const modeChanged = p => recordedModes && recordedModes[p] !== modes[p];
  const changedFiles = files.filter(p => recordedFiles[p] !== blobs[p] || (blobs[p] !== null && modeChanged(p)));
  const changedScenarios = scenarios.filter(s => !s.blob || s.blob !== blobs[s.path] || modeChanged(s.path)).map(s => s.path);
  const dirty = dirtyPaths(root, paths);
  if (changedScenarios.length) reasons.push(changedScenarios.length + ' 個情境檔與受測時不同或受測時未提交：' + changedScenarios.join('、'));
  if (changedFiles.length) reasons.push(changedFiles.length + ' 個受測檔案的內容或檔案模式與受測時不同');
  if (dirty.length) reasons.push(dirty.length + ' 個受測檔案有未提交異動');
  if (last.dirtyPaths?.length) reasons.push('記錄時有未提交異動：' + last.dirtyPaths.join('、'));
  else if (last.revision?.dirtySha256) reasons.push('實測快照包含未提交內容，無法從 commit 確認相同的受測版本');
  return {
    verdict: reasons.length ? 'rerun' : head === last.head ? 'current' : 'still-valid', reasons,
    recorded: { repo: last.repo, branch: last.branch, head: last.head, recordedAt: last.recordedAt, result: last.result },
    current: { repo, branch, head },
    commits: mapping, changedFiles, changedScenarios, dirtyPaths: dirty,
  };
}

export function briefCheck(result, briefRerun, file, roundIndex, compactRound) {
  const { commits, ...diagnostics } = result;
  if (result.verdict !== 'rerun') {
    const { verdict, recorded, current } = result;
    return { verdict, recorded, current, sameCommitCount: commits.length };
  }
  if (compactRound) {
    const commitMatches = { missing: [], patch: [], subject: [] };
    for (const [index, { status, target }] of commits.entries()) {
      if (status === 'missing') commitMatches.missing.push(index);
      else if (status !== 'same') commitMatches[status].push([index, target]);
    }
    const roundSha256 = createHash('sha256').update(JSON.stringify(compactRound)).digest('hex');
    return { ...diagnostics, verificationPath: path.resolve(file), roundIndex, roundSha256, commitMatches };
  }
  if (!briefRerun || !commits.some(entry => entry.status === 'same')) return result;
  const commitExceptions = [];
  for (const [index, entry] of commits.entries()) {
    if (entry.status !== 'same') commitExceptions.push({ index, ...entry });
  }
  return {
    ...diagnostics, verificationPath: path.resolve(file), roundIndex,
    sameCommitCount: commits.length - commitExceptions.length, commitExceptions,
  };
}

export async function verificationCommand(args) {
  const str = { type: 'string' };
  const list = { type: 'string', multiple: true };
  const flag = { type: 'boolean' };
  const { values: v } = parseArgs({ args, options: {
    dir: str, record: flag, check: flag, brief: flag, 'brief-rerun': flag, 'compact-rerun': flag, 'capture-revision': flag,
    issue: str, base: str, commits: list, head: str, passed: str, failed: str,
    blocked: str, 'not-run': str, note: str, 'changed-scenarios': list, 'regression-scenarios': list,
    'engineering-check': list, 'engineering-assignment': str, 'search-depth': str,
  } });
  if (!v.dir || Boolean(v.record) === Boolean(v.check)) throw new Error('請指定 --dir，並擇一指定 --record 或 --check');
  if (v['brief-rerun'] && !v.check) throw new Error('--brief-rerun 適用於 --check');
  if (v['compact-rerun'] && !v.check) throw new Error('--compact-rerun 適用於 --check');
  if (v.issue !== undefined && (!v.record || !/^\d+$/.test(v.issue))) throw new Error('--issue 須與 --record 一起指定數字單號');
  if (v['capture-revision'] && !v.record) throw new Error('--capture-revision 適用於 --record');
  const checks = v['engineering-check'];
  if (checks && (!v.record || new Set(checks).size !== checks.length || checks.some(id => !id || id !== id.trim() || /[\r\n]/.test(id)))) {
    throw new Error('--engineering-check 須搭配 --record，且 ID 必須非空、無首尾空白且不可重複');
  }
  if (v['engineering-assignment'] !== undefined && (!v['engineering-assignment'] || !v.record || !checks?.length)) {
    throw new Error('--engineering-assignment 須與 --record 及 --engineering-check 一併使用');
  }
  const file = path.join(v.dir, 'verification.json');
  if (v.record) {
    console.log(JSON.stringify(await record(file, v)));
    return 0;
  }
  const doc = readDocument(file);
  if (!doc) {
    console.log(JSON.stringify({ verdict: 'no-record', reasons: ['找不到 ' + file + '，視為從未記錄，須重新驗證'] }));
    return 2;
  }
  const depth = intOption(v['search-depth'] ?? '3000', 'search-depth');
  const round = doc.rounds.at(-1);
  const result = await check(round, depth);
  const output = v.brief || v['brief-rerun'] || v['compact-rerun']
    ? briefCheck(result, v['brief-rerun'], file, doc.rounds.length - 1, v['compact-rerun'] ? round : undefined)
    : result;
  console.log(JSON.stringify(output));
  return result.verdict === 'rerun' ? 1 : 0;
}
