import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { commitInfo, isAncestor, safeRemoteUrl, sameRemoteUrl, reachableCommits, repoIdentity, selectedCommitPaths, testedChanges, treeEntriesAt } from '../scripts/lib/verification-git.mjs';
import { fixture, localVerification } from './verification-fixture.mjs';

test('tree snapshots preserve own prototype-named paths and first selection order', t => {
  const { repo, git } = fixture(t);
  fs.writeFileSync(path.join(repo, '__proto__'), 'selected');
  git('add', '--', '__proto__');
  git('commit', '-qm', 'prototype-named path');
  const paths = ['constructor', '__proto__', 'toString', '__proto__'];
  const snapshot = treeEntriesAt(repo, 'HEAD', paths, { includeSizes: true });
  assert.deepEqual(treeEntriesAt(repo, 'HEAD', new Set(paths), { includeSizes: true }), snapshot);
  for (const record of Object.values(snapshot)) {
    assert.equal(Object.getPrototypeOf(record), Object.prototype);
    assert.deepEqual(Object.keys(record), ['constructor', '__proto__', 'toString']);
    assert.equal(record.constructor, null);
    assert.equal(record.toString, null);
  }
  assert.match(snapshot.blobs.__proto__, /^[\da-f]{40,64}$/);
  assert.equal(snapshot.sizes.__proto__, 8);
});

test('verification fingerprints keep Git defaults across prefix, rename, hunk, binary and encoding settings', async t => {
  const { repo, git, output } = fixture(t);
  const write = (file, bytes) => fs.writeFileSync(path.join(repo, file), bytes);
  const rows = Array.from({ length: 32 }, (_, i) => 'line ' + i);
  write('rename-before', 'unchanged\n');
  write('binary', Buffer.from([0, 1, 2]));
  write('spaced.txt', rows.join('\n') + '\n');
  git('add', '.');
  git('commit', '-qm', 'baseline');
  fs.renameSync(path.join(repo, 'rename-before'), path.join(repo, 'rename-after'));
  write('binary', Buffer.from([0, 3, 4]));
  rows[6] = 'first';
  rows[15] = 'second';
  write('spaced.txt', rows.join('\n') + '\n');
  git('add', '-A');
  git('commit', '-qm', 'café');
  const head = git('rev-parse', 'HEAD');
  const original = (await commitInfo(repo, [head]))[0];
  assert.equal(original.subject, 'café');
  function legacyPatchId(abbrev) {
    const diff = execFileSync('git', ['-C', repo, '-c', 'core.abbrev=' + abbrev, '-c', 'diff.noprefix=false',
      '-c', 'diff.renames=true', '-c', 'diff.interHunkContext=0', 'show', '--format=', head]);
    return execFileSync('git', ['patch-id', '--stable'], { input: diff, encoding: 'utf8' }).split(' ')[0];
  }
  assert.equal(original.patchId, legacyPatchId('auto'));
  const oldCustomId = legacyPatchId('12');
  assert.notEqual(oldCustomId, original.patchId);
  const overrides = path.join(repo, '.git', 'fingerprint-options');
  git('config', 'include.path', 'fingerprint-options');
  for (const [name, setting] of [['diff.noprefix', 'true'], ['diff.renames', 'false'],
    ['diff.interHunkContext', '12'], ['core.abbrev', '12'], ['i18n.logOutputEncoding', 'latin1']]) {
    const [section, key] = name.split('.');
    fs.writeFileSync(overrides, '[' + section + ']\n\t' + key + ' = ' + setting + '\n');
    assert.deepEqual((await commitInfo(repo, [head]))[0], original, name);
  }
  fs.unlinkSync(overrides);
  const verify = localVerification(t, repo, output);
  const round = await verify(0, '--record', '--commits', head, '--passed', '1');
  git('switch', '--detach', '--quiet', head + '^');
  git('commit', '--allow-empty', '-qm', 'new parent');
  git('cherry-pick', head);
  assert.equal((await verify(1, '--check')).commits[0].status, 'patch');
  round.commits[0].patchId = oldCustomId;
  fs.writeFileSync(path.join(output, 'verification.json'), JSON.stringify({ rounds: [round] }));
  const historical = await verify(1, '--check');
  assert.equal(historical.commits[0].status, 'subject');
  assert.equal(historical.verdict, 'rerun');
});

test('history retains raw Git paths and patch identity across local diff settings', async t => {
  const { repo, git } = fixture(t);
  const file = path.join(repo, 'observed.data');
  const lines = Array.from({ length: 30 }, (_, i) => 'original ' + i);
  fs.writeFileSync(path.join(repo, '.gitattributes'), '*.data diff=masked\n');
  fs.writeFileSync(file, lines.join('\n') + '\n');
  git('add', '.');
  git('commit', '-qm', 'baseline');
  lines[10] = 'tested change';
  fs.writeFileSync(file, lines.join('\n') + '\n');
  git('commit', '-qam', 'verification marker');
  const head = git('rev-parse', 'HEAD');
  const baseline = (await commitInfo(repo, [head]))[0];
  assert.ok(baseline.patchId);
  const config = path.join(repo, '.git', 'config');
  fs.appendFileSync(config, '\n[diff "masked"]\n\ttextconv = node -p 1\n[diff]\n\tcontext = 0\n\talgorithm = histogram\n');
  assert.deepEqual((await commitInfo(repo, [head]))[0], baseline);

  git('update-index', '--add', '--cacheinfo', '160000,' + head + ',dependency');
  git('commit', '-qm', 'record gitlink');
  const linked = git('rev-parse', 'HEAD');
  const linkInfo = (await commitInfo(repo, [linked]))[0];
  assert.ok(linkInfo.patchId);
  fs.appendFileSync(config, '[diff]\n\tignoreSubmodules = all\n\tsubmodule = log\n');
  assert.deepEqual((await commitInfo(repo, [linked]))[0], linkInfo);
  let splitHistories = 0;
  const split = String.prototype.split;
  const observe = t.mock.method(String.prototype, 'split', function(separator, ...args) {
    if (separator === '\0' && this.includes('observed.data') && this.includes('verification marker')) splitHistories++;
    return split.call(this, separator, ...args);
  });
  const subjects = new Map();
  assert.deepEqual(selectedCommitPaths(repo, [head, linked], subjects), ['dependency', 'observed.data']);
  assert.equal(subjects.get(head), 'verification marker');
  assert.equal(splitHistories, 0);
  observe.mock.restore();

  // Construct an invalid UTF-8 filename in a Git tree without asking the host filesystem to create it.
  const blob = git('rev-parse', head + ':observed.data');
  const bytes = Buffer.concat([Buffer.from('100644 path'), Buffer.from([0xff, 0]), Buffer.from(blob, 'hex')]);
  const tree = execFileSync('git', ['-C', repo, 'hash-object', '-w', '-t', 'tree', '--stdin'], { input: bytes, encoding: 'utf8' }).trim();
  const badPathCommit = git('commit-tree', tree, '-m', 'invalid path');
  assert.throws(() => selectedCommitPaths(repo, [badPathCommit]), /Invalid UTF-8 in git show output/);
});

test('repository identity follows Git remote selection and fetch URL semantics', t => {
  const { git, repo } = fixture(t);
  const check = remote => assert.deepEqual(repoIdentity(repo), {
    name: path.basename(repo), url: remote ? git('remote', 'get-url', '--', remote) : '',
  });
  check();
  git('remote', 'add', 'z-last', 'fixture:last');
  git('remote', 'add', 'alpha', 'fixture:first');
  // A push URL can look like a complete extra remote in the line-oriented verbose listing.
  git('config', 'remote.alpha.pushurl', 'push (push)\norigin\tspoof (fetch)\norigin\tspoof');
  const legacy = path.join(repo, '.git', 'remotes');
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, 'origin'), 'URL: legacy:origin\n');
  check('alpha');

  fs.appendFileSync(path.join(repo, '.git', 'config'), [
    '[remote "origin"]', '\turl = fixture:fetch', '\turl = fixture:alternate', '\tpushurl = fixture:push', '',
  ].join('\n'));
  check('origin');
  git('config', 'url.https://EXAMPLE.invalid/.insteadOf', 'fixture:');
  check('origin');
  git('config', 'url.specific:.insteadOf', 'fixture:f');
  check('origin');

  // An empty URL resets earlier entries. A later URL can contain literal line breaks.
  git('config', '--add', 'remote.origin.url', '');
  git('config', '--add', 'remote.origin.url', 'local:line one\nline two (fetch)');
  check('origin');

  git('config', '--replace-all', 'remote.origin.url', 'local:working');
  git('config', 'remote.origin.fetch', 'invalid refspec');
  assert.throws(() => repoIdentity(repo), /invalid refspec/i);
});

test('records stable Git patch IDs, detects cherry-picks, rewrites, missing commits and dirty original tests', async t => {
  const { git, repo, base, output, run } = fixture(t);
  const file = path.join(repo, '資料.txt');
  fs.writeFileSync(file, 'tested\n');
  git('add', '.');
  git('commit', '-qm', '受測變更');
  const [source, blob] = git('rev-parse', 'HEAD', 'HEAD:資料.txt').split(/\r?\n/);
  const verify = localVerification(t, repo, output);
  const recordArgs = ['--record', '--commits', source, '--passed', '1'];
  const round = run(0, ...recordArgs);
  const diff = execFileSync('git', ['-c', 'core.quotepath=false', 'show', '--format=', source], { cwd: repo });
  const id = execFileSync('git', ['patch-id', '--stable'], { cwd: repo, input: diff, encoding: 'utf8' }).split(' ')[0];
  assert.equal(round.commits[0].patchId, id);
  assert.equal(round.files['資料.txt'], blob);
  fs.appendFileSync(file, 'dirty');
  assert.deepEqual((await verify(0, ...recordArgs)).dirtyPaths, ['資料.txt']);
  git('restore', '--', '資料.txt');
  assert.equal((await verify(1, '--check')).verdict, 'rerun');
  // Reuse the first clean round to exercise historical snapshots that exceed Win32 argv limits.
  const recordFile = path.join(output, 'verification.json');
  const prefix = 'removed/' + 'x'.repeat(200);
  for (let i = 0; i < 160; i++) round.files[prefix + i] = null;
  assert.ok(Object.keys(round.files).join(' ').length > 32767);
  fs.writeFileSync(recordFile, JSON.stringify({ rounds: [round] }));
  git('switch', '-qc', 'target', base);
  fs.writeFileSync(path.join(repo, 'other'), 'unrelated\n');
  git('add', '.');
  git('commit', '-qm', 'another');
  assert.equal((await verify(1, '--check')).commits[0].status, 'missing');
  git('cherry-pick', source);
  assert.equal((await verify(1, '--check')).commits[0].status, 'patch');
  fs.writeFileSync(file, 'rewritten\n');
  git('commit', '-a', '--amend', '--no-edit', '-q');
  assert.equal(run(1, '--check').commits[0].status, 'subject');
});

test('empty-range records do not validate diverged histories, including repositories with the same remote', async t => {
  const { run, git, base, repo, output } = fixture(t);
  const verify = localVerification(t, repo, output);
  run(0, '--record', '--base', base);
  checkoutGraph(repo, base, [
    ['main-change', ['base'], { change: 'main' }],
    ['diverged', ['base'], { change: 'other' }],
    ['unrelated', [], { new: 'new' }],
  ]);
  assert.equal((await verify(1, '--check')).verdict, 'rerun');
  git('remote', 'add', 'origin', 'https://example.invalid/fixture');
  git('switch', '--quiet', 'main-change');
  await verify(0, '--record', '--base', 'HEAD');
  git('switch', '--quiet', 'diverged');
  assert.equal(run(1, '--check').verdict, 'rerun');
});

test('本機路徑的井號是檔名，file URL 的片段仍屬敏感資訊', () => {
  const directory = path.resolve('local#checkout', 'repo.git');
  assert.equal(safeRemoteUrl(directory), directory);
  assert.ok(!safeRemoteUrl(pathToFileURL(directory).href + '#fixture-fragment').includes('fixture-fragment'));
});

test('敏感的遠端網址只保存識別指紋，檢查舊紀錄時不回顯也不重寫原件', async t => {
  const { git, repo, output } = fixture(t);
  const verify = localVerification(t, repo, output);
  const file = path.join(output, 'verification.json');
  const url = 'https://fixture-owner:fixture-password@EXAMPLE.invalid/Team/Repo.git';
  git('remote', 'add', 'origin', url);
  const round = await verify(0, '--record', '--base', 'HEAD');
  assert.ok(/^bdd-remote-sha256:[a-f0-9]{64}$/.test(round.repo.url));
  assert.ok(!fs.readFileSync(file, 'utf8').includes('fixture-'));
  assert.equal((await verify(0, '--check')).verdict, 'current');

  round.repo.url = url;
  const original = JSON.stringify({ rounds: [round] });
  fs.writeFileSync(file, original);
  const legacy = await verify(0, '--check', '--brief');
  assert.equal(legacy.recorded.repo.url, legacy.current.repo.url);
  assert.ok(!JSON.stringify(legacy).includes('fixture-'));
  git('remote', 'set-url', 'origin', 'https://fixture-other@example.invalid/Team/Repo');
  const mismatch = await verify(1, '--check');
  assert.equal(mismatch.verdict, 'rerun');
  assert.notEqual(mismatch.recorded.repo.url, mismatch.current.repo.url);
  assert.ok(!JSON.stringify(mismatch).includes('fixture-'));
  await assert.rejects(verify(0, '--record', '--base', 'HEAD'),
    error => /遠端網址/.test(error.message) && !error.message.includes('fixture-'));
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.equal(fs.existsSync(file + '.lock'), false);
});

test('insteadOf 合成與 Git get-url 回退皆保護憑證並區分查詢或片段', t => {
  const { git, repo } = fixture(t);
  git('remote', 'add', 'origin', 'lab:Team/Repo.git');
  git('config', 'url.https://fixture-account@example.invalid/.insteadOf', 'lab:');
  const rewritten = repoIdentity(repo).url;
  assert.ok(/^bdd-remote-sha256:[a-f0-9]{64}$/.test(rewritten));
  git('config', 'remote.origin.fetch', '+refs/heads/main:refs/remotes/origin/main');
  assert.equal(repoIdentity(repo).url, rewritten);
  const fingerprints = new Set([rewritten]);
  for (const remote of ['https://example.invalid/Team/Repo?fixture-query',
    'https://example.invalid/Team/Repo?fixture-query.git', 'https://example.invalid/Team/Repo#fixture-fragment',
    'ssh://User:fixture-password@example.invalid/Team/Repo', 'http://fixture-account@example.invalid/Team/Repo']) {
    git('remote', 'set-url', 'origin', remote);
    const actual = repoIdentity(repo).url;
    assert.ok(/^bdd-remote-sha256:[a-f0-9]{64}$/.test(actual));
    assert.equal(fingerprints.has(actual), false);
    fingerprints.add(actual);
  }
  for (const remote of ['ssh://User@example.invalid/Team/Repo', 'User@host:Team/Repo.git']) {
    git('remote', 'set-url', 'origin', remote);
    assert.equal(repoIdentity(repo).url, remote);
  }
  git('config', 'remote.origin.fetch', 'invalid https://fixture-account@example.invalid');
  assert.throws(() => repoIdentity(repo), error => !error.message.includes('fixture-account'));
});

test('same HEAD still requires the same remote repository path and account', async t => {
  const { git, repo, output } = fixture(t);
  const verify = localVerification(t, repo, output);
  git('remote', 'add', 'origin', 'https://Owner@EXAMPLE.invalid/Team/Repo.git');
  await verify(0, '--record', '--base', 'HEAD');
  git('remote', 'set-url', 'origin', 'https://Owner@example.invalid/Team/Repo/');
  assert.equal((await verify(0, '--check')).verdict, 'current');
  for (const url of ['https://Owner@example.invalid/team/repo', 'https://owner@example.invalid/Team/Repo']) {
    git('remote', 'set-url', 'origin', url);
    assert.equal((await verify(1, '--check')).verdict, 'rerun');
  }
  if (process.platform === 'win32') {
    const local = path.join(repo, '.git'), alt = path.join(repo, '.GIT');
    git('remote', 'set-url', 'origin', local);
    await verify(0, '--record', '--base', 'HEAD');
    for (const url of [alt, pathToFileURL(alt).href]) {
      git('remote', 'set-url', 'origin', url);
      const same = fs.existsSync(alt) && fs.realpathSync.native(alt) === fs.realpathSync.native(local);
      assert.equal((await verify(same ? 0 : 1, '--check')).verdict, same ? 'current' : 'rerun');
    }
    assert.equal(sameRemoteUrl(path.join(repo, 'missing.git'), path.join(repo, 'MISSING.git')), false);
    assert.equal(sameRemoteUrl(local, pathToFileURL(path.dirname(repo)).href), false);
  }
  const lookups = t.mock.method(fs.realpathSync, 'native', () => assert.fail('unexpected filesystem probe'));
  assert.equal(sameRemoteUrl(repo, repo), true);
  for (const value of ['\\\\server\\share\\repo', 'file://server/share/repo', 'file:////server/share/repo',
    'ssh://User@example.invalid/Team/Repo', 'User@host:path', 'https://example.invalid/Team/Repo']) {
    assert.equal(sameRemoteUrl(value, value + '-other'), false);
  }
  assert.equal(lookups.mock.callCount(), 0);
});

test('a recreated deleted test path stays dirty when Git hides untracked files', async t => {
  const { git, repo, output, base } = fixture(t);
  const verify = localVerification(t, repo, output);
  git('rm', 'readme');
  git('commit', '-qm', 'remove file');
  await verify(0, '--record', '--base', base);
  git('config', 'status.showUntrackedFiles', 'no');
  fs.writeFileSync(path.join(repo, 'readme'), 'local replacement');
  assert.deepEqual((await verify(1, '--check')).dirtyPaths, ['readme']);
  fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '\n/readme\n');
  assert.equal(git('status', '--porcelain'), '');
  assert.deepEqual((await verify(1, '--check')).dirtyPaths, ['readme']);
  assert.deepEqual((await verify(0, '--record', '--base', base)).dirtyPaths, ['readme']);
});

test('verification cannot certify tested paths hidden by index flags', async t => {
  const { git, repo, output, base } = fixture(t);
  const verify = localVerification(t, repo, output);
  fs.writeFileSync(path.join(repo, 'readme'), 'tested');
  git('commit', '-qam', 'test change');
  await verify(0, '--record', '--base', base);
  for (const flag of ['assume-unchanged', 'skip-worktree']) {
    git('update-index', '--' + flag, 'readme');
    fs.writeFileSync(path.join(repo, 'readme'), 'not tested');
    assert.equal(git('status', '--porcelain'), '');
    assert.ok((await verify(1, '--check', '--brief')).reasons.some(reason => reason.includes('readme') && reason.includes(flag)));
    fs.writeFileSync(path.join(repo, 'readme'), 'tested');
    git('update-index', '--no-' + flag, 'readme');
  }
  assert.equal((await verify(0, '--check')).verdict, 'current');
});

test('mode-only changes invalidate both new and historical verification rounds', async t => {
  const { repo, git, base, output, run } = fixture(t);
  const verify = localVerification(t, repo, output);
  git('config', 'core.filemode', 'false');
  fs.writeFileSync(path.join(repo, 'run.sh'), 'exit 0\n');
  git('add', '--chmod=+x', '--', 'run.sh');
  git('commit', '-qm', 'add executable');
  const round = run(0, '--record', '--base', base);
  git('commit', '--allow-empty', '-qm', 'unchanged script');
  assert.equal((await verify(0, '--check')).verdict, 'still-valid');
  git('update-index', '--chmod=-x', '--', 'run.sh');
  git('commit', '-qm', 'remove execute permission');
  const [nonExecutable, scriptBlob] = git('rev-parse', 'HEAD', 'HEAD:run.sh').split(/\r?\n/);
  assert.equal(round.files['run.sh'], scriptBlob);
  assert.deepEqual((await verify(1, '--check')).changedFiles, ['run.sh']);
  assert.equal(round.fileModes['run.sh'], '100755');
  delete round.fileModes;
  fs.writeFileSync(path.join(output, 'verification.json'), JSON.stringify({ rounds: [round] }));
  assert.deepEqual((await verify(1, '--check')).changedFiles, ['run.sh']);
  git('switch', '--detach', base);
  git('restore', '--source', nonExecutable, '--staged', '--worktree', '--', 'run.sh');
  git('commit', '-qm', 'add script on a divergent branch');
  assert.deepEqual((await verify(1, '--check')).changedFiles, ['run.sh']);
  fs.writeFileSync(path.join(repo, 'run.sh'), 'exit 1\n');
  git('commit', '-qam', 'change script contents');
  const trace = path.join(output, 'changed-blob.ndjson');
  const result = await localVerification(t, repo, output, trace)(1, '--check');
  assert.deepEqual(result.changedFiles, ['run.sh']);
  const trees = fs.readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse)
    .filter(event => event.event === 'start' && event.argv.includes('ls-tree'));
  assert.equal(trees.length, 1);
});

test('checks reachable commits in a batch and preserves order and duplicate explicit selections', async t => {
  const { repo, git, base, output } = fixture(t);
  const verify = localVerification(t, repo, output);
  importHistory(repo, base, 4);
  git('switch', '-q', 'tested');
  // The tested checkout can include a commit omitted from the explicit selection.
  const [, ...commits] = git('rev-list', base + '..HEAD').split(/\r?\n/);
  commits.push(commits[1]);
  const recordTrace = path.join(output, 'empty-commits.ndjson');
  const round = await localVerification(t, repo, output, recordTrace)(0, '--record', '--commits', commits.join(','));
  assert.deepEqual(round.commits.map(c => [c.sha, c.patchId]), commits.map(sha => [sha, '']));
  const startsIn = file => fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).map(JSON.parse)
    .filter(row => row.event === 'start').map(row => row.argv);
  assert.ok(!startsIn(recordTrace).some(argv => argv.includes('--patch') || argv.includes('patch-id')));
  assert.equal((await verify(0, '--check')).verdict, 'current');
  git('commit', '--allow-empty', '-qm', 'unrelated later commit');
  const trace = path.join(output, 'check-trace.ndjson');
  const checked = await localVerification(t, repo, output, trace)(0, '--check');
  assert.equal(checked.verdict, 'still-valid');
  assert.deepEqual(checked.commits.map(c => [c.source, c.status]), commits.map(sha => [sha, 'same']));
  const starts = startsIn(trace);
  const historyCalls = starts.filter(argv => ['cat-file', 'merge-base', 'rev-list'].some(cmd => argv.includes(cmd)));
  assert.ok(historyCalls.length <= 2, JSON.stringify(historyCalls));
  // A legacy explicit selection can carry the base of a larger range.
  round.base = base;
  delete round.fileScope;
  fs.writeFileSync(path.join(output, 'verification.json'), JSON.stringify({ rounds: [round] }));
  const legacyTrace = path.join(output, 'legacy-range.ndjson');
  const legacy = await localVerification(t, repo, output, legacyTrace)(0, '--check');
  assert.deepEqual(legacy, checked);
  assert.equal(startsIn(legacyTrace).filter(argv => argv.includes('--name-only')).length, 1);
  const currentHead = git('rev-parse', 'HEAD');
  const rangeTrace = path.join(output, 'reachable-range.ndjson');
  const previous = process.env.GIT_TRACE2_EVENT;
  try {
    process.env.GIT_TRACE2_EVENT = rangeTrace;
    assert.deepEqual(reachableCommits(repo, currentHead, round.commits, round.head, true),
      new Set([currentHead, ...commits, round.head]));
  } finally {
    if (previous === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = previous;
  }
  const rangeCalls = startsIn(rangeTrace);
  assert.equal(rangeCalls.length, 1);
  assert.ok(rangeCalls[0].includes('rev-list'));
  const blob = git('rev-parse', 'HEAD:readme');
  assert.deepEqual(reachableCommits(repo, currentHead, [{ sha: base }, { sha: blob }], base, true), new Set([currentHead, base]));
});

test('checks one distinct recorded commit in a single ancestry query and distinguishes missing objects', async t => {
  const { repo, output, git, base } = fixture(t);
  const verify = localVerification(t, repo, output);
  await verify(0, '--record', '--commits', base + ',' + base);
  git('commit', '--allow-empty', '-qm', 'later');
  const trace = path.join(output, 'ancestor.ndjson');
  const result = await localVerification(t, repo, output, trace)(0, '--check');

  assert.equal(result.verdict, 'still-valid');
  assert.deepEqual(result.commits.map(c => [c.source, c.status]), [[base, 'same'], [base, 'same']]);
  const commands = fs.readFileSync(trace, 'utf8').trim().split(/\r?\n/).map(row => JSON.parse(row))
    .filter(row => row.event === 'start').map(row => row.argv);
  assert.equal(commands.filter(argv => ['cat-file', 'merge-base', 'rev-list'].some(cmd => argv.includes(cmd))).length, 1);
  const missing = '0'.repeat(base.length);
  assert.equal(isAncestor(repo, missing, base), false);
  assert.equal(isAncestor(repo, git('rev-parse', 'HEAD:readme'), base), false);
  assert.throws(() => isAncestor(repo, base, missing));
});

test('unreachable commits without patch IDs use subjects and only mixed patches need history diffs', async t => {
  const { repo, output, git, base } = fixture(t);
  const verify = localVerification(t, repo, output);
  checkoutGraph(repo, base, [
    ['marker', ['base'], {}, 'release marker'],
    ['removed', ['marker'], {}, 'removed marker'],
    ['tested', ['removed'], { change: 'tested\n' }, 'tested change'],
  ]);
  const [marker, missing, change] = git('rev-parse', 'HEAD~2', 'HEAD~1', 'HEAD').split(/\r?\n/);
  const round = await verify(0, '--record', '--commits', [base, marker, missing, change].join(','));
  const [ancestor, empty, removed, patch] = round.commits;
  assert.ok(ancestor.patchId && patch.patchId);
  assert.equal(empty.patchId, '');
  assert.equal(removed.patchId, '');
  git('switch', '-qc', 'rewritten', base);
  git('cherry-pick', '--no-commit', change);
  git('commit', '-qm', 'release marker');
  const replacement = git('rev-parse', 'HEAD');

  async function check(name, commits, expected, pipelines) {
    fs.writeFileSync(path.join(output, 'verification.json'), JSON.stringify({ rounds: [{ ...round, commits }] }));
    const trace = path.join(output, name + '.ndjson');
    const result = await localVerification(t, repo, output, trace)(1, '--check');
    assert.deepEqual(result.commits.map(c => [c.source, c.status, c.target]), expected);
    const commands = fs.readFileSync(trace, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line))
      .filter(event => event.event === 'start').map(event => event.argv);
    assert.equal(commands.filter(argv => argv.includes('show') && argv.includes('--patch')).length, pipelines);
    assert.equal(commands.filter(argv => argv.includes('patch-id')).length, pipelines);
  }
  await check('subjects', [ancestor, empty, removed], [[base, 'same', base], [marker, 'subject', replacement], [missing, 'missing', null]], 0);
  await check('mixed', [empty, patch], [[marker, 'subject', replacement], [change, 'patch', replacement]], 1);
});

function importHistory(repo, base, length, { editReadme = false } = {}) {
  // A single import keeps the deep history inexpensive on Windows.
  const history = Array.from({ length }, (_, index) => {
    const n = index + 1;
    return ['commit refs/heads/tested', 'mark :' + n, 'committer Fixture <fixture@example.invalid> ' + (1700000000 + n) + ' +0000',
      'data <<END', 'tested ' + n, 'END', 'from ' + (index ? ':' + index : base),
      ...(editReadme ? ['M 100644 inline readme', 'data <<END', String(n), 'END'] : []), '', ''].join('\n');
  });
  execFileSync('git', ['fast-import', '--quiet'], { cwd: repo, input: history.join('') + 'done\n' });
}

test('large verification histories adapt their batch and fall back beyond its bound', async t => {
  const { repo, output, git, base } = fixture(t);
  const verify = localVerification(t, repo, output);
  importHistory(repo, base, 259);
  const chain = git('rev-list', '--reverse', base + '..tested').split(/\r?\n/);
  const round = await verify(0, '--record', '--commits', base);
  // Current HEAD is the common ancestor, so all selected commits are outside it.
  for (const [length, fallbackCount] of [[48, 0], [259, 2]]) {
    const commits = chain.slice(0, length).map((sha, i) => ({ sha, subject: 'tested ' + (i + 1), patchId: '' }));
    fs.writeFileSync(path.join(output, 'verification.json'), JSON.stringify({
      rounds: [{ ...round, head: commits.at(-1).sha, commits }],
    }));
    const trace = path.join(output, 'batch-' + length + '.ndjson');
    const result = await localVerification(t, repo, output, trace)(1, '--check');

    assert.deepEqual(result.commits.map(c => [c.source, c.status]), commits.map(c => [c.sha, 'missing']));
    const calls = fs.readFileSync(trace, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line))
      .filter(event => event.event === 'start').map(event => event.argv);
    assert.equal(calls.filter(argv => argv.includes('rev-list')).length, 1);
    assert.equal(calls.filter(argv => argv.includes('--is-ancestor')).length, fallbackCount);
  }
});

test('multiple annotated tags at the tested HEAD are reachable without walking history', t => {
  const { repo, output, git, base } = fixture(t);
  for (const name of ['first', 'second']) git('tag', '-a', '--no-sign', name, base, '-m', name);
  const tags = git('rev-parse', 'first', 'second').split(/\r?\n/);
  const trace = path.join(output, 'tag-lookups.ndjson');
  const previousTrace = process.env.GIT_TRACE2_EVENT;
  try {
    process.env.GIT_TRACE2_EVENT = trace;
    const missing = '0'.repeat(base.length);
    assert.deepEqual(reachableCommits(repo, base, [...tags, missing].map(sha => ({ sha }))), new Set([base, ...tags]));
  } finally {
    if (previousTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = previousTrace;
  }
  const commands = fs.readFileSync(trace, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.equal(commands.filter(e => e.event === 'start' && e.argv.includes('cat-file')).length, 1);
  assert.ok(!commands.some(e => e.event === 'start' && e.argv.includes('rev-list')));
});

test('mixed and truncated histories classify original SHAs, tag objects and missing objects independently', async t => {
  const { repo, output, git, base } = fixture(t);
  const verify = localVerification(t, repo, output);
  importHistory(repo, base, 48, { editReadme: true });
  git('switch', '-q', 'tested');
  const chain = git('rev-list', '--reverse', base + '..HEAD').split(/\r?\n/);
  const selected = [1, 8, 11, 46, 47, 48].map(n => chain[n - 1]);
  const round = await verify(0, '--record', '--commits', selected.join(','));
  git('tag', '-a', '--no-sign', 'inside', selected[1], '-m', 'ancestor');
  git('tag', '-a', '--no-sign', 'outside', selected[5], '-m', 'divergent');
  const [inside, outside, readme] = git('rev-parse', 'inside', 'outside', 'HEAD:readme').split(/\r?\n/);
  round.commits.push({ ...round.commits[1], sha: inside },
    { ...round.commits[5], sha: outside }, { ...round.commits[5], sha: selected[5].toUpperCase() },
    { sha: '0'.repeat(base.length), subject: 'absent object', patchId: '' },
    { sha: readme, subject: 'not a commit', patchId: '' });
  fs.writeFileSync(path.join(output, 'verification.json'), JSON.stringify({ rounds: [round] }));

  async function checkFork(branch, from, expected, fallbackShas) {
    git('switch', '-qc', branch, from);
    git('commit', '--allow-empty', '-qm', branch);
    const trace = path.join(output, branch + '.ndjson');
    const result = await localVerification(t, repo, output, trace)(1, '--check');

    assert.equal(result.verdict, 'rerun');
    assert.ok(result.reasons.includes('目前 HEAD 並非由受測版本前進'));
    assert.deepEqual(result.commits.map(c => c.source), round.commits.map(c => c.sha));
    assert.deepEqual(result.commits.map(c => c.status), expected);
    const calls = fs.readFileSync(trace, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line))
      .filter(event => event.event === 'start').map(event => event.argv);
    assert.equal(calls.filter(argv => argv.includes('cat-file') && argv.includes('-e')).length, 0);
    assert.equal(calls.filter(argv => argv.includes('rev-list')).length, 1);
    assert.deepEqual(calls.filter(argv => argv.includes('--is-ancestor')).map(argv => argv.at(-2)).sort(), fallbackShas.sort());
  }
  await checkFork('one-diverged', chain[46], ['same', 'same', 'same', 'same', 'same', 'missing', 'same', 'missing', 'missing', 'missing', 'missing'], []);
  // Outside this older fork, commit 11 lies beyond the bounded page and is still missing.
  await checkFork('deep-fork', chain[7], ['same', 'same', 'missing', 'missing', 'missing', 'missing', 'same', 'missing', 'missing', 'missing', 'missing'],
    [selected[0], selected[1], selected[2]]);
});

test('records touched paths and ordered subjects in one Git query across explicit commits', async t => {
  const { repo, output, git, base, args } = fixture(t);
  git('config', 'core.logAllRefUpdates', 'true');
  const name = process.platform === 'win32' ? '[暫存] file' : '[暫存]\nfile';
  checkoutGraph(repo, base, [
    ['side', ['base'], { 'only-on-side': 'side' }],
    ['added', ['base'], { [name]: 'temporary', '.bdd/note': 'internal' }, '加入暫存檔'],
    ['remove', ['added'], { [name]: null }],
    ['joined', ['remove', 'side'], { 'only-on-side': 'side' }, 'merge side'],
  ]);
  const [merge, remove, add, sideBlob, blob] = git('rev-parse',
    'HEAD', 'HEAD^1', 'HEAD^1^', 'HEAD:only-on-side', base + ':readme').split(/\r?\n/);

  // Construct the tree directly so even Windows can exercise names containing newlines.
  const multiline = '\nfirst\npath';
  const tree = execFileSync('git', ['mktree', '-z'], { cwd: repo, encoding: 'utf8',
    input: [multiline, base, 'readme'].map(p => '100644 blob ' + blob + '\t' + p + '\0').join('') }).trim();
  const unnamed = git('commit-tree', tree, '-p', base, '-m', '');
  const empty = git('commit-tree', tree, '-p', unnamed, '-m', '');

  git('tag', '-a', '--no-sign', '測試/baseline', add, '-m', 'feature baseline');
  const references = ['HEAD^1', empty, 'HEAD', '測試/baseline', unnamed, remove, 'HEAD@{0}', 'HEAD@{0}'];
  const selected = [remove, empty, merge, add, unnamed, remove, merge, merge];
  const trace = path.join(output, 'git-trace.ndjson');
  const res = spawnSync(process.execPath, args('--record', '--commits', references.join(',')), {
    cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_TRACE2_EVENT: trace },
  });
  assert.equal(res.status, 0, res.stderr + res.stdout);
  const round = JSON.parse(res.stdout);
  assert.deepEqual(round.commits.map(c => c.sha), selected);
  assert.deepEqual(round.commits.map(c => c.subject), ['remove', '', 'merge side', '加入暫存檔', '', 'remove', 'merge side', 'merge side']);
  assert.equal(round.commits[1].patchId, '');
  assert.deepEqual(round.files, { [name]: null, [multiline]: null, [base]: null, 'only-on-side': sideBlob });

  const queries = fs.readFileSync(trace, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line))
    .filter(event => event.event === 'start').map(event => event.argv);
  assert.equal(queries.filter(argv => argv.includes('show') && argv.includes('--name-only')).length, 1);
  assert.equal(queries.filter(argv => argv.includes('--is-shallow-repository')).length, 0);
  assert.equal(queries.filter(argv => argv.includes('log')).length, 0);
  assert.equal(queries.filter(argv => argv.includes('cat-file') && argv.some(a => a.startsWith('--batch-check'))).length, 1);
  assert.ok(queries.filter(argv => argv.includes('rev-parse') && argv.includes('--verify')).length <= 2);
  assert.equal(queries.filter(argv => argv.includes('HEAD@{0}^{commit}')).length, 1);

  const record = path.join(output, 'verification.json');
  const published = fs.readFileSync(record);
  const verify = localVerification(t, repo, output);
  for (const invalid of ['no-such-commit', sideBlob, '--not-a-revision']) {
    await assert.rejects(verify(0, '--record', '--commits', 'HEAD,' + invalid + ',' + add), /git .*rev-parse/);
    assert.deepEqual(fs.readFileSync(record), published);
  }
});

test('explicit merge selections track rename endpoints and recheck incomplete historical rounds', async t => {
  const { repo, git, output, base, run } = fixture(t);
  const verify = localVerification(t, repo, output);
  checkoutGraph(repo, base, [
    ['topic', ['base'], { readme: null, renamed: 'base\n' }],
    ['main-change', ['base'], { 'main-only': 'unselected' }],
    ['merged', ['main-change', 'topic'], { readme: null, renamed: 'base\n' }],
  ]);
  const [merge, renamed] = git('rev-parse', 'HEAD', 'HEAD:renamed').split(/\r?\n/);
  const round = run(0, '--record', '--commits', merge);
  assert.deepEqual(round.files, { readme: null, renamed });
  assert.equal((await verify(0, '--check')).verdict, 'current');
  fs.appendFileSync(path.join(repo, 'renamed'), 'changed');
  assert.deepEqual((await verify(1, '--check')).dirtyPaths, ['renamed']);
  git('commit', '-qam', 'change merged file');
  assert.deepEqual((await verify(1, '--check')).changedFiles, ['renamed']);
  const recordFile = path.join(output, 'verification.json');
  for (const scope of [{ fileScope: 'commits' }, { fileScope: undefined }, { fileScope: undefined, base }]) {
    const oldRound = { ...round, ...scope, files: {}, fileModes: {} };
    const historical = JSON.stringify({ rounds: [oldRound] });
    fs.writeFileSync(recordFile, historical);
    const checked = await verify(1, '--check');
    assert.deepEqual(checked.changedFiles, ['renamed']);
    assert.match(checked.reasons.join(' '), /未涵蓋.*readme.*renamed/);
    assert.equal(fs.readFileSync(recordFile, 'utf8'), historical);
  }
  git('switch', '--detach', merge);
  const same = await verify(1, '--check');
  assert.deepEqual(same.changedFiles, []);
  assert.match(same.reasons.join(' '), /未涵蓋/);
  fs.writeFileSync(path.join(repo, '.git', 'shallow'), merge + '\n');
  run(2, '--record', '--commits', merge);
  assert.match(run(1, '--check').reasons.join(' '), /無法重建/);
});

test('base rounds cover merge resolutions, rename endpoints and transient paths at the tested HEAD', async t => {
  const { repo, git, base, run, output } = fixture(t);
  // Keep the first record and final rerun on the CLI. Check the intermediate repository states in this process.
  const verify = localVerification(t, repo, output);
  const write = (name, value) => fs.writeFileSync(path.join(repo, name), value);
  checkoutGraph(repo, base, [
    ['side', ['base'], { 'component.js': 'component' }],
    ['service', ['base'], { 'service.js': 'service' }],
    ['integrate', ['service', 'side'], { 'component.js': 'component', readme: null, renamed: 'base\n',
      'policy.js': 'integration', temporary: 'only at first merge' }],
    ['more', ['integrate']],
    ['finish', ['integrate', 'more'], { temporary: null }],
  ]);
  const [component, merge, head, policy] = git('rev-parse', 'side', 'HEAD^1', 'HEAD', 'HEAD:policy.js').split(/\r?\n/);

  const round = run(0, '--record', '--base', base);
  assert.deepEqual(Object.keys(round.files).sort(), ['component.js', 'policy.js', 'readme', 'renamed', 'service.js', 'temporary']);
  assert.equal(round.files.readme, null);
  assert.equal(round.files.temporary, null);
  assert.equal(round.files['policy.js'], policy);
  assert.ok(!round.commits.some(c => [merge, head].includes(c.sha)));
  assert.equal((await verify(0, '--check')).verdict, 'current');
  write('policy.js', 'updated');
  assert.deepEqual((await verify(1, '--check')).dirtyPaths, ['policy.js']);
  git('commit', '-qam', 'change integration policy');
  assert.deepEqual((await verify(1, '--check')).changedFiles, ['policy.js']);
  assert.deepEqual((await verify(0, '--record', '--base', base, '--head', head)).files, round.files);

  // v3.2.0 stored only the non-merge paths and lacked provenance for omitted working-tree files.
  const old = { ...round, files: { 'component.js': round.files['component.js'], 'service.js': round.files['service.js'] } };
  delete old.fileScope;
  const recordFile = path.join(output, 'verification.json');
  const historical = JSON.stringify({ rounds: [old] });
  fs.writeFileSync(recordFile, historical);
  const checked = await verify(1, '--check');
  assert.deepEqual(checked.changedFiles, ['policy.js']);
  assert.equal(checked.verdict, 'rerun');
  assert.equal(fs.readFileSync(recordFile, 'utf8'), historical);
  git('switch', '--detach', head);
  assert.equal((await verify(1, '--check')).verdict, 'rerun');

  const selected = await verify(0, '--record', '--base', base, '--commits', component);
  assert.deepEqual(Object.keys(selected.files), ['component.js']);
  assert.equal((await verify(0, '--check')).verdict, 'current');
  delete selected.fileScope;
  fs.writeFileSync(recordFile, JSON.stringify({ rounds: [selected] }));
  assert.equal((await verify(0, '--check')).verdict, 'current');

  fs.writeFileSync(recordFile, JSON.stringify({ rounds: [{ ...old, base: 'f'.repeat(40) }] }));
  const unavailable = run(1, '--check');
  assert.match(unavailable.reasons.join(' '), /無法重建/);
});

test('criss-cross coverage uses the same common ancestor as a standalone merge-base', t => {
  const { repo, git, base } = fixture(t);
  checkoutGraph(repo, base, [
    ['left', ['base'], { 'side-only': 'left' }], ['right', ['base']],
    ['first', ['left', 'right']], ['second', ['right', 'left']],
  ]);
  const [left, right, first, second] = git('rev-parse', 'left', 'right', 'first', 'second').split(/\r?\n/);
  assert.deepEqual(new Set(git('merge-base', '--all', first, second).split(/\r?\n/)), new Set([left, right]));
  // Both merges keep their first parent's tree, so only the chosen common base can contribute paths.
  for (const [from, to] of [[first, second], [second, first]]) {
    const ancestor = git('merge-base', from, to);
    const expected = git('diff', '--name-only', ancestor, to).split(/\r?\n/).filter(Boolean);
    assert.deepEqual(testedChanges(repo, [], from, to).paths, expected);
  }
});

// Describe the actual Git trees and parents without checking out every intermediate commit.
function checkoutGraph(repo, base, commits) {
  const marks = new Map([['base', base]]);
  const commands = [];
  for (const [name, parents, files = {}, subject = name] of commits) {
    const mark = ':' + marks.size;
    commands.push('commit refs/heads/' + name, 'mark ' + mark, 'committer Fixture <fixture@example.invalid> 1700000000 +0000',
      'data ' + Buffer.byteLength(subject), subject);
    parents.forEach((parent, i) => {
      assert.ok(marks.has(parent), 'Unknown fixture parent ' + parent);
      commands.push((i === 0 ? 'from ' : 'merge ') + marks.get(parent));
    });
    for (const [file, contents] of Object.entries(files)) {
      if (contents === null) commands.push('D ' + JSON.stringify(file));
      else commands.push('M 100644 inline ' + JSON.stringify(file), 'data ' + Buffer.byteLength(contents), contents);
    }
    commands.push('');
    marks.set(name, mark);
  }
  execFileSync('git', ['fast-import', '--quiet'], { cwd: repo, input: [...commands, 'done', ''].join('\n') });
  execFileSync('git', ['switch', '--quiet', commits.at(-1)[0]], { cwd: repo });
}

test('base coverage includes a parent resolution in the net diff from the common ancestor', t => {
  const { repo, base, run } = fixture(t);
  // The integration uses the feature parent's tree, omitting the incoming policy.
  checkoutGraph(repo, base, [
    ['policy', ['base'], { 'upstream-policy': 'incoming' }],
    ['feature-tip', ['base'], { feature: 'feature' }],
    ['upstream', ['policy'], { 'unrelated-upstream': 'later' }],
    ['integrated', ['feature-tip', 'policy']],
  ]);
  const round = run(0, '--record', '--base', 'upstream');
  assert.deepEqual(Object.keys(round.files).sort(), ['feature', 'upstream-policy']);
  assert.equal(round.files['upstream-policy'], null);
  assert.equal(run(0, '--check').verdict, 'current');
});

test('two merges that adopt and restore a parent version keep the intermediate path in scope', t => {
  const { repo, git, base, run } = fixture(t);
  checkoutGraph(repo, base, [
    ['change', ['base'], { readme: 'upstream\n' }],
    ['restore', ['change'], { readme: 'base\n' }],
    ['feature', ['base']],
    ['adopt', ['feature', 'change'], { readme: 'upstream\n' }],
    ['restored', ['adopt', 'restore'], { readme: 'base\n' }],
  ]);
  const [secondUpstream, restoredBlob] = git('rev-parse', 'restore', 'restore:readme').split(/\r?\n/);
  assert.equal(git('diff', '--name-only', secondUpstream + '...HEAD'), '');
  const round = run(0, '--record', '--base', secondUpstream);
  assert.deepEqual(round.commits.map(c => c.subject), ['feature']);
  assert.deepEqual(round.files, { readme: restoredBlob });
  fs.writeFileSync(path.join(repo, 'readme'), 'changed again\n');
  git('commit', '-qam', 'change after the test');
  assert.deepEqual(run(1, '--check').changedFiles, ['readme']);
});

test('a shallow boundary inside a base range cannot stand in for complete historical coverage', async t => {
  const { repo, git, output, base, args } = fixture(t);
  const verify = localVerification(t, repo, output);
  git('commit', '--allow-empty', '-qm', 'first');
  git('commit', '--allow-empty', '-qm', 'second');
  const round = await verify(0, '--record', '--base', base);
  // Both endpoints exist locally, as after separate depth-limited fetches.
  fs.writeFileSync(path.join(repo, '.git', 'shallow'), round.head + '\n');
  assert.equal(git('rev-list', '--count', base + '..HEAD'), '1');
  const trace = path.join(output, 'shallow.ndjson');
  const truncated = spawnSync(process.execPath, args('--record', '--base', base), {
    cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_TRACE2_EVENT: trace },
  });
  assert.equal(truncated.status, 2);
  assert.match(truncated.stderr, /提交歷程不完整/);
  const starts = fs.readFileSync(trace, 'utf8').trim().split(/\r?\n/).map(JSON.parse).filter(e => e.event === 'start');
  assert.equal(starts.filter(e => e.argv.includes('--is-shallow-repository') || e.argv.includes('shallow')).length, 1);
  assert.throws(() => testedChanges(repo, [round.head], '', round.head, { subjects: new Map() }), /提交歷程不完整/);
  const legacy = { ...round };
  delete legacy.fileScope;
  fs.writeFileSync(path.join(output, 'verification.json'), JSON.stringify({ rounds: [legacy] }));
  assert.match((await verify(1, '--check')).reasons.join(' '), /無法重建/);
});
