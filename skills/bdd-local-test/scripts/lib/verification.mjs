import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { captureApprovedRevision } from './approved-revision.mjs';
import { hasEngineeringCoverage, validateEngineeringChecks } from './engineering-checks.mjs';
import { readGitBlob, readGitBlobs } from './git-blobs.mjs';
import { commit, repoRoot } from './git-changes.mjs';
import { checkScenarioIds, readDeclaredScenarioIds } from './module-index.mjs';
import { checkoutMetadata, git, recordRepoIdentity, repoIdentity, safeRemoteUrl, sameRemoteUrl, treeEntriesAt, dirtyPaths, selectedCommitPaths, testedChanges, commitInfo, mapCommits, reachableCommits } from './verification-git.mjs';
import { captureWorktreeSnapshot, pinWorktreeSnapshot } from './worktree-snapshot.mjs';
import { parseVerificationIndex, readVerificationDocument, verifiedRound } from './verification-round.mjs';
export { readVerificationRound } from './verification-round.mjs';

/** 同一把鎖內發布完整紀錄。調度管線僅允許首次存證，發布前再確認授權及原件。 */
async function appendRound(file, round, root, beforeAppend) {
  const lock = file + '.lock';
  const deadline = Date.now() + 10000;
  let fd;
  while (fd === undefined) {
    try { fd = fs.openSync(lock, 'wx', 0o600); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      // 管線只准首次發布，若另一寫入者已取得鎖，禁止等候後沿用鎖前的版本。
      if (beforeAppend) throw Error('存證進行中，請重新核對本輪狀態');
      if (Date.now() >= deadline) throw new Error('驗證紀錄鎖定中。若寫入程序仍在執行，請等待後重試。若程序已終止，先備份並檢查此鎖檔的未發布紀錄，再移走鎖檔重試：' + lock);
      await delay(40);
    }
  }
  let owned, published = false;
  try {
    owned = fs.fstatSync(fd, { bigint: true });
    if (beforeAppend && fs.lstatSync(file, { throwIfNoEntry: false })) throw Error('已有驗證紀錄');
    let source, previous;
    try { source = fs.openSync(file, 'r'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    let doc = { rounds: [] };
    if (source !== undefined) {
      try {
        previous = fs.fstatSync(source, { bigint: true });
        doc = readVerificationDocument(source);
        if (doc.rounds.some(item => typeof item?.repo?.url === 'string' && safeRemoteUrl(item.repo.url) !== item.repo.url)) {
          throw new Error('既有驗證紀錄含敏感遠端網址，請保護原件並改用新的輸出目錄');
        }
      } finally { fs.closeSync(source); }
    }
    doc.rounds.push(round);
    fs.writeFileSync(fd, JSON.stringify(doc, null, 2) + '\n');
    fs.fsyncSync(fd);
    if (round.worktreeSnapshot) pinWorktreeSnapshot(root, round.worktreeSnapshot);
    const current = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
    if (previous ? !current || !sameFileVersion(previous, current) : current) {
      throw new Error('寫入期間驗證紀錄已變更，請重試：' + file);
    }
    const staged = fs.lstatSync(lock, { bigint: true, throwIfNoEntry: false });
    if (!staged || staged.ino !== owned.ino || staged.dev !== owned.dev || !staged.isFile()) {
      throw new Error('驗證紀錄鎖檔已更換，請重試：' + lock);
    }
    beforeAppend?.(round);
    fs.renameSync(lock, file);
    published = true;
    return doc.rounds.length - 1;
  } finally {
    try {
      if (!published && owned) {
        const current = fs.lstatSync(lock, { bigint: true, throwIfNoEntry: false });
        if (current?.isFile() && current.dev === owned.dev && current.ino === owned.ino) fs.unlinkSync(lock);
      }
    } finally { fs.closeSync(fd); }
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
    if (sizes[file] !== null && !entries.has(oid)) entries.set(oid, { oid, size: sizes[file] });
  }
  const ids = new Map();
  for (const { oid, bytes } of readGitBlobs(root, entries.values())) {
    ids.set(oid, readDeclaredScenarioIds(bytes));
  }
  return ids;
}

function sameFileVersion(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function workingScenarioIds(root, rel, cache) {
  const name = path.join(root, rel);
  let file;
  try { file = fs.realpathSync.native(name); }
  catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new Error('找不到情境檔：' + rel);
    throw error;
  }
  const relative = path.relative(root, file);
  if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) {
    throw new Error('情境檔解析至 checkout 以外：' + rel);
  }
  const changed = () => new Error('讀取期間情境檔已變更：' + rel);
  const cached = cache?.get(file);
  if (cached && sameFileVersion(cached.stat, fs.statSync(file, { bigint: true })) &&
      fs.realpathSync.native(name) === file) return cached.ids;
  // A named pipe is not a Feature and must not block the verification command.
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile()) throw new Error('找不到情境檔：' + rel);
    const ids = readDeclaredScenarioIds(fs.readFileSync(fd));
    if (fs.realpathSync.native(name) !== file || !sameFileVersion(stat, fs.statSync(file, { bigint: true }))) throw changed();
    if (stat.ino !== 0n) cache?.set(file, { stat, ids });
    return ids;
  } finally {
    fs.closeSync(fd);
  }
}

function scenarioRecords(root, selections, tree, historicalHead) {
  if (!selections.length) return [];
  const historical = historicalHead ? historicalScenarioIds(root, selections, tree) : null;
  let legacyPaths;
  if (!historical) root = fs.realpathSync.native(root);
  const working = !historical && selections.length > 1 ? new Map() : undefined;
  return selections.map(({ path: rel, ids, role }) => {
    const blob = tree.blobs[rel];
    let available;
    if (historical) {
      // Non-blobs, missing files and legacy path spellings retain Git's revision:path semantics.
      available = historical.get(blob) ?? legacyPaths?.get(rel);
      if (!available) {
        available = readDeclaredScenarioIds(readGitBlob(root, historicalHead + ':' + rel));
        (legacyPaths ??= new Map()).set(rel, available);
      }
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

async function assignedSources(file, ids, root, currentHead, head) {
  const { readContract } = await import('./parallel-contracts.mjs');
  const { target, engineeringChecks = [] } = readContract(file, 'assignment');
  const checkout = fs.realpathSync.native(root);
  const exactWorkDir = target.workDir === target.repo || (target.workDir === root && root === checkout);
  if (target.head !== head || currentHead !== head || !path.isAbsolute(target.repo) || !path.isAbsolute(target.workDir) ||
      fs.realpathSync.native(target.repo) !== checkout ||
      (!exactWorkDir && fs.realpathSync.native(repoRoot(target.workDir)) !== checkout)) {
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

/** 依受測版本擷取工程來源、情境及工作樹快照，完成發布才回傳回執。 */
async function record(file, opts) {
  const result = Object.fromEntries(['passed', 'failed', 'blocked', 'not-run'].map(name => {
    const count = intOption(opts[name] ?? '0', name);
    if (count < 0) throw new Error('--' + name + ' 必須為非負整數');
    return [name === 'not-run' ? 'notRun' : name, count];
  }));
  const selections = [
    ...scenarioSelections(opts['changed-scenarios'], 'changed'),
    ...scenarioSelections(opts['regression-scenarios'], 'regression'),
  ];
  const selectedRefs = (opts.commits || []).flatMap(s => s.split(/[,\s]+/)).filter(Boolean);
  if (!opts.base && !selectedRefs.length) throw new Error('記錄模式需要 --base 或 --commits');
  const checkout = checkoutMetadata('.', {
    forWorktreeSnapshot: !opts.head || opts.head === 'HEAD', testedRef: opts.head,
    baseRef: opts.base === opts.head ? undefined : opts.base,
  });
  const { root, head: currentHead, branch } = checkout;
  const resolveCommit = ref => {
    if (ref === 'HEAD' || ref === currentHead) return currentHead;
    return ref === opts.base && checkout.base ? checkout.base : commit(root, ref);
  };
  const head = checkout.testedHead ?? resolveCommit(opts.head || 'HEAD');
  const sources = opts['engineering-assignment']
    ? await assignedSources(opts['engineering-assignment'], opts['engineering-check'], root, currentHead, head) : [];
  let revision;
  const cleanCapture = opts['capture-revision'] && head === currentHead &&
    checkout.status?.head === head && checkout.status.entries.length === 0;
  if (opts['capture-revision']) {
    revision = cleanCapture ? { head, dirtySha256: null } : captureApprovedRevision(root);
    if (revision.head !== head) throw new Error('記錄受測快照時，指定的 HEAD 須與實際 checkout 相同');
  }
  const base = opts.base ? (opts.base === opts.head ? head : resolveCommit(opts.base)) : null;
  const refs = selectedRefs.map(ref => ref === 'HEAD' ? currentHead : ref);
  const subjects = new Map();
  const emptyCommits = new Set();
  const changes = testedChanges(root, refs, base, head, { resolved: true, subjects, emptyCommits });
  const paths = new Set(changes.paths);
  for (const source of sources) paths.add(source.path);
  const historicalHead = selections.length && head !== currentHead ? head : null;
  const allPaths = selections.length ? new Set(paths) : paths;
  const includeSizes = historicalHead && new Set();
  for (const selection of selections) {
    allPaths.add(selection.path);
    includeSizes?.add(selection.path);
  }
  // 僅重疊獨立的唯讀查詢。快照與發布前的版本查驗仍依序執行。
  const [repo, tree] = cleanCapture && !selections.length && allPaths.size
    ? await Promise.all([recordRepoIdentity(root), (async () => treeEntriesAt(root, head, allPaths))()])
    : [undefined, treeEntriesAt(root, head, allPaths, { includeSizes })];
  const { blobs, modes } = tree;
  const scenarios = scenarioRecords(root, selections, tree, historicalHead);
  // Current HEAD snapshots check all index flags before publication.
  const hiddenPaths = head === currentHead ? undefined : new Set();
  // 首尾兩次完整狀態涵蓋 HEAD 的一般追蹤檔。情境讀取、目錄、忽略檔與缺件仍須逐路徑核對。
  const coveredByStatus = cleanCapture && !selections.length &&
    [...allPaths].every(name => modes[name] === '100644' || modes[name] === '100755');
  const dirty = coveredByStatus ? [] : dirtyPaths(root, allPaths, hiddenPaths);
  if (hiddenPaths?.size) throw new Error('受測路徑含有 assume-unchanged 或 skip-worktree：' + [...hiddenPaths].join('、'));
  const round = {
    recordedAt: recordedAt(new Date()), repo: repo ?? repoIdentity(root), branch,
    head, base, baseRef: opts.base || '', dirtyPaths: dirty, commits: await commitInfo(root, changes.shas, subjects, emptyCommits),
    fileScope: refs.length ? 'commits-first-parent' : 'base',
    fileModes: modes,
    files: allPaths.size === paths.size && Object.keys(blobs).length === paths.size
      ? blobs : Object.fromEntries(Array.from(paths, p => [p, blobs[p]])),
    scenarios, result, note: opts.note || '',
  };
  if (opts['engineering-check']) round.engineeringChecks = opts['engineering-check'];
  if (sources.length) round.engineeringSources = sources;
  if (revision) round.revision = revision;
  if (head === currentHead) {
    round.worktreeSnapshot = captureWorktreeSnapshot(root, head, file, opts.issue, checkout, revision);
  }
  const roundIndex = await appendRound(file, round, root, opts.beforeAppend);
  if (!opts.brief) return round;
  return {
    verificationPath: path.resolve(file), roundIndex, head, result, dirtyPathCount: round.dirtyPaths.length,
    dirtySha256: revision?.dirtySha256,
  };
}

function checkedScope(root, last, sameRepo, reasons) {
  if (!sameRepo || last.fileScope === 'base' || last.fileScope === 'commits-first-parent') return last;
  try {
    const selected = last.commits.map(c => c.sha);
    let paths;
    if (!last.fileScope && last.base) {
      // Older records also kept a base when explicit commits overrode --base.
      if (!/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(last.base)) throw new Error('基準 SHA 無效');
      paths = testedChanges(root, [], last.base, last.head, { expectedShas: new Set(selected) }).paths;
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

async function check(last, depth, brief, summarizeRerun) {
  if (!last?.repo || typeof last.repo.url !== 'string' || !Array.isArray(last.commits) ||
      !last.files || typeof last.files !== 'object' || Array.isArray(last.files) ||
      !/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(last.head)) throw new Error('verification.json 缺少有效的版本紀錄');
  const { root, head, branch } = checkoutMetadata('.');
  const repo = repoIdentity(root);
  const reasons = [];
  if (!hasEngineeringCoverage(last)) reasons.push('工程檢查缺少對應的受測來源與檔案版本，請依派工重新驗證');
  const sameRepo = repo.url && last.repo.url ? sameRemoteUrl(repo.url, last.repo.url) :
    repo.url === last.repo.url && last.repo.name === repo.name;
  const recordedRepo = { name: last.repo.name, url: safeRemoteUrl(last.repo.url) };
  if (!sameRepo) reasons.push('repo 不同：紀錄於 ' + recordedRepo.name + '（' + recordedRepo.url + '），目前為 ' + repo.name + '（' + repo.url + '）');
  const reachable = reachableCommits(root, head, last.commits, last.head, sameRepo && last.fileScope === 'base');
  // A successful brief check returns a count. Build rows only if a rerun later needs them.
  const countOnly = brief && last.commits.every(entry => reachable.has(entry.sha));
  let mapping = countOnly ? null : await mapCommits(root, head, last, depth, reachable);
  const descended = reachable.has(last.head);
  if (!descended) reasons.push('目前 HEAD 並非由受測版本前進');
  let cherryCount = 0;
  const sameSubject = [], missing = [];
  for (const { status, subject } of mapping ?? []) {
    if (status === 'patch') cherryCount++;
    else if (status === 'subject') sameSubject.push(subject);
    else if (status === 'missing') missing.push(subject);
  }
  if (cherryCount) reasons.push(cherryCount + ' 個受測 commit 以 cherry-pick 形式存在（SHA 不同、內容相同）');
  if (sameSubject.length) reasons.push(sameSubject.length + ' 個受測 commit 僅標題相符，須比對內容：' + sameSubject.join('；'));
  if (missing.length) reasons.push(missing.length + ' 個受測 commit 在搜尋範圍內找不到對應：' + missing.join('；'));
  const scenarios = last.scenarios ?? [];
  const { files: recordedFiles, fileModes } = checkedScope(root, last, sameRepo, reasons);
  const files = Object.keys(recordedFiles);
  const paths = new Set(files);
  for (const scenario of scenarios) paths.add(scenario.path);
  const { blobs, modes } = treeEntriesAt(root, head, paths);
  // Older rounds stored only object IDs. Recover the modes from their immutable tested tree.
  let recordedModes = fileModes;
  if (!recordedModes && head === last.head) recordedModes = modes;
  if (!recordedModes) {
    // A missing or different object already requires a rerun regardless of its mode.
    const comparable = new Set(files.filter(p => blobs[p] != null && recordedFiles[p] === blobs[p]));
    for (const scenario of scenarios) if (scenario.blob && scenario.blob === blobs[scenario.path]) comparable.add(scenario.path);
    if (comparable.size && (descended || git(root, ['cat-file', '-e', last.head + '^{commit}'], [0, 1, 128]) !== null)) {
      recordedModes = treeEntriesAt(root, last.head, comparable).modes;
    }
  }
  const modeChanged = p => recordedModes && recordedModes[p] !== modes[p];
  const changedFiles = files.filter(p => recordedFiles[p] !== blobs[p] || (blobs[p] !== null && modeChanged(p)));
  const changedScenarios = new Set();
  for (const s of scenarios) if (!s.blob || s.blob !== blobs[s.path] || modeChanged(s.path)) changedScenarios.add(s.path);
  const hiddenPaths = new Set();
  const dirty = dirtyPaths(root, paths, hiddenPaths);
  if (hiddenPaths.size) reasons.push('Git 狀態無法確認受測路徑（assume-unchanged 或 skip-worktree）：' + [...hiddenPaths].join('、'));
  const changedScenarioPaths = [...changedScenarios];
  if (changedScenarioPaths.length) reasons.push(changedScenarioPaths.length + ' 個情境檔與受測時不同或受測時未提交：' + changedScenarioPaths.join('、'));
  if (changedFiles.length) reasons.push(changedFiles.length + ' 個受測檔案的內容或檔案模式與受測時不同');
  if (dirty.length) reasons.push(dirty.length + ' 個受測檔案有未提交異動');
  if (last.dirtyPaths?.length) reasons.push('記錄時有未提交異動：' + last.dirtyPaths.join('、'));
  else if (last.revision?.dirtySha256) reasons.push('實測快照包含未提交內容，無法從 commit 確認相同的受測版本');
  const summary = {
    verdict: reasons.length ? 'rerun' : head === last.head ? 'current' : 'still-valid',
    recorded: { repo: recordedRepo, branch: last.branch, head: last.head, recordedAt: last.recordedAt, result: last.result },
    current: { repo, branch, head },
  };
  if (countOnly && !reasons.length) return { ...summary, sameCommitCount: last.commits.length };
  // Compact diagnostics need only the count for a fully reachable history.
  if (countOnly && summarizeRerun && last.commits.length) {
    return { ...summary, reasons, changedFiles, changedScenarios: changedScenarioPaths, dirtyPaths: dirty,
      sameCommitCount: last.commits.length };
  }
  mapping ??= await mapCommits(root, head, last, depth, reachable);
  return { verdict: summary.verdict, reasons, recorded: summary.recorded, current: summary.current,
    commits: mapping, changedFiles, changedScenarios: changedScenarioPaths, dirtyPaths: dirty };
}

export function briefCheck(result, briefRerun, file, roundIndex, compactRound) {
  const { commits = [], sameCommitCount, ...diagnostics } = result;
  if (result.verdict !== 'rerun') {
    const { verdict, recorded, current } = result;
    return { verdict, recorded, current, sameCommitCount: sameCommitCount ?? commits.length };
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
  if (sameCommitCount !== undefined) {
    return { ...diagnostics, verificationPath: path.resolve(file), roundIndex, sameCommitCount, commitExceptions: [] };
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

/** 兩個 CLI 入口共用相同的記錄參數驗證及發布行為。 */
export async function verificationCommand(args, { onRecord, beforeAppend } = {}) {
  const str = { type: 'string' };
  const list = { type: 'string', multiple: true };
  const flag = { type: 'boolean' };
  const { values: v } = parseArgs({ args, options: {
    dir: str, record: flag, check: flag, brief: flag, 'brief-rerun': flag, 'compact-rerun': flag, 'capture-revision': flag,
    issue: str, base: str, commits: list, head: str, index: str, passed: str, failed: str,
    blocked: str, 'not-run': str, note: str, 'changed-scenarios': list, 'regression-scenarios': list,
    'engineering-check': list, 'engineering-assignment': str, 'search-depth': str,
  } });
  if (!v.dir || Boolean(v.record) === Boolean(v.check)) throw new Error('請指定 --dir，並擇一指定 --record 或 --check');
  if (v.index !== undefined && (!v.check || !v.head)) throw new Error('--index 須搭配 --check 與完整受測 --head');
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
    const receipt = await record(file, { ...v, beforeAppend });
    if (onRecord) onRecord(receipt);
    else console.log(JSON.stringify(receipt));
    return 0;
  }
  const depth = intOption(v['search-depth'] ?? '3000', 'search-depth');
  const selected = v.index === undefined ? undefined : parseVerificationIndex(v.index, v.head);
  const doc = readVerificationDocument(file);
  if (!doc) {
    console.log(JSON.stringify({ verdict: 'no-record', reasons: ['找不到 ' + file + '，視為從未記錄，須重新驗證'] }));
    return 2;
  }
  const index = selected ?? doc.rounds.length - 1;
  const round = v.head === undefined ? doc.rounds[index] : verifiedRound(doc.rounds, index, v.head);
  const brief = v.brief || v['brief-rerun'] || v['compact-rerun'];
  const result = await check(round, depth, brief, v['brief-rerun'] || v['compact-rerun']);
  const output = brief && (result.commits || result.verdict === 'rerun')
    ? briefCheck(result, v['brief-rerun'], file, index, v['compact-rerun'] ? round : undefined)
    : result;
  if (v.index !== undefined && output.verificationPath === undefined) {
    output.verificationPath = path.resolve(file);
    output.roundIndex = index;
  }
  console.log(JSON.stringify(output));
  return result.verdict === 'rerun' ? 1 : 0;
}
