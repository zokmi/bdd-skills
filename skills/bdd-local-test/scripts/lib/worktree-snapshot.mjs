import { execFileSync } from 'node:child_process';
import { childEnvironment } from './child-environment.mjs';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { captureApprovedRevision, readStatus } from './approved-revision.mjs';
import { git, sameRemoteUrl, repoIdentity } from './verification-git.mjs';
import { readVerificationDocument } from './verification-round.mjs';

const splitPaths = output => output.split('\0').filter(Boolean);
const changed = () => new Error('工作樹在快照擷取期間變更，請重試');
const oid = /^(?:[a-f\d]{40}|[a-f\d]{64})$/;
function recordPaths(dir) {
  if (dir === null) return [];
  const file = path.posix.join(dir, 'verification.json');
  const record = process.platform === 'win32' ? file.toLowerCase() : file;
  return [record, record + '.lock'];
}

function isOutput(name, records) {
  // Only these names can be generated output. Do not case-fold every path in a Windows index.
  if (!/^\.bdd\//i.test(name) && (!records.length || !/(?:^|\/)verification\.json(?:\.lock)?$/i.test(name))) return false;
  if (process.platform === 'win32') name = name.toLowerCase();
  if (records.includes(name)) return true;
  return name.startsWith('.bdd/') && name !== '.bdd/config.json' &&
    !(name.startsWith('.bdd/modules/') && /\/(?:[^/]+\.feature|module\.md)$/i.test(name));
}

function productStatus(repo, head, records, status = readStatus(repo), expectedFiles) {
  if (status.head !== head) throw changed();
  const files = new Map(), removed = new Set(), indexEntries = [], trackedOutputs = [], addedOutputs = [];
  let previousParent;
  for (const row of status.entries) {
    const tracked = /^1 \S+ (\S+) (\d+) (\d+) (\d+) [\da-f]+ ([\da-f]+) ([\s\S]+)$/.exec(row);
    if (!tracked && !row.startsWith('? ')) throw new Error('請先解決工作樹的合併衝突再保存快照');
    const name = tracked ? tracked[6] : row.slice(2);
    if (isOutput(name, records)) {
      if (tracked) (tracked[2] === '000000' ? addedOutputs : trackedOutputs).push(name);
      continue;
    }
    if (tracked && tracked[4] === '000000') {
      removed.add(name);
      continue;
    }
    const submodule = tracked?.[4] === '160000';
    if (name.endsWith('/') || (submodule && /[MU]/.test(tracked[1]))) {
      throw new Error('工作樹含有未提交的巢狀 repo 或子模組內容，請先在該 repo 保存受測版本：' + name);
    }
    const file = path.join(repo, name);
    const parent = path.dirname(file);
    // Git usually groups siblings. Check the directory again in the independent post-staging sample.
    if (parent !== previousParent) {
      if (path.relative(parent, fs.realpathSync.native(parent))) throw changed();
      previousParent = parent;
    }
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile() && !stat.isSymbolicLink() && !(stat.isDirectory() && submodule)) {
      throw new Error('無法保存工作樹中的特殊檔案：' + name);
    }
    if (!expectedFiles && tracked && tracked[2] !== tracked[3] && tracked[3] !== '000000') {
      // With core.fileMode/core.symlinks disabled, only the real index knows a
      // staged type or executable bit. Seed it before Git reads the working bytes.
      indexEntries.push(tracked[3] + ' ' + tracked[5] + '\t' + name);
    }
    let nestedHead = '';
    if (submodule) {
      // S... binds an initialized submodule's checkout to the index object in this status sample.
      nestedHead = tracked[1] === 'S...' && fs.existsSync(path.join(file, '.git'))
        ? tracked[5] : git(file, ['rev-parse', 'HEAD']).trim();
    }
    const version = [row, stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs, nestedHead];
    if (expectedFiles) {
      const before = expectedFiles.get(name);
      if (!before || version.some((value, i) => value !== before[i])) throw changed();
      expectedFiles.delete(name);
    } else files.set(name, version);
  }
  if (expectedFiles?.size) throw changed();
  return { files, removed, indexEntries, trackedOutputs, addedOutputs };
}

/** 僅在連結工作樹仍指向同一 Git 目錄時沿用本次查得的絕對路徑，特殊設定重新交由 Git 解析。 */
function worktreeIndexPath(repo, indexPath) {
  if (!process.env.GIT_INDEX_FILE && !process.env.GIT_DIR && !process.env.GIT_COMMON_DIR) {
    const dotGit = path.join(repo, '.git');
    const entry = fs.lstatSync(dotGit, { throwIfNoEntry: false });
    if (entry?.isDirectory()) return path.join(dotGit, 'index');
    if (indexPath && entry?.isFile() && entry.size <= 4096) {
      const match = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(fs.readFileSync(dotGit, 'utf8'));
      if (match && !match[1].includes('\ufffd') && path.resolve(repo, match[1], 'index') === indexPath) return indexPath;
    }
  }
  return path.resolve(repo, git(repo, ['rev-parse', '--git-path', 'index']).replace(process.platform === 'win32' ? /\r?\n$/ : /\n$/, ''));
}

/** 使用隔離的 Git 索引建立受測工作樹快照，只納入 Git 可見的檔案並排除 BDD 產出。 */
function worktreeTree(repo, head, dir, checkout, willConfirmCleanRevision) {
  const records = recordPaths(dir);
  const indexPath = worktreeIndexPath(repo, checkout?.indexPath);
  const statIndex = () => fs.statSync(indexPath, { bigint: true, throwIfNoEntry: false });
  const beforeIndex = statIndex();
  // status intentionally hides these paths. A clean tree shortcut could otherwise
  // certify stale contents (including paths missing from a sparse checkout).
  const exclusions = new Set();
  const inventory = git(repo, ['ls-files', '-v', '-z']);
  for (let start = 0, end; start < inventory.length; start = end + 1) {
    end = inventory.indexOf('\0', start);
    if (end < 0) end = inventory.length;
    const hidden = /[a-zS]/.test(inventory[start]) && inventory[start + 1] === ' ';
    // Outputs are under .bdd or end in verification.json[.lock]. Skip common
    // product paths before allocating a substring for each index entry.
    if (!hidden && inventory[start + 2] !== '.' && (!records.length || inventory[end - 5] !== '.')) continue;
    const name = inventory.slice(start + 2, end);
    if (isOutput(name, records)) exclusions.add(name);
    else if (hidden) throw new Error('工作樹含有 assume-unchanged 或 skip-worktree 路徑，無法完整保存受測內容：' + name);
  }
  // Untracked report artifacts do not contribute to the tree. For product edits,
  // sample status and filesystem metadata together immediately before staging.
  const cleanStatus = checkout?.status?.entries.every(row => row.startsWith('? ') && isOutput(row.slice(2), records))
    ? checkout.status : undefined;
  const { files, removed, indexEntries, trackedOutputs, addedOutputs } = productStatus(repo, head, records, cleanStatus);
  // Also exclude HEAD outputs that a staged deletion has removed from the real index.
  for (const name of trackedOutputs) exclusions.add(name);
  // A newly staged report appears in ls-files but cannot be present in the HEAD tree.
  for (const name of addedOutputs) exclusions.delete(name);
  let tree;
  if (!files.size && !removed.size && !exclusions.size) {
    tree = checkout?.tree ?? git(repo, ['rev-parse', head + '^{tree}']).trim();
  } else {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-worktree-index-'));
    const env = { ...childEnvironment(), GIT_INDEX_FILE: path.join(temporary, 'index') };
    /** 只使用本次拋棄式索引保存受測檔案。 */
    const index = (args, paths) => execFileSync('git', [
      '-C', repo, '--literal-pathspecs', '-c', 'core.splitIndex=false', '-c', 'core.fsmonitor=false',
      '-c', 'core.untrackedCache=false', '-c', 'core.hooksPath=' + temporary, ...args,
    ], { env, input: paths ? [...paths].join('\0') + '\0' : undefined,
      encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    try {
      index(['read-tree', head]);
      const drop = new Set([...removed, ...exclusions]);
      if (indexEntries.length) {
        // Index-info accepts zero-mode removals before staged entries in the same write.
        const remove = '0 ' + '0'.repeat(head.length) + '\t';
        const changes = Array.from(drop, name => remove + name).concat(indexEntries);
        index(['update-index', '-z', '--index-info'], changes);
      } else if (drop.size) index(['update-index', '--force-remove', '-z', '--stdin'], drop);
      if (files.size) index(['add', '--pathspec-from-file=-', '--pathspec-file-nul'], files.keys());
      tree = index(['write-tree']).trim();
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  // The final approval check verifies the checkout root, HEAD and every raw status
  // entry after the snapshot ref is built. Empty entries also prove the product is clean.
  if (!(willConfirmCleanRevision && cleanStatus?.entries.length === 0)) {
    const after = productStatus(repo, head, records, undefined, files);
    if (removed.size !== after.removed.size ||
        after.trackedOutputs.some(name => !exclusions.has(name))) throw changed();
    for (const name of removed) if (!after.removed.has(name)) throw changed();
  }
  // Porcelain hides index flags. If another Git writer replaced the real index,
  // recheck the original inventory, including on the clean-tree shortcut.
  const afterIndex = statIndex();
  if ((beforeIndex?.ino !== afterIndex?.ino || beforeIndex?.dev !== afterIndex?.dev ||
       beforeIndex?.size !== afterIndex?.size || beforeIndex?.ctimeNs !== afterIndex?.ctimeNs ||
       beforeIndex?.mtimeNs !== afterIndex?.mtimeNs) && git(repo, ['ls-files', '-v', '-z']) !== inventory) throw changed();
  return tree;
}

function snapshotRef({ head, tree, outputDir, issue }) {
  const key = createHash('sha256').update(JSON.stringify([head, tree, outputDir, issue])).digest('hex');
  return 'refs/bdd/worktree-snapshots/' + key + '/tree';
}

function outputLocation(root, directory) {
  const relative = path.relative(root, directory);
  const outputDir = relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)
    ? null : relative.split(path.sep).join('/');
  // A worktree may itself live under a different issue's .bdd directory.
  const issuePath = outputDir ?? directory.split(path.sep).join('/');
  const issue = issuePath.match(/(?:^|\/)\.bdd\/(\d+)(?=[/-]|$)/)?.[1] ?? null;
  return { outputDir, issue };
}

function namedOutputIssue(root, directory, sourceDir, physical) {
  const location = outputLocation(root, directory);
  if (location.outputDir !== null || !location.issue) return location.issue;
  if (physical.outputDir !== null && !physical.issue) {
    // Ordinary output can live many levels below an aliased checkout. An observed
    // checkout ancestor with no issue in its suffix also rules out a nearer issue.
    const candidate = path.resolve(directory, path.relative(sourceDir, root));
    if (!outputLocation(candidate, directory).issue && !path.relative(root, fs.realpathSync.native(candidate))) return null;
  }
  // Git supplies a physical root even when an ancestor of the named checkout is a link.
  // Keep links below that root in the relative path so conflicting issue names are checked.
  let ancestor = directory;
  while (path.relative(root, fs.realpathSync.native(ancestor))) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) return location.issue;
    ancestor = parent;
  }
  return outputLocation(ancestor, directory).issue;
}

function snapshotLocation(root, file, sourceDir) {
  const physical = outputLocation(root, sourceDir);
  const namedDir = path.dirname(path.resolve(file));
  if (!path.relative(sourceDir, namedDir)) return physical;
  const named = namedOutputIssue(root, namedDir, sourceDir, physical);
  if (physical.issue && named && physical.issue !== named) throw new Error('驗證紀錄路徑與實際目錄的單號不同');
  return { outputDir: physical.outputDir, issue: physical.issue ?? named };
}

export function captureWorktreeSnapshot(repo, head, file, explicitIssue, checkout, revision) {
  const root = fs.realpathSync.native(repo);
  const { outputDir, issue: inferred } = snapshotLocation(root, file, fs.realpathSync.native(path.dirname(file)));
  if (explicitIssue && inferred && explicitIssue !== inferred) throw new Error('受測單號與輸出目錄的單號不同');
  const confirmClean = revision?.dirtySha256 === null && revision.head === head;
  const tree = worktreeTree(root, head, outputDir, checkout, confirmClean);
  const snapshot = { head, tree, outputDir, issue: explicitIssue ?? inferred };
  snapshot.ref = snapshotRef(snapshot);
  if (revision) {
    const actual = captureApprovedRevision(repo);
    if (actual.head !== revision.head || actual.dirtySha256 !== revision.dirtySha256) {
      throw new Error('受測版本在工作樹快照擷取期間變更，請重試');
    }
  }
  return snapshot;
}

const headRefOf = snapshot => snapshot.ref.replace(/\/tree$/, '/head');
// The hash and lock suffix can push a loose ref past MAX_PATH even in a valid checkout.
const refOptions = process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : [];

export function pinWorktreeSnapshot(repo, snapshot) {
  // Pin the tested checkout as well as the product tree in the same transaction.
  // The next round can still record its baseHead after a detached checkout and GC.
  git(repo, [...refOptions, 'update-ref', '--stdin'], [0], 'update ' + snapshot.ref + ' ' + snapshot.tree +
    '\nupdate ' + headRefOf(snapshot) + ' ' + snapshot.head + '\n');
}

export function previousWorktreeChanges(repo, head, file, issue, revision) {
  const source = fs.realpathSync.native(file);
  const round = readVerificationDocument(source)?.rounds.at(-1);
  const snapshot = round?.worktreeSnapshot;
  if (!snapshot || typeof snapshot.tree !== 'string' || !oid.test(snapshot.tree) ||
      typeof snapshot.head !== 'string' || !oid.test(snapshot.head) || snapshot.head !== round.head ||
      (snapshot.outputDir !== null && typeof snapshot.outputDir !== 'string') ||
      !(snapshot.issue === null || typeof snapshot.issue === 'string' && /^\d+$/.test(snapshot.issue)) ||
      snapshot.ref !== snapshotRef(snapshot)) throw new Error('上一輪缺少有效的工作樹快照，請提供可核對的 --base');
  const root = fs.realpathSync.native(repo);
  const location = snapshotLocation(root, file, path.dirname(source));
  if ((snapshot.issue && snapshot.issue !== issue) || (location.issue && location.issue !== issue)) {
    throw new Error('上一輪驗證紀錄與本批單號不同');
  }
  const pinnedRefs = [...refOptions, 'show-ref', '--verify', '--hash', snapshot.ref, headRefOf(snapshot)];
  if (typeof round.repo?.url !== 'string' || !sameRemoteUrl(repoIdentity(repo).url, round.repo.url) ||
      git(repo, pinnedRefs, [0, 1, 128])?.trimEnd().replace(/\r\n/g, '\n') !== snapshot.tree + '\n' + snapshot.head) {
    throw new Error('所在 Git 儲存庫找不到上一輪登記的工作樹快照');
  }
  // An approved clean checkout already supplies the first status sample. The
  // snapshot still checks flags in the index and samples status again at the end.
  const checkout = revision?.dirtySha256 === null && revision.head === head ? { status: { head, entries: [] } } : undefined;
  const tree = worktreeTree(root, head, snapshot.outputDir, checkout);
  const paths = tree === snapshot.tree ? [] :
    splitPaths(git(repo, ['diff', '--ignore-submodules=none', '--no-renames', '--name-only', '-z', snapshot.tree, tree, '--']));
  return { base: snapshot.tree, baseHead: snapshot.head, paths: paths.sort((a, b) => a.localeCompare(b)) };
}
