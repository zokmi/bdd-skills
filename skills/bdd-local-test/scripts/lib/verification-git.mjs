import path from 'node:path';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { createInterface } from 'node:readline';
import { commit, fullCommitId, readStatus, repoRoot } from './git-changes.mjs';
import { childEnvironment } from './child-environment.mjs';

const gitText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function command(root, args) {
  return ['-C', root, '--no-optional-locks', '--literal-pathspecs',
    '-c', 'core.quotepath=false', '-c', 'i18n.logOutputEncoding=UTF-8', ...args];
}

/** 在不帶批次憑證的環境核對 Git 原件。 */
export function git(root, args, allowed = [0], input) {
  const result = spawnSync('git', command(root, args), {
    input, windowsHide: true, env: childEnvironment(), maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (!allowed.includes(result.status)) {
    const message = result.stderr.toString('utf8').trim();
    // Git 的設定錯誤可能引述整段網址或 refspec。
    if (args[0] === 'remote' || args[0] === 'config') {
      throw new Error(/invalid refspec/i.test(message) ? 'Git 遠端設定無效（invalid refspec）' : '無法查詢 Git 遠端設定');
    }
    throw new Error(message || 'git ' + args[0] + ' failed');
  }
  if (result.status !== 0) return null;
  try { return gitText.decode(result.stdout); }
  catch { throw new Error('Invalid UTF-8 in git ' + args[0] + ' output'); }
}

/** 查證工作樹與提交識別，擷取快照時一併詢問實際索引位置。 */
export function probeCheckoutMetadata(repo, treeCommit, baseRef, testedRef) {
  // Peel ordinary refs with HEAD. Revision-set expressions retain their individual reader.
  const ordinary = ref => ref && ref !== 'HEAD' && !ref.includes('..') &&
    /^[\p{L}\p{M}\p{N}_/][\p{L}\p{M}\p{N}_./-]*(?:[~^]\d*)*$/u.test(ref);
  const includeBase = ordinary(baseRef);
  // A recorded OID often is the current HEAD and already resolves from the first field.
  const includeTested = ordinary(testedRef) && !fullCommitId.test(testedRef);
  const args = ['rev-parse', '--revs-only', '--show-toplevel', 'HEAD^{commit}',
    ...(treeCommit ? [treeCommit + '^{tree}'] : []), ...(includeBase ? [baseRef + '^{commit}'] : []),
    ...(includeTested ? [testedRef + '^{commit}'] : []),
    ...(treeCommit ? ['--git-path', 'index'] : []), '--symbolic-full-name', 'HEAD', '--'];
  const probe = spawnSync('git', command(repo, args), { encoding: 'utf8', windowsHide: true, env: childEnvironment() });
  if (probe.status === 0) {
    const fields = probe.stdout.trimEnd().split(/\r?\n/);
    const ref = fields.pop();
    const indexPath = treeCommit ? fields.pop() : undefined;
    const testedHead = includeTested ? fields.pop() : null;
    const base = includeBase ? fields.pop() : null;
    const [root, head, tree] = fields;
    if (fields.length === (treeCommit ? 3 : 2) && path.isAbsolute(root) && fullCommitId.test(head) &&
        (!treeCommit || fullCommitId.test(tree)) && (!includeBase || fullCommitId.test(base ?? '')) &&
        (!includeTested || fullCommitId.test(testedHead ?? '')) &&
        (ref === 'HEAD' || ref.startsWith('refs/heads/'))) {
      return { root: path.resolve(root), head, branch: ref === 'HEAD' ? '' : ref.slice('refs/heads/'.length).trim(),
        ...(treeCommit === head && { tree }), ...(includeBase && { base }), ...(includeTested && { testedHead }),
        ...(treeCommit === head && path.isAbsolute(indexPath) && { indexPath: path.resolve(indexPath) }) };
    }
  }
  return null;
}

export function checkoutMetadata(repo, { forWorktreeSnapshot = false, baseRef, testedRef } = {}) {
  let status;
  if (forWorktreeSnapshot) {
    // Resolve the tree from the immutable status OID, even if HEAD moves during rev-parse.
    try { status = readStatus(repo); } catch { /* Keep the ordinary checkout and snapshot diagnostics. */ }
  }
  const checkout = probeCheckoutMetadata(repo, status?.head, baseRef === status?.head ? undefined : baseRef, testedRef);
  if (checkout) return checkout.tree ? { ...checkout, status } : checkout;
  // An ambiguous HEAD omits the symbolic ref. Unusual roots and repository errors
  // also need the individual commands' path handling and diagnostics.
  const root = repoRoot(repo);
  return { root, head: commit(root, 'HEAD'), branch: git(root, ['branch', '--show-current']).trim() };
}

// 用 NUL 分隔設定值，避免多行網址混入下一筆遠端設定。
const remoteConfig = ['config', '--null', '--show-scope', '--get-regexp',
  '^(core\\.repositoryformatversion|remote\\..*|url\\..*\\.(push)?insteadof)$'];

/** 解析單次 Git 設定，遇複雜或不完整的規則交回 Git 判斷。 */
function configuredFetchUrl(root, config) {
  if (!config) return null;
  const fields = config.split('\0');
  const remotes = new Map();
  const prefixes = [];
  let localRepo = false;
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const scope = fields[i], entry = fields[i + 1];
    const newline = entry.indexOf('\n');
    if (newline < 0) return null;
    const key = entry.slice(0, newline), value = entry.slice(newline + 1);
    if (key === 'core.repositoryformatversion') {
      if (scope === 'local') localRepo = true;
    } else if (key.startsWith('url.')) {
      if (key.endsWith('.insteadof')) prefixes.push({ prefix: value, base: key.slice(4, -'.insteadof'.length) });
    } else {
      const remote = /^remote\.([A-Za-z0-9_-]+(?:[./][A-Za-z0-9_-]+)*)\.(url|fetch|pushurl)$/.exec(key);
      if (!remote || (scope !== 'local' && scope !== 'worktree')) return null;
      const [, name, option] = remote;
      // Delegate custom refspec validation to Git, including diagnostics for a broken ref.
      if (option === 'fetch' && (value !== '+refs/heads/*:refs/remotes/' + name + '/*' || /\.lock(?:\/|$)/.test(name))) return null;
      if (option === 'url' && !value) return null; // An empty URL resets the fetch URL list.
      if (!remotes.has(name)) remotes.set(name, null);
      // Git selects the first fetch URL even when there are additional fetch or push URLs.
      if (option === 'url' && remotes.get(name) === null) remotes.set(name, value);
    }
  }
  if (!localRepo) return null;
  if (!remotes.size) return '';
  const name = remotes.has('origin') ? 'origin' : [...remotes.keys()].sort()[0];
  const url = remotes.get(name);
  if (!url) return null;
  let rewrite;
  for (const rule of prefixes) {
    if (!url.startsWith(rule.prefix)) continue;
    // Delegate overlapping or unusual rules so Git retains its precedence and diagnostics.
    if (rewrite || !rule.prefix || !rule.base) return git(root, ['remote', 'get-url', '--', name]).trim();
    rewrite = rule;
  }
  return (rewrite ? rewrite.base + url.slice(rewrite.prefix.length) : url).trim();
}

export function normalizedRemoteUrl(value) {
  const remote = value.trim();
  if (process.platform === 'win32') {
    // Only resolve drive paths. UNC paths and remote transports must remain lexical.
    let file = remote;
    if (/^file:/i.test(remote)) {
      try {
        const url = new URL(remote);
        if (!url.host && !url.search && !url.hash) file = fileURLToPath(url);
      } catch { /* An unrecognized file URL retains its original spelling. */ }
    }
    if (/^[a-z]:[\\/]/i.test(file)) {
      try { return pathToFileURL(realpathSync.native(file)).href; }
      catch { return remote; }
    }
  }
  const url = remote.replace(/\/+$/, '').replace(/\.git$/, '');
  // DNS names and the transport are case-insensitive. Repositories and SSH users can differ by case.
  const authority = /^([a-z][a-z\d+.-]*:\/\/)([^/?#]*)/i.exec(url);
  if (authority) {
    const [, scheme, host] = authority;
    const start = host.lastIndexOf('@') + 1;
    return scheme.toLowerCase() + host.slice(0, start) + host.slice(start).toLowerCase() + url.slice(authority[0].length);
  }
  return url.replace(/^([^/@:]+@)?(\[[^\]]+\]|[\w.-]+):/, (_, user = '', host) => user + host.toLowerCase() + ':');
}

const remoteFingerprintPrefix = 'bdd-remote-sha256:';

/** 含登入資料、查詢或片段的遠端只留下完整識別指紋。保留一般 SSH 使用者與本機路徑。 */
export function safeRemoteUrl(value) {
  const remote = value.trim();
  // 例如 Windows 沙箱目錄中的 # 是檔名的一部分。file: URL 仍要按網址規則判斷。
  if (path.isAbsolute(remote) && !remote.includes('://')) return value;
  const suffix = remote.search(/[?#]/);
  const plainSsh = /^(?:ssh|git\+ssh|ssh\+git):\/\/[^:/@%?#\s]+@[^@]+$/i.test(remote);
  const privateUser = !plainSsh && /(?:https?:[\\/]{0,2}|:\/\/)[^/?#]*@/i.test(remote);
  const privateScp = /^[^/:@\s]+:[^/@]*@[^/]+:/.test(remote);
  if (!privateUser && !privateScp && (suffix < 0 || suffix === remote.length - 1)) return value;
  // 只正規化儲存庫部分，查詢及片段末端的 .git 或斜線也屬於識別內容。
  const identity = suffix < 0 ? normalizedRemoteUrl(remote) :
    normalizedRemoteUrl(remote.slice(0, suffix)) + remote.slice(suffix);
  return remoteFingerprintPrefix + createHash('sha256').update(identity).digest('hex');
}

/** 舊版原始網址及新版指紋以相同規則比較，指紋不適用路徑別名。 */
export function sameRemoteUrl(current, recorded) {
  if (current === recorded) return true;
  const a = safeRemoteUrl(current), b = safeRemoteUrl(recorded);
  if (a.startsWith(remoteFingerprintPrefix) || b.startsWith(remoteFingerprintPrefix)) return a === b;
  return normalizedRemoteUrl(a) === normalizedRemoteUrl(b);
}

/** 先完成 Git 遠端選擇及 insteadOf 展開，再產生可安全寫入證據的儲存庫識別。 */
function identityFromConfig(root, config) {
  const name = path.basename(root);
  let url = configuredFetchUrl(root, config);
  if (url === null) {
    const remotes = git(root, ['remote']).trim().split(/\r?\n/).filter(Boolean);
    const remote = remotes.includes('origin') ? 'origin' : remotes[0];
    url = remote ? git(root, ['remote', 'get-url', '--', remote]).trim() : '';
  }
  if (url.startsWith(remoteFingerprintPrefix)) throw new Error('Git 遠端網址不可使用保留的指紋前綴');
  return { name, url: safeRemoteUrl(url) };
}

/** 同步讀取目前儲存庫的遠端設定及識別。 */
export function repoIdentity(root) {
  let config;
  try { config = git(root, remoteConfig, [0, 1, 128, 129]); }
  catch (error) { if (error.code !== 'ENOBUFS') throw error; }
  return identityFromConfig(root, config);
}

/** 存證時與固定版本的檔案查詢並行。不可將含遠端網址的原始錯誤傳給呼叫端。 */
export async function recordRepoIdentity(root) {
  const { error, stdout } = await new Promise(resolve => {
    execFile('git', command(root, remoteConfig), {
      encoding: 'buffer', windowsHide: true, env: childEnvironment(), maxBuffer: 64 * 1024 * 1024,
    }, (error, stdout) => resolve({ error, stdout }));
  });
  if (error) {
    if (![1, 128, 129, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'].includes(error.code)) throw new Error('無法查詢 Git 遠端設定');
    return identityFromConfig(root, null);
  }
  let config;
  try { config = gitText.decode(stdout); }
  catch { throw new Error('Invalid UTF-8 in git config output'); }
  return identityFromConfig(root, config);
}

// Feed complete commit diffs directly into Git. Large binary patches never enter JS memory.
async function patchIds(root, shas) {
  if (!shas.length) return new Map();
  /** 串流核對紀錄時採用相同的憑證隔離。 */
  const child = args => spawn('git', command(root, args), { windowsHide: true, env: childEnvironment(), stdio: ['pipe', 'pipe', 'inherit'] });
  // Fingerprint the stored change independently of presentation settings or external text converters.
  // Binary patch IDs include the displayed blob IDs. Use Git's default abbreviation
  // so existing verification records keep matching when core.abbrev is customized.
  const show = child(['-c', 'core.abbrev=auto', 'show', '--stdin', '--no-walk=unsorted', '--no-color', '--no-textconv', '--no-ext-diff',
    '--src-prefix=a/', '--dst-prefix=b/', '--find-renames=50%', '--inter-hunk-context=0', '--unified=3',
    '--diff-algorithm=myers', '--ignore-submodules=none', '--submodule=short', '--format=commit %H', '--patch']);
  const ids = child(['patch-id', '--stable']);
  function completed(proc) {
    return new Promise((resolve, reject) => {
      let failure;
      proc.once('error', error => { failure = error; });
      proc.once('close', code => {
        if (failure) reject(failure);
        else if (code === 0) resolve();
        else reject(new Error('git patch-id pipeline failed: ' + code));
      });
    });
  }
  const map = new Map();
  const lines = createInterface({ input: ids.stdout, crlfDelay: Infinity });
  lines.on('line', line => {
    const separator = line.indexOf(' ');
    if (separator > 0) map.set(line.slice(separator + 1), line.slice(0, separator));
  });
  const children = [completed(show), completed(ids)];
  try {
    await Promise.all([...children, pipeline(show.stdout, ids.stdin), pipeline([shas.join('\n') + '\n'], show.stdin)]);
  } catch (error) {
    show.kill();
    ids.kill();
    // Both processes must release the repository before the caller handles the failure.
    await Promise.allSettled(children);
    throw error;
  } finally {
    lines.close();
  }
  return map;
}

function* readCommitBatches(root, args, shas) {
  if (!shas.length) return;
  try {
    yield git(root, [...args, '--stdin', '--no-walk=unsorted', '--'], [0], shas.join('\n') + '\n');
  } catch (error) {
    // Keep the per-process output limit even when the combined history exceeds it.
    if (error.code !== 'ENOBUFS' || shas.length === 1) throw error;
    const middle = Math.floor(shas.length / 2);
    yield* readCommitBatches(root, args, shas.slice(0, middle));
    yield* readCommitBatches(root, args, shas.slice(middle));
  }
}

function commitSubjects(root, shas) {
  const subjects = new Map();
  for (const output of readCommitBatches(root, ['log', '--format=%H%x00%s', '-z'], shas)) {
    const fields = output.split('\0');
    for (let i = 0; i + 1 < fields.length; i += 2) subjects.set(fields[i], fields[i + 1].trim());
  }
  return subjects;
}

export async function commitInfo(root, shas, subjects = commitSubjects(root, shas), emptyCommits) {
  const patches = emptyCommits?.size ? shas.filter(sha => !emptyCommits.has(sha)) : shas;
  const patchMap = await patchIds(root, patches);
  return shas.map(sha => {
    if (!subjects.has(sha)) throw new Error('Git did not return commit ' + sha);
    return { sha, patchId: patchMap.get(sha) || '', subject: subjects.get(sha) };
  });
}

function changedPaths(root, shas, rangeDiff, { subjects, roots, emptyCommits }) {
  const files = new Set();
  const add = file => { if (file && !file.startsWith('.bdd/')) files.add(file); };
  for (let start = 0, end; start < rangeDiff.length; start = end + 1) {
    end = rangeDiff.indexOf('\0', start);
    if (end < 0) throw new Error('Incomplete Git path list');
    add(rangeDiff.slice(start, end));
  }
  const headers = subjects || roots || emptyCommits;
  const format = headers ? '--format=%x00%H%x00' + (roots ? '%P%x00' : '') + (subjects ? '%s' : '') : '--format=';
  const args = ['show', format, '--name-only', '-z', '--no-renames', '--ignore-submodules=none', '--diff-merges=first-parent'];
  for (const output of readCommitBatches(root, args, shas)) {
    let start = 0;
    const next = () => {
      const end = output.indexOf('\0', start);
      if (end < 0) throw new Error('Incomplete Git commit or path list');
      const field = output.slice(start, end);
      start = end + 1;
      return field;
    };
    while (start < output.length) {
      const field = next();
      if (headers && field === '') {
        // No path is empty. Header fields include the SHA and the possibly empty subject.
        const sha = next();
        const parents = roots ? next() : undefined;
        if (roots && !parents) roots.push(sha);
        const subject = next();
        if (subjects) subjects.set(sha, subject.trim());
        // Git prefixes only the first path with LF, even if its name also begins with LF.
        if (start < output.length && output[start] !== '\0') add(next().slice(1));
        // Explicit merges can use a different patch format from the first-parent path query.
        else if (!parents?.includes(' ')) emptyCommits?.add(sha);
      } else add(field);
    }
  }
  return [...files].sort((a, b) => a.localeCompare(b));
}

// Keep native Git command lines below the Windows argument length limit.
export function* pathspecBatches(paths, { distinct = false } = {}) {
  let batch = [], size = 0;
  for (const p of distinct || paths instanceof Set ? paths : new Set(paths)) {
    if (size + p.length > 12000 && batch.length) { yield batch; batch = []; size = 0; }
    batch.push(p);
    size += p.length + 3;
  }
  if (batch.length) yield batch;
}

export function treeEntriesAt(root, head, paths, { includeSizes = false } = {}) {
  const uniquePaths = paths instanceof Set ? paths : new Set(paths);
  function* missingEntries() {
    for (const name of uniquePaths) yield [name, null];
  }
  const blobs = Object.fromEntries(missingEntries());
  const modes = { ...blobs };
  const sizes = includeSizes ? { ...blobs } : null;
  for (const batch of pathspecBatches(uniquePaths)) {
    const sizedBatch = includeSizes === true || (includeSizes && batch.some(name => includeSizes.has(name)));
    const args = ['ls-tree', sizedBatch ? '-lz' : '-z', head, '--', ...batch];
    const output = git(root, args);
    for (let start = 0, end; start < output.length; start = end + 1) {
      end = output.indexOf('\0', start);
      const tab = output.indexOf('\t', start);
      const type = output.indexOf(' ', start) + 1;
      const oid = output.indexOf(' ', type) + 1;
      const size = sizedBatch ? output.indexOf(' ', oid) : tab;
      const name = output.slice(tab + 1, end);
      modes[name] = output.slice(start, type - 1);
      blobs[name] = output.slice(oid, size);
      if (sizedBatch && output.startsWith('blob ', type)) sizes[name] = Number(output.slice(size, tab));
    }
  }
  return includeSizes ? { blobs, modes, sizes } : { blobs, modes };
}

export function dirtyPaths(root, paths, hiddenPaths) {
  const dirty = new Set();
  for (const batch of pathspecBatches(paths)) {
    if (hiddenPaths) {
      const tags = git(root, ['ls-files', '-v', '-z', '--', ...batch]);
      for (let start = 0, end; start < tags.length; start = end + 1) {
        end = tags.indexOf('\0', start);
        if (tags[start + 1] === ' ' && /[a-zS]/.test(tags[start])) hiddenPaths.add(tags.slice(start + 2, end));
      }
    }
    const output = git(root, ['-c', 'core.fsmonitor=false', 'status', '--porcelain=v1', '-z',
      '--untracked-files=all', '--ignored=traditional', '--ignore-submodules=none', '--', ...batch]);
    for (let start = 0, end; start < output.length; start = end + 1) {
      end = output.indexOf('\0', start);
      const dest = output.slice(start + 3, end);
      if ('RC'.includes(output[start]) || 'RC'.includes(output[start + 1])) {
        const source = end + 1;
        end = output.indexOf('\0', source);
        dirty.add(output.slice(source, end) + ' -> ' + dest);
      } else dirty.add(dest);
    }
  }
  return [...dirty];
}

export function isAncestor(root, source, head) {
  if (!fullCommitId.test(source)) throw new Error('紀錄的 commit SHA 無效');
  try {
    return git(root, ['merge-base', '--is-ancestor', source, head], [0, 1]) !== null;
  } catch (error) {
    // A recorded commit can disappear after a rewrite. Keep other Git errors visible.
    if (git(root, ['cat-file', '-e', source + '^{commit}'], [0, 1, 128]) === null) return false;
    throw error;
  }
}

export function reachableCommits(root, head, commits, recordedHead = head, baseRange = false) {
  const reachable = new Set([head]);
  const unique = new Set();
  for (const entry of commits) if (entry.sha !== head) unique.add(entry.sha);
  if (recordedHead !== head) unique.add(recordedHead);
  const requested = [...unique];
  if (!requested.length) return reachable;
  if (!requested.every(sha => typeof sha === 'string' && fullCommitId.test(sha))) throw new Error('紀錄的 commit SHA 無效');
  if (requested.length === 1) {
    if (isAncestor(root, requested[0], head)) reachable.add(requested[0]);
    return reachable;
  }
  // Native base ranges normally remain reachable as a unit. Peel every object
  // inside the walk so a missing object or a blob cannot produce a false hit.
  if (baseRange && git(root, ['rev-list', '--max-count=1', '--stdin'], [0, 128],
      ['^' + head, ...requested.map(sha => sha + '^{commit}')].join('\n') + '\n') === '') {
    for (const sha of requested) reachable.add(sha);
    return reachable;
  }
  const objects = git(root, ['cat-file', '--batch-check=%(objectname) %(objecttype)'], [0],
    requested.map(sha => sha + '^{commit}').join('\n') + '\n').trimEnd().split(/\r?\n/);
  const peeled = new Map();
  for (const [index, row] of objects.entries()) {
    const [oid, type] = row.split(' ');
    if (type === 'commit') peeled.set(requested[index], oid);
  }
  if (!peeled.size) return reachable;
  const tips = new Set(peeled.values());
  if (tips.size === 1 && tips.has(head)) {
    for (const source of peeled.keys()) reachable.add(source);
    return reachable;
  }
  // Give dense selections room for each distinct commit, while bounding work in deep forks.
  // One extra entry signals truncation; only unclassified tips then need their own lookup.
  const limit = Math.min(256, Math.max(32, tips.size));
  const history = git(root, ['rev-list', '--max-count=' + (limit + 1), '--stdin'], [0],
    ['^' + head, ...tips].join('\n') + '\n').trim();
  const outside = new Set(history ? history.split(/\r?\n/) : []);
  if (outside.size > limit) {
    for (const oid of tips) {
      if (oid !== head && !outside.has(oid) && git(root, ['merge-base', '--is-ancestor', oid, head], [0, 1]) === null) {
        outside.add(oid);
      }
    }
  }
  for (const [source, oid] of peeled) if (!outside.has(oid)) reachable.add(source);
  return reachable;
}

async function matchingPatches(root, shas, pending) {
  const matches = new Map();
  // Check the newest candidates first. A miss needs at most one more Git pipeline.
  for (let start = 0; start < shas.length && pending.size;) {
    const end = start === 0 ? 16 : shas.length;
    const batch = shas.slice(start, end);
    const ids = await patchIds(root, batch);
    for (const sha of batch) {
      const id = ids.get(sha);
      if (pending.delete(id)) matches.set(id, sha);
    }
    start = end;
  }
  return matches;
}

export async function mapCommits(root, head, last, depth, reachable = reachableCommits(root, head, last.commits)) {
  const mapping = [];
  let index;
  for (const entry of last.commits) {
    let status = 'same', target = entry.sha;
    if (!reachable.has(entry.sha)) {
      if (!index) {
        const paths = Object.keys(last.files);
        // Git reads pathspecs after a standalone "--" on stdin. POSIX names
        // containing a line break cannot be represented there; pass those as argv.
        const regular = [], multiline = [];
        for (const file of paths) (/[\r\n]/.test(file) ? multiline : regular).push(file);
        const history = git(root, ['log', '--stdin', '--no-merges', '--format=%H%x00%s', '-z', '-n',
          String(depth), head, '--', ...multiline], [0], ['--', ...regular].join('\n') + '\n');
        const pending = new Set(), wantedSubjects = new Set();
        for (const candidate of last.commits) {
          if (reachable.has(candidate.sha)) continue;
          if (candidate.patchId) pending.add(candidate.patchId);
          if (typeof candidate.subject === 'string') wantedSubjects.add(candidate.subject.toLowerCase());
        }
        const shas = [], subjects = new Map();
        for (let start = 0; start < history.length && (pending.size || wantedSubjects.size);) {
          const shaEnd = history.indexOf('\0', start);
          const subjectEnd = history.indexOf('\0', shaEnd + 1);
          if (shaEnd < 0 || subjectEnd < 0) throw new Error('git log returned an incomplete commit');
          const sha = history.slice(start, shaEnd);
          if (pending.size) shas.push(sha);
          if (wantedSubjects.size) {
            const subject = history.slice(shaEnd + 1, subjectEnd).trim().toLowerCase();
            if (wantedSubjects.delete(subject)) subjects.set(subject, sha);
          }
          start = subjectEnd + 1;
        }
        index = { patches: await matchingPatches(root, shas, pending), subjects };
      }
      if (entry.patchId && index.patches.has(entry.patchId)) {
        status = 'patch'; target = index.patches.get(entry.patchId);
      } else if (index.subjects.has(entry.subject.toLowerCase())) {
        status = 'subject'; target = index.subjects.get(entry.subject.toLowerCase());
      } else { status = 'missing'; target = null; }
    }
    mapping.push({ source: entry.sha, target, status, subject: entry.subject });
  }
  return mapping;
}

// Git treats shallow boundaries as roots and omits deletions from their missing parents.
function assertCompleteHistory(root, candidates) {
  if (!candidates.length) return;
  const info = git(root, ['rev-parse', '--is-shallow-repository', '--git-path', 'shallow']);
  const firstLine = info.indexOf('\n');
  if (info.slice(0, firstLine).trim() !== 'true') return;
  const shallowFile = info.slice(firstLine + 1).trimEnd();
  const cutoffs = new Set(readFileSync(path.resolve(root, shallowFile), 'utf8').trim().split(/\r?\n/));
  if (candidates.some(sha => cutoffs.has(sha))) throw new Error('受測範圍的提交歷程不完整，請取得缺少的 Git 歷程');
}

export function selectedCommitPaths(root, shas, subjects, emptyCommits) {
  if (!shas.every(sha => typeof sha === 'string' && fullCommitId.test(sha))) throw new Error('紀錄的 commit SHA 無效');
  // Git omits parents at shallow boundaries. Include parents with the path query
  // so only candidate roots need the additional shallow-file check.
  const roots = [];
  const paths = changedPaths(root, shas, '', { subjects, roots, emptyCommits });
  assertCompleteHistory(root, roots);
  return paths;
}

function resolveCommitRefs(root, references) {
  if (references.length === 1) return [commit(root, references[0])];
  // Batch plain names, object IDs and parent selectors. Keep other revision
  // expressions under the original rev-parse --verify --end-of-options rules.
  const names = [...new Set(references.filter(ref =>
    /^[\p{L}\p{M}\p{N}_./-]+(?:[~^]\d*)*$/u.test(ref) && !ref.startsWith('-') && !ref.includes('..')))];
  const resolved = new Map();
  if (names.length) {
    const input = names.map(ref => ref + '^{commit}').join('\n') + '\n';
    const lines = git(root, ['cat-file', '--batch-check=%(objectname) %(objecttype)'], [0], input).trimEnd().split('\n');
    if (lines.length !== names.length) throw new Error('git cat-file returned an incomplete list of revisions');
    for (const [i, line] of lines.entries()) {
      const [sha, type] = line.split(' ');
      if (type === 'commit' && fullCommitId.test(sha)) resolved.set(names[i], sha);
    }
  }
  // cat-file can exit successfully for a missing object. Re-run verify for
  // unresolved refs in input order so failures keep their original diagnostic.
  return references.map(ref => {
    if (!resolved.has(ref)) resolved.set(ref, commit(root, ref));
    return resolved.get(ref);
  });
}

export function testedChanges(root, references, base, head, { resolved = false, subjects, emptyCommits, expectedShas } = {}) {
  if (references.length) {
    const pinned = resolved && references.every(ref => (ref === head || ref === base) && fullCommitId.test(ref));
    const shas = pinned ? references.map(ref => ref.toLowerCase()) : resolveCommitRefs(root, references);
    return { shas, paths: selectedCommitPaths(root, shas, subjects, emptyCommits) };
  }
  if (!base) throw new Error('記錄模式需要 --base 或 --commits');
  if (resolved && base === head && fullCommitId.test(head)) return { shas: [], paths: expectedShas?.size ? null : [] };
  const history = git(root, ['rev-list', '--parents', '--reverse', base + '..' + head, '--']).trim();
  const commits = [], shas = [], roots = [];
  for (const line of history.split(/\r?\n/)) {
    if (!line) continue;
    const parent = line.indexOf(' ');
    const sha = parent < 0 ? line : line.slice(0, parent);
    commits.push(sha);
    if (parent < 0) roots.push(sha);
    if (parent < 0 || line.indexOf(' ', parent + 1) < 0) shas.push(sha);
  }
  assertCompleteHistory(root, roots);
  // Older explicit selections also stored a base. Their paths come from the
  // selected commits once the range is known to contain a different set.
  if (expectedShas && (expectedShas.size !== shas.length || shas.some(sha => !expectedShas.has(sha)))) {
    return { shas, paths: null };
  }
  // Keep patch/subject mapping limited to ordinary commits. Merge resolutions
  // still contribute paths, including edits subsequently reverted in the range.
  let rangeDiff = '';
  if (commits.length !== shas.length) {
    // A merge can keep the first parent's tree and still differ from the
    // incoming baseline. Capture that net delta from their common ancestor.
    const diff = ['diff', '--no-renames', '--ignore-submodules=none', '--name-only', '-z'];
    rangeDiff = git(root, [...diff, '--merge-base', base, head, '--'], [0, 128, 129]);
    if (rangeDiff === null) {
      // Older Git or histories without exactly one merge base need the original lookup.
      const ancestor = git(root, ['merge-base', base, head], [0, 1])?.trim();
      rangeDiff = ancestor ? git(root, [...diff, ancestor, head, '--']) : '';
    }
  }
  return { shas, paths: changedPaths(root, commits, rangeDiff, { subjects, emptyCommits }) };
}
