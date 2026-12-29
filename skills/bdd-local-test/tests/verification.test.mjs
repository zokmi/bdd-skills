import { contractExample } from './contract-example.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { changedPaths, readStatus } from '../scripts/lib/git-changes.mjs';
import { declaredScenarioIds, parseFeature, readDeclaredScenarioIds } from '../scripts/lib/module-index.mjs';
import { qualityPlan } from '../scripts/lib/quality-plan.mjs';
import { commitInfo, mapCommits, probeCheckoutMetadata } from '../scripts/lib/verification-git.mjs';
import { briefCheck, readVerificationRound, verificationCommand } from '../scripts/lib/verification.mjs';
import { captureWorktreeSnapshot, previousWorktreeChanges } from '../scripts/lib/worktree-snapshot.mjs';
import { cli, fixture, localVerification } from './verification-fixture.mjs';

const runAsync = promisify(execFile);

test('verification reads just declared scenario IDs in the same source order as full review', () => {
  const lines = ['@OR-99', 'Feature: orders', '@#1 @OR-02 @API', '# comment', 'Scénario: avant',
    '@OR-01 @OR-02', '', 'Scenario:', '"""json', '@OR-12', 'Example: hidden', '"""',
    '@OR-04', 'Given a step', '@OR-03', '情境大綱：下一個', '@OR-09', 'Exemple:', '@OR-11'];
  for (const newline of ['\n', '\r', '\r\n']) {
    const bytes = Buffer.from('\uFEFF' + lines.join(newline));
    const expected = [...declaredScenarioIds(parseFeature(bytes, 'orders.feature'))];
    assert.deepEqual(expected, ['OR-02', 'OR-01', 'OR-03']);
    assert.deepEqual([...readDeclaredScenarioIds(bytes)], expected);
  }
});

test('verification-round reads the selected receipt index and projects original fields', t => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-round-'));
  t.after(() => fs.rmSync(output, { recursive: true, force: true }));
  const head = 'a'.repeat(40);
  const sha256 = 'e'.repeat(64);
  const file = path.join(output, 'verification.json');
  const round = {
    head, base: 'b'.repeat(40), baseRef: 'origin/develop', fileScope: 'base',
    worktreeSnapshot: { head, tree: 'c'.repeat(40), issue: '5410', outputDir: '.bdd/5410-orders', ref: 'refs/bdd/worktree-snapshots/test/tree' },
    recordedAt: '2026-01-02T03:04:05Z', repo: { name: 'orders', url: '' }, branch: 'main', note: 'reviewed',
    result: { passed: 0, failed: 1, blocked: 0, notRun: 0 }, revision: { head, dirtySha256: null },
    fileModes: { '舊檔名.txt': null, 'tool.sh': '100755' }, files: { '舊檔名.txt': null, 'tool.sh': head, config: head },
    dirtyPaths: ['config', '舊檔名.txt', '舊檔名.txt -> file -> moved', 'old -> tool.sh'], scenarios: [
      { path: '訂單.feature', ids: ['ORD-01'], blob: head, role: 'changed' },
      { path: 'other.feature', ids: ['OTHER-01'], role: 'regression' },
      { path: '訂單.feature', ids: ['ORD-02'], role: 'regression' },
    ],
    commits: [{ sha: head, subject: 'same', patchId: 'c'.repeat(40) }, { sha: sha256, legacy: true },
      { sha: head, subject: 'again', patchId: '' }],
    engineeringChecks: ['DB-01', 'CLI-01', 'OLD-01'],
    engineeringSources: [{ id: 'CLI-01', path: 'tool.sh' }, { id: 'DB-01', path: '舊檔名.txt' }],
  };
  const original = '\uFEFF' + JSON.stringify({ rounds: [round, { head, files: { constructor: head, ['__proto__']: null }, note: 'later' }] });
  fs.writeFileSync(file, original);
  const args = (index, head, ...extra) => ['--file', file, '--index=' + index, '--head', head, ...extra];
  const cliRead = head => spawnSync(process.execPath, [cli, 'verification-round', ...args('0', head)], { encoding: 'utf8' });
  const full = cliRead(head);
  assert.equal(full.status, 0, full.stderr);
  assert.deepEqual(JSON.parse(full.stdout), round);
  const stale = cliRead('stale');
  assert.equal(stale.status, 2);
  assert.equal(stale.stdout, '');
  assert.match(JSON.parse(stale.stderr).error, /HEAD/);

  let printed;
  t.mock.method(console, 'log', value => { printed = JSON.parse(value); });
  function expectPart(index, part, fields) {
    printed = null;
    assert.equal(readVerificationRound(args(String(index), head, '--part', part)), 0);
    assert.deepEqual(printed, { roundIndex: index, head, ...fields });
  }
  expectPart(0, 'commits', { commits: round.commits });
  expectPart(0, 'commit-subjects', { commits: [{ sha: head, subject: 'same' }, { sha: sha256 }, { sha: head, subject: 'again' }] });
  const selectedCommits = (index, part, ...shas) => readVerificationRound(args(index, head, '--part', part,
    ...shas.flatMap(sha => ['--commit', sha])));
  selectedCommits(0, 'commits', sha256, head, head);
  assert.deepEqual(printed.commits, round.commits);
  selectedCommits(0, 'commits', sha256.toUpperCase());
  assert.deepEqual(printed.commits, [{ sha: sha256, legacy: true }]);
  selectedCommits(0, 'commit-subjects', head.toUpperCase(), head);
  assert.deepEqual(printed.commits, [{ sha: head, subject: 'same' }, { sha: head, subject: 'again' }]);
  printed = null;
  assert.throws(() => selectedCommits(0, 'commits', head, 'd'.repeat(40)), /未記錄 commit/);
  assert.throws(() => selectedCommits(1, 'commits', head), /未記錄 commit/);
  assert.throws(() => selectedCommits(0, 'commits', head.slice(0, 8)), /完整 SHA/);
  assert.throws(() => selectedCommits(0, 'counts', head), /--part commits/);
  assert.equal(printed, null);
  const missingCommit = spawnSync(process.execPath, [cli, 'verification-round', ...args(0, head,
    '--part', 'commits', '--commit', 'd'.repeat(40))], { encoding: 'utf8' });
  assert.equal(missingCommit.status, 2);
  assert.equal(missingCommit.stdout, '');
  expectPart(1, 'commit-subjects', {});
  expectPart(1, 'commit-shas', {});
  expectPart(0, 'commit-shas', { commits: [head, sha256, head] });
  selectedCommits(0, 'commit-shas', sha256.toUpperCase());
  assert.deepEqual(printed.commits, [sha256]);
  for (const view of ['commits', 'commit-subjects']) {
    assert.throws(() => readVerificationRound(args('0', head, '--part', 'commit-shas', '--part', view)), /不可並用/);
  }
  fs.writeFileSync(file, JSON.stringify({ rounds: [{ head, commits: [{ sha: head }, { sha: 'short' }] }] }));
  assert.throws(() => expectPart(0, 'commit-shas', {}), /SHA 無效/);
  assert.equal(printed, null);
  fs.writeFileSync(file, original);
  expectPart(0, 'snapshot', { repo: round.repo, recordedAt: round.recordedAt, worktreeSnapshot: round.worktreeSnapshot });
  expectPart(1, 'snapshot', {});
  expectPart(0, 'result', {
    recordedAt: round.recordedAt, repo: round.repo, branch: round.branch, base: round.base, baseRef: round.baseRef,
    result: round.result, dirtyPaths: round.dirtyPaths, revision: round.revision, note: round.note,
  });
  expectPart(1, 'result', { note: 'later' });
  expectPart(0, 'counts', { result: round.result });
  expectPart(0, 'inventory', { inventory: { commits:3, engineeringChecks:3, engineeringSources:2,
    dirtyPaths:4, files:3, features:2, scenarioRows:3, scenarioIdEntries:3 } });
  expectPart(1, 'inventory', { inventory: { files:2 } });
  readVerificationRound(args(0,head,'--part','inventory','--part','scenarios','--path','other.feature'));
  assert.equal(printed.inventory.features,2);
  assert.equal(printed.scenarios.length,1);
  assert.equal(readVerificationRound(args('0', head.toUpperCase(), '--part', 'counts')), 0);
  assert.deepEqual(printed, { roundIndex: 0, head, result: round.result });
  expectPart(1, 'counts', {});
  expectPart(0, 'scenarios', { scenarios: round.scenarios });
  const byRole = (...flags) => readVerificationRound(args('0', head, '--part', 'scenarios', '--role', ...flags));
  byRole('regression');
  assert.deepEqual(printed.scenarios, round.scenarios.slice(1));
  byRole('changed', '--feature-path', '訂單.feature', '--scenario', 'ORD-01');
  assert.deepEqual(printed.scenarios, round.scenarios.slice(0, 1));
  printed = null;
  assert.throws(() => byRole('changed', '--path', '訂單.feature', '--scenario', 'ORD-02'), /ORD-02/);
  assert.throws(() => byRole('changed', '--path', 'other.feature'), /未記錄/);
  assert.throws(() => byRole('all'), /role/);
  assert.throws(() => byRole('changed', '--role', 'regression'), /role/);
  assert.throws(() => readVerificationRound(args('0', head, '--role', 'changed')), /role/);
  assert.equal(printed, null);
  const scenarios = (...names) => readVerificationRound(args('0', head, '--part', 'scenarios', ...names.flatMap(name => ['--path', name])));
  scenarios('訂單.feature', '訂單.feature');
  assert.deepEqual(printed, { roundIndex: 0, head, scenarios: [round.scenarios[0], round.scenarios[2]] });
  scenarios('other.feature', '訂單.feature');
  assert.deepEqual(printed.scenarios, round.scenarios);
  const byId = (...opts) => readVerificationRound(args('0', head, '--part', 'scenarios', '--path', '訂單.feature', ...opts));
  byId('--scenario', 'ORD-02', '--scenario', 'ORD-02');
  assert.deepEqual(printed.scenarios, [round.scenarios[2]]);
  byId('--scenario', 'ORD-02', '--scenario', 'ORD-01');
  assert.deepEqual(printed.scenarios, [round.scenarios[0], round.scenarios[2]]);
  printed = null;
  assert.throws(() => byId('--scenario', 'ORD-01', '--scenario', 'OTHER-01'), /0 .*訂單.feature OTHER-01/);
  assert.throws(() => byId('--scenario', ' '), /--scenario/);
  assert.throws(() => byId('--scenario', 'ORD-01', '--path', 'other.feature'), /單一/);
  assert.throws(() => readVerificationRound(['--scenario', 'ORD-01']), /--scenario/);
  assert.equal(printed, null);
  printed = null;
  assert.throws(() => scenarios('訂單.feature', 'missing.feature'), /missing.feature/);
  assert.equal(printed, null);
  expectPart(0, 'engineering', { engineeringChecks: round.engineeringChecks, engineeringSources: round.engineeringSources });
  const checks = (...ids) => readVerificationRound(args('0', head, '--part', 'engineering', ...ids.flatMap(id => ['--check', id])));
  checks('OLD-01', 'DB-01', 'DB-01');
  assert.deepEqual(printed, { roundIndex: 0, head, engineeringChecks: ['DB-01', 'OLD-01'],
    engineeringSources: [round.engineeringSources[1]] });
  printed = null;
  assert.throws(() => checks('DB-01', 'missing'), /missing/);
  assert.equal(printed, null);
  assert.throws(() => readVerificationRound(args('0', head, '--part', 'counts', '--check', 'DB-01')), /--part engineering/);
  expectPart(0, 'files', {
    files: round.files, fileModes: round.fileModes, fileScope: 'base', base: round.base, baseRef: 'origin/develop', dirtyPaths: round.dirtyPaths,
  });
  const sources = (...opts) => readVerificationRound(args(0,head,'--part','engineering','--part','files','--source-files',...opts));
  sources('--check','DB-01','--check','CLI-01','--check','DB-01');
  assert.deepEqual(printed.files,{'舊檔名.txt':null,'tool.sh':head});
  assert.deepEqual(printed.fileModes,round.fileModes);
  assert.ok(!printed.dirtyPaths.includes('config'));
  assert.ok(printed.dirtyPaths.includes('old -> tool.sh'));
  printed = null;
  assert.throws(()=>sources('--check','DB-01','--check','OLD-01'),/缺少工程來源.*OLD-01/);
  assert.throws(()=>sources('--check','CLI-01','--file-path','config'),/source-files/);
  assert.throws(()=>sources(),/source-files/);
  assert.equal(printed,null);
  expectPart(1, 'files', { files: { constructor: head, ['__proto__']: null } });
  const bothPaths = (...opts) => readVerificationRound(args('0', head, '--part', 'files', '--part', 'scenarios',
    '--feature-path', '訂單.feature', '--scenario', 'ORD-02', ...opts));
  bothPaths('--file-path', 'tool.sh', '--file-path', 'tool.sh');
  assert.deepEqual(printed.scenarios, [round.scenarios[2]]);
  assert.deepEqual(printed.files, { 'tool.sh': head });
  assert.deepEqual(printed.dirtyPaths, ['old -> tool.sh']);
  assert.deepEqual(printed.fileModes, { 'tool.sh': round.fileModes['tool.sh'] });
  printed = null;
  assert.throws(() => bothPaths('--file-path', 'missing.txt'), /missing.txt/);
  assert.throws(() => bothPaths('--file-path', ''), /非空/);
  assert.throws(() => readVerificationRound(['--part', 'files', '--feature-path', 'a']), /--part scenarios/);
  assert.throws(() => readVerificationRound(['--part', 'files', '--path', 'a', '--file-path', 'b']), /混用/);
  assert.equal(printed, null);
  const selected = (...opts) => readVerificationRound(args('0', head, '--part', 'files', ...opts));
  selected('--path', '舊檔名.txt', '--path', 'tool.sh', '--path', 'tool.sh');
  assert.deepEqual(printed, { roundIndex: 0, head, files: { '舊檔名.txt': null, 'tool.sh': head },
    fileModes: round.fileModes, dirtyPaths: ['舊檔名.txt', '舊檔名.txt -> file -> moved', 'old -> tool.sh'],
    base: round.base, baseRef: round.baseRef, fileScope: 'base' });
  readVerificationRound(args('1', head, '--part', 'files', '--path', 'constructor', '--path', '__proto__'));
  assert.deepEqual(printed, { roundIndex: 1, head, files: { constructor: head, ['__proto__']: null } });
  assert.throws(() => selected('--path', 'tool.sh', '--path', 'constructor'), /未記錄/);
  assert.throws(() => readVerificationRound(args('0', head, '--path', 'tool.sh')), /--part files/);
  expectPart(1, 'engineering', {});
  for (const index of ['2', '0.0', '-1']) {
    assert.throws(() => readVerificationRound(args(index, head)), /roundIndex/);
  }
  const reads = t.mock.method(fs, 'readFileSync');
  assert.throws(() => readVerificationRound(args('0', head, '--part', 'constructor')), /--part/);
  assert.throws(() => readVerificationRound(args('0', 'short', '--part', 'counts')), /HEAD/);
  const project = (...opts) => readVerificationRound(args('0', head, '--part', 'counts', ...opts));
  assert.throws(() => project('--part', 'round'), /round/);
  assert.throws(() => project('--part', 'commits', '--part', 'commit-subjects'), /commit-subjects/);
  assert.throws(() => project('--part', 'files', '--part', 'scenarios', '--path', 'tool.sh'), /擇一/);
  assert.throws(() => project('--part', 'constructor', '--part', 'files'), /--part/);
  assert.equal(reads.mock.callCount(), 0);
  const batch = ['--part', 'engineering', '--check', 'DB-01', '--part', 'counts',
    '--part', 'scenarios', '--path', 'other.feature', '--part', 'commit-subjects', '--commit', sha256];
  assert.equal(project(...batch), 0);
  assert.equal(reads.mock.callCount(), 1);
  assert.deepEqual(printed, { roundIndex: 0, head, result: round.result, engineeringChecks: ['DB-01'],
    engineeringSources: [round.engineeringSources[1]], scenarios: [round.scenarios[1]], commits: [{ sha: sha256 }] });
  printed = null;
  assert.throws(() => project(...batch, '--path', 'unknown.feature'), /unknown.feature/);
  assert.equal(printed, null);
  selected('--part', 'result', '--path', 'tool.sh');
  assert.deepEqual(printed.dirtyPaths, ['old -> tool.sh']);
  assert.deepEqual(printed.result, round.result);
  reads.mock.restore();
  assert.equal(fs.readFileSync(file, 'utf8'), original);
});

test('cross-branch checks stop after recent patch matches and search the rest before using a subject', async t => {
  const { repo, output, git, base } = fixture(t);
  // Both ends contain the same A -> B patch, and every candidate has the same subject.
  const values = ['old only', 'A', 'B', ...Array.from({ length: 16 }, (_, i) => 'filler ' + i), 'A', 'B'];
  const commits = values.map((value, i) => ['commit refs/heads/rewritten', 'mark :' + (i + 1),
    'committer Fixture <fixture@example.invalid> 1700000000 +0000', 'data <<END', 'shared subject', 'END',
    'from ' + (i ? ':' + i : base), 'M 100644 inline readme', 'data <<END', value, 'END', '', ''].join('\n'));
  execFileSync('git', ['fast-import', '--quiet'], { cwd: repo, input: commits.join('') + 'done\n' });
  const history = git('rev-list', '--reverse', base + '..rewritten').split(/\r?\n/);
  const recent = history.at(-1), sixteenth = history.at(-16), seventeenth = history.at(-17);
  const entries = await commitInfo(repo, [recent, sixteenth, seventeenth]);
  const [early, boundary, late] = entries.map((entry, i) => ({ ...entry, sha: String(i + 1).repeat(base.length) }));
  const absent = { ...late, sha: '4'.repeat(base.length), patchId: 'f'.repeat(base.length) };
  const subjectOnly = { ...absent, patchId: '' };
  const launches = t.mock.method(childProcess, 'spawn');
  syncBuiltinESMExports();
  t.after(() => { launches.mock.restore(); syncBuiltinESMExports(); });
  async function check(commits, pipelines, depth = history.length) {
    launches.mock.resetCalls();
    try {
      const mapped = await mapCommits(repo, recent, { commits, files: { readme: null } }, depth);
      assert.deepEqual(mapped.map(c => c.source), commits.map(c => c.sha));
      return mapped.map(c => [c.status, c.target]);
    } finally {
      const starts = launches.mock.calls.map(call => call.arguments[1]);
      assert.equal(starts.filter(argv => argv.includes('show') && argv.includes('--patch')).length, pipelines);
      assert.equal(starts.filter(argv => argv.includes('patch-id')).length, pipelines);
    }
  }
  assert.deepEqual(await check([early, late, early, absent], 2), [
    ['patch', recent], ['patch', seventeenth], ['patch', recent], ['subject', recent],
  ]);
  assert.deepEqual(await check([absent], 1, 16), [['subject', recent]]);
  assert.deepEqual(await check([subjectOnly], 0), [['subject', recent]]);

  // The missing blob is needed only for older diffs. Reading those before stopping would fail.
  const blob = git('rev-parse', base + ':readme');
  fs.renameSync(path.join(repo, '.git', 'objects', blob.slice(0, 2), blob.slice(2)), path.join(output, 'old-blob'));
  assert.deepEqual(await check([early, boundary, early, subjectOnly], 1), [
    ['patch', recent], ['patch', sixteenth], ['patch', recent], ['subject', recent],
  ]);
  await assert.rejects(check([late], 2), /git patch-id pipeline failed/);
});

test('verification reads checkout metadata once per command and preserves detached and ambiguous HEADs', async t => {
  const { repo, output, git, base, args } = fixture(t);
  const verify = localVerification(t, repo, output);
  const nested = path.join(repo, 'child');
  fs.mkdirSync(nested);
  fs.writeFileSync(path.join(nested, 'HEAD'), 'file with the same name as the revision');
  fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '\n/child/HEAD\n');
  fs.mkdirSync(path.join(repo, '.bdd', 'run'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.bdd', 'run', 'REPORT.md'), 'untracked evidence');
  git('switch', '-qc', 'topic/metadata');
  const trace = path.join(output, 'checkout.jsonl');
  const fromChild = (...options) => JSON.parse(execFileSync(process.execPath, args(...options), {
    cwd: nested, encoding: 'utf8', env: { ...process.env, GIT_TRACE2_EVENT: trace },
  }));
  const round = fromChild('--record', '--base', 'HEAD');
  assert.equal(round.branch, 'topic/metadata');
  assert.equal(round.head, base);
  assert.equal(round.worktreeSnapshot.tree, git('rev-parse', base + '^{tree}'));
  const { current } = fromChild('--check', '--brief');
  assert.deepEqual(current, { repo: round.repo, branch: round.branch, head: base });
  const commands = fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(event => event.event === 'start').map(event => event.argv);
  const metadata = commands.filter(argv => argv.includes('--show-toplevel') || argv.includes('HEAD^{commit}') || argv.includes('--show-current'));
  assert.equal(metadata.length, 2, JSON.stringify(metadata));
  assert.ok(metadata[0].includes(base + '^{tree}'));
  assert.equal(commands.filter(argv => argv.includes(base + '^{tree}')).length, 1, 'read the pinned tree with the checkout metadata');
  assert.ok(!commands.some(argv => argv.includes('HEAD^{tree}')));
  assert.equal(commands.filter(argv => argv.includes('--porcelain=v2')).length, 2, 'check worktree status before and after');

  fs.writeFileSync(path.join(repo, 'readme'), 'different tree\n');
  git('commit', '-qam', 'later');
  const [later, laterTree] = git('rev-parse', 'HEAD', 'HEAD^{tree}').split(/\r?\n/);
  fs.writeFileSync(trace, '');
  const ordinary = fromChild('--record', '--head', 'HEAD^', '--base', 'HEAD^');
  assert.deepEqual([ordinary.head, ordinary.base], [base, base]);
  const revisionCalls = fs.readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse)
    .filter(e => e.event === 'start' && e.argv.includes('rev-parse'));
  assert.equal(revisionCalls.length, 1);
  assert.ok(revisionCalls[0].argv.includes('HEAD^^{commit}'));
  git('update-ref', 'refs/tags/HEAD', base);
  git('config', 'core.warnAmbiguousRefs', 'true');
  assert.deepEqual((await verify(0, '--check')).current, { ...current, head: later });
  assert.equal((await verify(0, '--record', '--base', 'HEAD')).worktreeSnapshot.tree, laterTree);
  const historical = await verify(0, '--record', '--head', base, '--base', 'HEAD');
  assert.equal(historical.head, base);
  assert.equal(historical.base, later);
  assert.equal(historical.branch, round.branch);
  git('update-ref', '-d', 'refs/tags/HEAD');
  git('switch', '--detach', '-q', base);
  assert.deepEqual((await verify(0, '--check')).current, { ...current, branch: '' });
  git('update-ref', 'refs/tags/nonbranch', base);
  git('symbolic-ref', 'HEAD', 'refs/tags/nonbranch');
  const invalid = spawnSync(process.execPath, args('--check'), { cwd: nested, encoding: 'utf8' });
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /refs\/heads/);
});

test('a checkout change between the first status and metadata cannot pair the new HEAD with the old tree', async t => {
  const { repo, output, git, base } = fixture(t);
  git('switch', '-qc', 'next');
  fs.writeFileSync(path.join(repo, 'readme'), 'new checkout\n');
  git('commit', '-qam', 'next tree');
  const [next, tree, previousTree] = git('rev-parse', 'HEAD', 'HEAD^{tree}', base + '^{tree}').split(/\r?\n/);
  assert.notEqual(tree, previousTree);
  git('switch', '-q', 'main');

  const originalSpawn = childProcess.spawnSync;
  let switched = false;
  const hook = t.mock.method(childProcess, 'spawnSync', (program, args, options) => {
    if (!switched && program === 'git' && args.includes('--show-toplevel') && args.includes(base + '^{tree}')) {
      git('switch', '-q', 'next');
      switched = true;
    }
    return originalSpawn(program, args, options);
  });
  t.mock.method(console, 'log', () => {});
  const cwd = process.cwd();
  syncBuiltinESMExports();
  try {
    process.chdir(repo);
    assert.equal(await verificationCommand(['--record', '--capture-revision', '--base', 'HEAD', '--dir', output]), 0);
  } finally {
    process.chdir(cwd);
    hook.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(switched, true);
  const [round] = JSON.parse(fs.readFileSync(path.join(output, 'verification.json'))).rounds;
  assert.equal(round.head, next);
  assert.deepEqual(round.revision, { head: next, dirtySha256: null });
  assert.equal(round.worktreeSnapshot.head, next);
  assert.equal(round.worktreeSnapshot.tree, tree);
  assert.equal(git('rev-parse', round.worktreeSnapshot.ref), tree);
});

test('clean revision capture reuses the pinned status and independently checks for edits after the snapshot', async t => {
  const { repo, output } = fixture(t);
  const originalSpawn = childProcess.spawnSync;
  const captures = [];
  let snapshotStarted = false;
  const hook = t.mock.method(childProcess, 'spawnSync', (program, args, options) => {
    if (program === 'git' && args.includes('ls-files') && args.includes('-v')) snapshotStarted = true;
    if (program === 'git' && args.includes('--show-prefix')) {
      captures.push(snapshotStarted);
      if (snapshotStarted) fs.appendFileSync(path.join(repo, 'readme'), 'late edit\n');
    }
    return originalSpawn(program, args, options);
  });
  const cwd = process.cwd();
  syncBuiltinESMExports();
  try {
    process.chdir(repo);
    await assert.rejects(verificationCommand(['--record', '--capture-revision', '--base', 'HEAD', '--dir', output]),
      /受測版本在工作樹快照擷取期間變更/);
  } finally {
    process.chdir(cwd);
    hook.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(captures, [true], 'only the final capture should need its own checkout lookup');
  assert.equal(fs.existsSync(path.join(output, 'verification.json')), false);
});

test('a tracked report removed from the index after the first status cannot enter a clean snapshot', t => {
  const { repo, output, git } = fixture(t);
  const report = '.bdd/run/REPORT.md';
  fs.mkdirSync(path.join(repo, '.bdd', 'run'), { recursive: true });
  fs.writeFileSync(path.join(repo, report), 'generated output\n');
  git('add', '-f', '--', report);
  git('commit', '-qm', 'tracked report');
  const status = readStatus(repo);
  assert.deepEqual(status.entries, []);
  const tree = git('rev-parse', status.head + '^{tree}');
  git('rm', '--cached', '--', report);
  const file = path.join(output, 'verification.json');
  assert.throws(() => captureWorktreeSnapshot(repo, status.head, file, undefined, { status, tree }), /工作樹在快照擷取期間變更/);
  const resolved = t.mock.method(fs.realpathSync, 'native');
  const retry = captureWorktreeSnapshot(repo, status.head, file);
  assert.equal(resolved.mock.calls.filter(({ arguments: [name] }) => name === repo).length, 1);
  assert.equal(git('ls-tree', '-r', '--name-only', retry.tree, '--', report), '');
});

test('snapshot checks a sequence of sibling file parents once per independent status sample', t => {
  const { repo, output, git, base } = fixture(t);
  const dir = path.join(repo, 'edits');
  fs.mkdirSync(dir);
  for (let i = 0; i < 12; i++) fs.writeFileSync(path.join(dir, String(i)), String(i));
  const expectedParent = fs.realpathSync.native(dir);
  const canonical = t.mock.method(fs.realpathSync, 'native');
  const snapshot = captureWorktreeSnapshot(repo, base, path.join(output, 'verification.json'));
  assert.equal(canonical.mock.calls.filter(({ arguments: [file] }) => file === expectedParent).length, 2);
  assert.equal(git('ls-tree', '-r', '--name-only', snapshot.tree, '--', 'edits').split('\n').length, 12);
});

test('historical path discovery rejects invalid UTF-8 without losing a valid leading BOM in a name', t => {
  const { repo, git, base } = fixture(t);
  const blob = git('rev-parse', 'HEAD:readme');
  function revision(name) {
    const tree = execFileSync('git', ['-C', repo, 'mktree', '-z'], { encoding: 'utf8',
      input: Buffer.concat([Buffer.from('100644 blob ' + blob + '\t'), name, Buffer.from('\0')]) }).trim();
    return git('commit-tree', tree, '-p', base, '-m', 'fixture tree');
  }
  assert.throws(() => changedPaths(repo, base, revision(Buffer.from([0xff, 0x61]))), /encoding|UTF-8/i);
  assert.ok(changedPaths(repo, base, revision(Buffer.from('\ufeffcase'))).includes('\ufeffcase'));
});

test('approved clean previous snapshots sample status once and still reject a stale approval', t => {
  const { repo, base, output, run } = fixture(t);
  const round = run(0, '--record', '--base', base, '--issue', '42');
  const record = path.join(output, 'verification.json');
  const revision = { head: round.head, dirtySha256: null };
  const calls = t.mock.method(childProcess, 'execFileSync');
  syncBuiltinESMExports();
  try {
    const changes = () => previousWorktreeChanges(repo, round.head, record, '42', revision);
    assert.deepEqual(changes().paths, []);
    assert.equal(calls.mock.calls.filter(c => c.arguments[1].includes('status')).length, 1);
    fs.appendFileSync(path.join(repo, 'readme'), 'changed after approval\n');
    assert.throws(changes, /工作樹在快照擷取期間變更/);
  } finally {
    calls.mock.restore();
    syncBuiltinESMExports();
  }
});

test('SHA-256 worktree snapshots remove and add entries without changing the real index', t => {
  const repo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-sha256-index-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const init = spawnSync('git', ['init', '-q', '--template=', '--object-format=sha256', repo], { encoding: 'utf8' });
  if (init.status !== 0 && /unknown (?:option|hash algorithm)|unsupported.*sha256/i.test(init.stderr)) {
    return t.skip('Git does not support SHA-256 repositories');
  }
  assert.equal(init.status, 0, init.stderr);
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=fixture',
    '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(repo, 'removed'), 'old');
  git('add', 'removed');
  git('commit', '-qm', 'base');
  fs.unlinkSync(path.join(repo, 'removed'));
  fs.writeFileSync(path.join(repo, 'added'), 'staged');
  git('add', 'added');
  fs.writeFileSync(path.join(repo, 'added'), 'working');
  const head = git('rev-parse', 'HEAD');
  assert.equal(head.length, 64);
  const { tree } = captureWorktreeSnapshot(repo, head, path.join(repo, 'verification.json'));
  assert.equal(git('ls-tree', '--name-only', tree), 'added');
  assert.equal(git('show', tree + ':added'), 'working');
  assert.equal(git('show', ':added'), 'staged');
  assert.equal(git('show', ':removed'), 'old');
});

test('recorded worktrees retain rollback, untracked and scenario deltas across same-HEAD feedback', t => {
  const { repo, output, git, base } = fixture(t);
  git('config', 'core.autocrlf', 'false');
  const write = (file, value) => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), value);
  };
  const feature = '.bdd/modules/shop/price.FEATURE';
  const original = 'Feature: Shop\n@OR-01 @#42 @API\nScenario: Refund\nThen refund is pending\n' +
    '@OR-02 @#42 @API\nScenario: Invoice\nThen invoice is open\n';
  write(feature, original);
  write('.bdd/modules/shop/MODULE.md', '---\nprefix: OR\npaths:\n  - src/**\n---\n');
  write('src/prior.js', 'at HEAD\n');
  write('src/current.js', 'at HEAD\n');
  write('src/obsolete.js', 'removed before testing\n');
  write('.bdd/old-result/REPORT.md', 'old output accidentally tracked\n');
  write('.bdd/old-result/notes.txt', 'staged deletion of old output\n');
  write('.gitignore', 'private.env\ntracked-fixture.tmp\n');
  git('add', '.');
  git('commit', '-qm', 'issue baseline');
  git('switch', '--detach', '-q', 'HEAD');
  git('commit', '--allow-empty', '-qm', 'tested detached checkout');
  const [head, branchHead] = git('rev-parse', 'HEAD', 'main').split(/\r?\n/);

  write('src/prior.js', 'staged only\n');
  git('add', 'src/prior.js');
  write('src/prior.js', 'actually tested\n');
  write('src/retained.bin', Buffer.from([0, 1, 9, 255]));
  write('src/removed.js', 'exists only in first feedback\n');
  git('rm', '-q', '.bdd/old-result/notes.txt');
  fs.unlinkSync(path.join(repo, 'src/obsolete.js'));
  write('tracked-fixture.tmp', 'staged fixture\n');
  git('add', '-f', 'tracked-fixture.tmp');
  write('tracked-fixture.tmp', 'working fixture\n');
  write('private.env', 'ignored fixture\n');
  write('.bdd/42-topic/evidence/private.txt', 'test evidence\n');
  write(feature, original.replace('pending', 'sent'));
  const command = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: repo, encoding: 'utf8' });
  const ok = (...args) => {
    const result = command(...args);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return JSON.parse(result.stdout);
  };
  const record = 'src/verification.json'; // Output may share a directory with application files.
  const stat = () => git('rev-parse', ':src/prior.js');
  const staged = stat();
  const round = ok('verification', '--record', '--dir', 'src', '--issue', '42', '--base', base);
  const snapshot = round.worktreeSnapshot;
  assert.equal(snapshot.head, head);
  assert.equal(git('rev-parse', snapshot.ref), snapshot.tree);
  assert.equal(git('show', snapshot.tree + ':src/prior.js'), 'actually tested');
  assert.equal(git('show', snapshot.tree + ':tracked-fixture.tmp'), 'working fixture');
  assert.deepEqual(execFileSync('git', ['cat-file', 'blob', snapshot.tree + ':src/retained.bin'], { cwd: repo }),
    Buffer.from([0, 1, 9, 255]));
  const excluded = ['private.env', '.bdd/42-topic/evidence/private.txt', '.bdd/old-result', record, 'src/obsolete.js'];
  assert.equal(git('ls-tree', '-r', '--name-only', snapshot.tree, '--', ...excluded), '');
  assert.deepEqual(git('rev-parse', 'HEAD', ':src/prior.js').split(/\r?\n/), [head, staged]);
  git('update-index', '--assume-unchanged', 'src/current.js');
  assert.match(command('verification', '--record', '--dir', 'src', '--base', head).stderr, /assume-unchanged/);
  git('update-index', '--no-assume-unchanged', 'src/current.js');
  const review = ['--review-reason', 'batch change', '--impact-complete', '--static-passed'];
  const args = ['quality-plan', '--issue', '42', '--previous-verification', record, ...review];
  const printed = [];
  t.mock.method(console, 'log', value => printed.push(value));
  function previousPlan(planRepo = repo, issue = '42', ...flags) {
    assert.equal(qualityPlan(['--repo', planRepo, '--issue', issue,
      '--previous-verification', path.join(repo, record), ...review, ...flags]), 0);
    assert.equal(printed.length, 1);
    return JSON.parse(printed.pop());
  }
  const headRef = snapshot.ref.replace(/\/tree$/, '/head');
  const trace = path.join(output, 'snapshot-refs.ndjson');
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_TRACE2_EVENT: trace },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).paths, []); // Unchanged untracked and staged-only versions are excluded.
  const queries = fs.readFileSync(trace, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line))
    .filter(event => event.event === 'start').map(event => event.argv);
  const refQueries = queries.filter(argv => argv.includes(snapshot.ref) || argv.includes(headRef));
  assert.equal(refQueries.length, 1);
  assert.ok(refQueries[0].includes(snapshot.ref) && refQueries[0].includes(headRef));
  assert.ok(!queries.some(argv => argv.includes('diff') && argv.includes(snapshot.tree)), 'identical snapshots need no Git diff');

  write('src/prior.js', 'at HEAD\n');
  write('src/current.js', 'second batch\n');
  fs.unlinkSync(path.join(repo, 'src/removed.js'));
  write(feature, original.replace('open', 'paid')); // restore OR-01, update OR-02
  const noMappings = previousPlan();
  assert.deepEqual(noMappings.paths, [feature, 'src/current.js', 'src/prior.js', 'src/removed.js']);
  assert.deepEqual([noMappings.base, noMappings.baseHead, noMappings.head], [snapshot.tree, head, head]);
  assert.equal(noMappings.bddStatus, 'BLOCKED');
  assert.deepEqual(noMappings.selected.flatMap(f => f.scenarios.flatMap(s => s.ids)).sort(), ['OR-01', 'OR-02']);
  const selected = previousPlan(repo, '42', '--impact-scenario', 'src/prior.js=OR-01',
    '--impact-scenario', 'src/removed.js=OR-01', '--impact-scenario', 'src/current.js=OR-02');
  assert.equal(selected.bddStatus, 'PENDING');
  assert.deepEqual(git('rev-parse', 'HEAD', ':src/prior.js').split(/\r?\n/), [head, staged]);

  assert.throws(() => previousPlan(repo, '42', '--base', head), /--base/);
  assert.throws(() => previousPlan(repo, '41'), /單號/);
  const other = path.join(path.dirname(repo), 'other');
  git('clone', '-q', repo, other);
  assert.throws(() => previousPlan(other), /所在 Git 儲存庫找不到上一輪登記的工作樹快照/);
  const rounds = fs.readFileSync(path.join(repo, record), 'utf8');
  fs.writeFileSync(path.join(repo, record), JSON.stringify({ rounds: [round, { head }] }));
  assert.throws(() => previousPlan(), /快照/);
  fs.writeFileSync(path.join(repo, record), rounds);
  git('switch', '--detach', '-q', branchHead);
  git('reflog', 'expire', '--expire=now', '--all');
  git('gc', '--prune=now', '--quiet');
  const next = previousPlan();
  // Both detached commits share a tree. After Git GC the saved snapshot must still yield the same deltas.
  assert.deepEqual(next.paths, noMappings.paths);
  assert.equal(next.baseHead, head);
  assert.equal(next.head, branchHead);
  assert.equal(ok('verification', '--record', '--dir', 'src', '--base', next.baseHead).base, head);
  fs.writeFileSync(path.join(repo, record), rounds);
  function assertInvalidRefs() {
    assert.throws(() => previousPlan(), /所在 Git 儲存庫找不到上一輪登記的工作樹快照/);
  }
  git('update-ref', headRef, branchHead);
  assertInvalidRefs();
  git('update-ref', '-d', headRef);
  assertInvalidRefs();
  git('update-ref', headRef, head);
  git('update-ref', snapshot.ref, git('rev-parse', branchHead + '^{tree}'));
  assertInvalidRefs();
  git('update-ref', '-d', snapshot.ref);
  assertInvalidRefs();
});

test('records concurrent rounds without losing BOM-prefixed legacy data or top-level fields', async t => {
  const { repo, output, run, base, args, git } = fixture(t);
  const file = path.join(output, 'verification.json');
  const verify = localVerification(t, repo, output);
  assert.equal((await verify(2, '--check')).verdict, 'no-record');
  fs.writeFileSync(file, '\uFEFF' + JSON.stringify({ source: 'legacy', rounds: [{ note: 'preserve' }] }));
  const notes = ['one', 'two', 'three'];
  const outputs = await Promise.all(notes.map((note, i) => runAsync(process.execPath,
    [cli, 'verification', '--dir', path.relative(repo, output), '--record', '--base', base, '--note', note,
      '--passed', String(i), '--failed', '1', ...(i < 2 ? ['--brief'] : []), ...(i === 0 ? ['--capture-revision'] : [])],
    { cwd: repo }).then(command => JSON.parse(command.stdout))));
  const doc = JSON.parse(fs.readFileSync(file));
  assert.equal(doc.source, 'legacy');
  assert.equal(doc.rounds[0].note, 'preserve');
  assert.deepEqual(doc.rounds.slice(1).map(r => r.note).sort(), ['one', 'three', 'two']);
  for (const [i, note] of notes.entries()) {
    const roundIndex = doc.rounds.findIndex(r => r.note === note);
    const round = doc.rounds[roundIndex];
    if (i === 2) assert.deepEqual(outputs[i], round);
    else {
      const { verificationPath, ...receipt } = outputs[i];
      assert.ok(path.isAbsolute(verificationPath));
      assert.equal(fs.realpathSync(verificationPath), fs.realpathSync(file));
      assert.deepEqual(receipt, { roundIndex, head: base, result: round.result, dirtyPathCount: 0,
        ...(i === 0 ? { dirtySha256: null } : {}) });
    }
    assert.equal(round.result.failed, 1);
    assert.ok(round.worktreeSnapshot);
  }
  delete doc.rounds.at(-1).scenarios;
  fs.writeFileSync(file, JSON.stringify(doc));
  assert.equal((await verify(0, '--check')).verdict, 'current');
  const malformed = '{"rounds":{}}';
  fs.writeFileSync(file, malformed);
  fs.writeFileSync(path.join(repo, 'new.js'), 'a different candidate');
  const snapshotRefs = () => git('for-each-ref', '--format=%(refname)', 'refs/bdd/worktree-snapshots');
  const refsBefore = snapshotRefs();
  assert.equal(run(2, '--record', '--brief', '--base', base), '');
  assert.equal(snapshotRefs(), refsBefore);
  assert.equal(fs.readFileSync(file, 'utf8'), malformed);
  assert.deepEqual(fs.readdirSync(output), ['verification.json']);
  const invalidUtf8 = Buffer.concat([Buffer.from('{"source":"'), Buffer.from([0xff]), Buffer.from('","rounds":[]}')]);
  fs.writeFileSync(file, invalidUtf8);
  run(2, '--record', '--brief', '--base', base);
  assert.deepEqual(fs.readFileSync(file), invalidUtf8);
  assert.deepEqual(fs.readdirSync(output), ['verification.json']);
});

test('brief checks retain the recorded outcome and return full diagnostics when verification must rerun', async t => {
  const { repo, git, base, output, run } = fixture(t);
  const verificationPath = path.join(output, 'verification.json');
  const verify = localVerification(t, repo, output);
  const check = (code, ...flags) => verify(code, '--check', ...flags);
  const absent = await check(2, '--brief');
  assert.equal(absent.verdict, 'no-record');
  assert.ok(absent.reasons[0].includes(verificationPath));
  const logged = t.mock.method(console, 'log', () => {});
  try {
    for (const flag of ['--brief-rerun', '--compact-rerun']) {
      logged.mock.resetCalls();
      assert.equal(await verificationCommand(['--dir', output, '--check', flag]), 2);
      assert.deepEqual(logged.mock.calls.map(call => JSON.parse(call.arguments[0])), [absent]);
    }
  } finally { logged.mock.restore(); }
  await assert.rejects(verificationCommand(['--dir', output, '--record', '--compact-rerun']), /--compact-rerun.*--check/);
  await assert.rejects(verificationCommand(['--dir', output, '--record', '--brief-rerun']), /--brief-rerun.*--check/);
  const source = path.join(repo, 'amount');
  fs.writeFileSync(source, 'first');
  git('add', 'amount');
  git('commit', '-qm', 'first change');
  fs.writeFileSync(source, 'second');
  git('commit', '-qam', 'second change');
  const round = await verify(0, '--record', '--base', base, '--passed', '2', '--failed', '1');
  const selected = ['--index', '0', '--head', round.head.toUpperCase()];
  for (const args of [['--record', ...selected], ['--check', '--index', '0'], ['--check', '--index', '01', '--head', round.head],
    ['--check', '--index', '1', '--head', round.head], ['--check', '--index', '0', '--head', base]]) {
    await assert.rejects(verificationCommand(['--dir', output, ...args]), /index|HEAD/i);
  }
  const original = fs.readFileSync(verificationPath);
  const corrected = { ...round, result: { ...round.result, passed: 3, failed: 0 } };
  const history = JSON.stringify({ rounds: [round, corrected] });
  fs.writeFileSync(verificationPath, history);
  const first = await check(0, '--brief', ...selected);
  assert.equal(first.roundIndex, 0);
  assert.equal(first.verificationPath, verificationPath);
  assert.equal(first.recorded.result.failed, 1);
  assert.equal((await check(0, '--brief')).recorded.result.failed, 0);
  fs.appendFileSync(source, 'temp');
  const prior = await check(1, '--compact-rerun', ...selected);
  assert.equal(prior.roundIndex, 0);
  assert.deepEqual(prior.commitMatches, { missing: [], patch: [], subject: [] });
  assert.ok(!('sameCommitCount' in prior) && !('commits' in prior));
  const noRows = { verdict: 'rerun', recorded: { head: round.head }, sameCommitCount: 100000 };
  assert.deepEqual(briefCheck(noRows, true, verificationPath, 0), {
    ...noRows, verificationPath, roundIndex: 0, commitExceptions: [],
  });
  assert.deepEqual(briefCheck({ verdict: 'rerun', commits: [] }, true, verificationPath, 0),
    { verdict: 'rerun', commits: [] });
  assert.equal(prior.roundSha256, createHash('sha256').update(JSON.stringify(round)).digest('hex'));
  assert.equal(fs.readFileSync(verificationPath, 'utf8'), history);
  fs.writeFileSync(verificationPath, original);
  fs.writeFileSync(source, 'second');
  for (const verdict of ['current', 'still-valid']) {
    if (verdict === 'still-valid') git('commit', '--allow-empty', '-qm', 'later commit');
    const full = await check(0);
    assert.equal(full.verdict, verdict);
    assert.deepEqual(full.commits.map(commit => commit.status), ['same', 'same']);
    assert.equal(full.recorded.result.failed, 1);
    const brief = { verdict, recorded: full.recorded, current: full.current, sameCommitCount: 2 };
    assert.deepEqual(briefCheck(full, false, verificationPath, 0), brief);
    assert.deepEqual(briefCheck(full, true, verificationPath, 0), brief);
    assert.deepEqual(briefCheck(full, false, verificationPath, 0, round), brief);
    if (verdict === 'current') assert.deepEqual(run(0, '--check', '--brief'), brief);
  }
  fs.appendFileSync(source, 'edited');
  const dirty = await check(1, '--brief');
  assert.deepEqual(dirty.commits.map(c => [c.source, c.status]), round.commits.map(c => [c.sha, 'same']));
  assert.deepEqual(dirty.dirtyPaths, ['amount']);
  assert.deepEqual(briefCheck(dirty, false, verificationPath, 0), dirty);
  const { commits, ...diagnostics } = dirty;
  assert.deepEqual(await check(1, '--brief-rerun'), {
    ...diagnostics, verificationPath, roundIndex: 0, sameCommitCount: commits.length, commitExceptions: [],
  });

  // A historical source can share a patch or title with a local change, or be entirely absent.
  const entry = round.commits[0];
  const exceptions = [
    { ...entry, sha: '1'.repeat(base.length) },
    { sha: '2'.repeat(base.length), subject: entry.subject },
    { sha: '3'.repeat(base.length), subject: 'missing commit' },
  ];
  const recorded = [entry, exceptions[0], entry, ...exceptions.slice(1)];
  fs.writeFileSync(verificationPath, JSON.stringify({ rounds: [round, { ...round, commits: recorded }] }));
  const { commits: all, ...details } = await check(1);
  assert.deepEqual(all.map(c => c.status), ['same', 'patch', 'same', 'subject', 'missing']);
  const compact = await check(1, '--brief', '--brief-rerun');
  assert.deepEqual(compact, {
    ...details, verificationPath, roundIndex: 1, sameCommitCount: 2,
    commitExceptions: [1, 3, 4].map(index => ({ index, ...all[index] })),
  });
  const saved = JSON.parse(fs.readFileSync(compact.verificationPath)).rounds[compact.roundIndex];
  const restored = saved.commits.map(({ sha, subject }) => ({ source: sha, target: sha, subject, status: 'same' }));
  for (const { index, ...mapping } of compact.commitExceptions) restored[index] = mapping;
  assert.deepEqual(restored, all);
  const { commitMatches, roundSha256, ...compactDiagnostics } = run(1, '--check', '--compact-rerun', '--brief-rerun', '--brief');
  assert.deepEqual(compactDiagnostics, { ...details, verificationPath, roundIndex: 1 });
  assert.deepEqual(commitMatches, { missing: [4], patch: [[1, all[1].target]], subject: [[3, all[3].target]] });
  const digest = round => createHash('sha256').update(JSON.stringify(round)).digest('hex');
  assert.equal(roundSha256, digest(saved));
  assert.notEqual(roundSha256, digest({ ...saved, commits: [...saved.commits].reverse() }));
  const rebuilt = saved.commits.map(({ sha, subject }) => ({ source: sha, target: sha, status: 'same', subject }));
  for (const index of commitMatches.missing) Object.assign(rebuilt[index], { status: 'missing', target: null });
  for (const status of ['patch', 'subject']) {
    for (const [index, target] of commitMatches[status]) Object.assign(rebuilt[index], { status, target });
  }
  assert.deepEqual(rebuilt, all);
  const exceptionsRound = { ...round, commits: exceptions };
  // These three entries were classified with real Git above. Only the receipt format changes.
  const exceptionsOnly = { ...details, commits: [all[1], all[3], all[4]] };
  assert.deepEqual(briefCheck(structuredClone(exceptionsOnly), true, verificationPath, 0), exceptionsOnly);
  const indexed = briefCheck(exceptionsOnly, false, verificationPath, 0, exceptionsRound);
  assert.deepEqual(indexed.commitMatches, {
    missing: [2], patch: [[0, all[1].target]], subject: [[1, all[3].target]],
  });
  assert.equal(indexed.roundSha256, digest(exceptionsRound));
});

test('a verification append preserves a replacement lock or concurrently edited document', async t => {
  const { repo, output, base } = fixture(t);
  const verify = localVerification(t, repo, output);
  const file = path.join(output, 'verification.json');
  const lock = file + '.lock';
  await verify(0, '--record', '--base', base);
  const initial = fs.readFileSync(file);
  const sync = fs.fsyncSync;
  let action;
  t.mock.method(fs, 'fsyncSync', fd => { sync(fd); action(); });
  for (const failure of [false, true]) {
    action = () => {
      fs.renameSync(lock, lock + '.moved');
      fs.writeFileSync(lock, 'other writer');
      if (failure) throw new Error('injected write failure');
    };
    await assert.rejects(verify(0, '--record', '--base', base), failure ? /injected/ : /鎖檔已更換/);
    assert.equal(fs.readFileSync(lock, 'utf8'), 'other writer');
    assert.deepEqual(fs.readFileSync(file), initial);
    fs.unlinkSync(lock);
    fs.unlinkSync(lock + '.moved');
  }
  const concurrent = JSON.stringify({ edited: true, rounds: [] });
  action = () => { fs.writeFileSync(file, concurrent); };
  await assert.rejects(verify(0, '--record', '--base', base), /驗證紀錄已變更/);
  assert.equal(fs.readFileSync(file, 'utf8'), concurrent);
  assert.ok(!fs.existsSync(lock));
  action = () => {};
  await verify(0, '--record', '--base', base);
  const saved = JSON.parse(fs.readFileSync(file));
  assert.equal(saved.edited, true);
  assert.equal(saved.rounds.length, 1);
});

test('records scoped scenario IDs and tracks dirty, new and changed features from any repository directory', async t => {
  const { git, repo, base, output, run, args } = fixture(t);
  const verify = localVerification(t, repo, output);
  const module = '.bdd/modules/orders';
  const first = module + '/read.feature';
  const second = module + '/write.feature';
  const third = module + '/new.feature';
  fs.mkdirSync(path.join(repo, module), { recursive: true });
  fs.writeFileSync(path.join(repo, first), '功能: list\n@OR-01 @#1 @UI\n場景: 一\n@OR-02 @#1 @UI\n場景: 二\n');
  fs.writeFileSync(path.join(repo, second), 'Feature: write\n@OR-05 @#1 @API\nScenario: saved\n@OR-06 @#1 @API\nScenario: rejected\n');
  git('add', '.');
  git('commit', '-qm', 'features');
  const record = ['--record', '--base', base, '--changed-scenarios', first,
    '--regression-scenarios', second + '::OR-05', '--passed', '3'];
  const initial = await verify(0, ...record);
  const [firstBlob, secondBlob] = git('rev-parse', 'HEAD:' + first, 'HEAD:' + second).split(/\r?\n/);
  assert.deepEqual(initial.scenarios, [
    { path: first, role: 'changed', ids: ['OR-01', 'OR-02'], blob: firstBlob },
    { path: second, role: 'regression', ids: ['OR-05'], blob: secondBlob },
  ]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(output, 'verification.json'))).rounds[0].scenarios, initial.scenarios);
  git('commit', '--allow-empty', '-qm', 'unrelated change');
  assert.equal((await verify(0, '--check')).verdict, 'still-valid');
  fs.appendFileSync(path.join(repo, first), 'Then check new value\n');
  const nested = spawnSync(process.execPath, args('--check'), { cwd: path.join(repo, module), encoding: 'utf8' });
  assert.equal(nested.status, 1, nested.stderr);
  assert.deepEqual(JSON.parse(nested.stdout).dirtyPaths, [first]);
  const dirty = await verify(0, ...record, '--regression-scenarios', first + '::OR-02');
  assert.deepEqual(dirty.dirtyPaths, [first]);
  assert.equal(dirty.scenarios.filter(row => row.path === first).length, 2);
  assert.equal(dirty.scenarios[0].blob, initial.scenarios[0].blob);
  git('commit', '-qam', 'change selected scenario');
  const changed = await verify(1, '--check');
  assert.equal(changed.verdict, 'rerun');
  assert.deepEqual(changed.changedScenarios, [first]);
  fs.writeFileSync(path.join(repo, third), 'Feature: new\n@OR-09 @#2 @API\nScenario: nine\n');
  const fresh = await verify(0, '--record', '--base', base, '--changed-scenarios', third);
  assert.deepEqual(fresh.scenarios[0], { path: third, role: 'changed', ids: ['OR-09'], blob: null });
  run(2, '--record', '--base', base, '--changed-scenarios', module + '/missing.feature');
});

test('working Feature records stay inside their checkout and reject changes during reading', async t => {
  const { repo, output, git } = fixture(t);
  const verify = localVerification(t, repo, output);
  const feature = path.join(repo, 'read.feature');
  const source = '@OR-01\nScenario: original\n';
  fs.writeFileSync(feature, source);
  git('add', 'read.feature');
  git('commit', '-qm', 'tested Feature');
  const record = ['--record', '--base', 'HEAD', '--changed-scenarios'];
  const trace = path.join(output, 'invalid-path-trace');
  await assert.rejects(localVerification(t, repo, output, trace)(0, ...record, '../outside'), /repo 相對路徑/);
  assert.equal(fs.existsSync(trace), false, 'invalid selections need no Git process');
  await assert.rejects(localVerification(t, repo, output, trace)(0, '--record', '--commits', ' , '), /--base 或 --commits/);
  assert.equal(fs.existsSync(trace), false, 'an empty scope needs no Git process');
  const reference = fs.realpathSync.native(feature);
  const open = fs.openSync, read = fs.readFileSync;
  let featureFd, reads = 0, change = false;
  t.mock.method(fs, 'openSync', function (file, flags, ...args) {
    const fd = open.call(this, file, flags, ...args);
    if (file === reference && typeof flags === 'number') featureFd = fd;
    return fd;
  });
  t.mock.method(fs, 'readFileSync', function (file, ...args) {
    const bytes = read.call(this, file, ...args);
    if (file === featureFd && typeof file === 'number') {
      reads++;
      featureFd = undefined;
      if (change) fs.appendFileSync(feature, 'Then changed during read\n');
    }
    return bytes;
  });
  const round = await verify(0, ...record, 'read.feature', '--regression-scenarios', '././read.feature::OR-01');
  assert.deepEqual(round.scenarios.map(row => row.ids), [['OR-01'], ['OR-01']]);
  assert.equal(reads, 1, 'equivalent path spellings share one content read');
  // An ignored alias cannot affect the candidate snapshot or the feature it selects.
  fs.mkdirSync(path.join(repo, '.bdd'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '\n/.bdd/refs/\n');
  fs.symlinkSync(repo, path.join(repo, '.bdd', 'refs'), process.platform === 'win32' ? 'junction' : 'dir');
  reads = 0;
  const aliased = await verify(0, ...record, 'read.feature', '--regression-scenarios', '.bdd/refs/read.feature');
  assert.deepEqual(aliased.scenarios.map(s => s.path), ['read.feature', '.bdd/refs/read.feature']);
  assert.equal(reads, 1, 'physical aliases preserve their own paths and share one read');
  const fstat = fs.fstatSync, stat = fs.statSync;
  const weak = t.mock.method(fs, 'fstatSync', function (fd, ...args) {
    const result = fstat.call(this, fd, ...args);
    if (fd === featureFd) result.ino = 0n;
    return result;
  });
  const weakName = t.mock.method(fs, 'statSync', function (name, ...args) {
    const result = stat.call(this, name, ...args);
    if (name === reference && args[0]?.bigint) result.ino = 0n;
    return result;
  });
  reads = 0;
  await verify(0, ...record, 'read.feature', '--regression-scenarios', 'read.feature');
  assert.equal(reads, 2, 'a filesystem without inode identity must reread selected IDs');
  weak.mock.restore(); weakName.mock.restore();
  const rounds = path.join(output, 'verification.json');
  const saved = fs.readFileSync(rounds);
  change = true;
  await assert.rejects(verify(0, ...record, 'read.feature'), /讀取期間情境檔已變更/);
  fs.writeFileSync(path.join(output, 'read.feature'), source);
  fs.symlinkSync(output, path.join(repo, 'external'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(verify(0, ...record, 'external/read.feature'), /checkout 以外/);
  assert.deepEqual(fs.readFileSync(rounds), saved, 'neither rejected observation can append a round');
  const document = JSON.parse(saved);
  document.rounds.at(-1).repo.url = '.git';
  fs.writeFileSync(rounds, JSON.stringify(document));
  const rejected = await verify(1, '--check');
  assert.ok(rejected.reasons.some(message => message.startsWith('repo 不同')));
});

test('historical record batches unique Feature blobs and preserves scenario roles and input order', async t => {
  const { repo, output, git, base, args } = fixture(t);
  const dir = '.bdd/modules/sample';
  fs.mkdirSync(path.join(repo, dir), { recursive: true });
  const first = dir + (process.platform === 'win32' ? '/[訂單] A.feature' : '/[訂單]\nA.feature');
  const alias = dir + '/same.feature', second = dir + '/other.feature';
  const feature = id => 'Feature: 訂單\n' + id.map(n => '@OR-' + n + ' @#42 @API\nScenario: 狀態 ' + n).join('\n');
  for (const file of [first, alias]) fs.writeFileSync(path.join(repo, file), feature(['01', '02']));
  fs.writeFileSync(path.join(repo, second), feature(['03']));
  const damaged = dir + '/bad-encoding.feature';
  fs.writeFileSync(path.join(repo, damaged), Buffer.concat([Buffer.from(feature(['04'])), Buffer.from([0xff])]));
  // Recorded product paths and scenario paths together cross the Windows Git argument batch boundary.
  for (let i = 0; i < 130; i++) fs.writeFileSync(path.join(repo, 'p'.repeat(94) + i), '');
  git('add', '.');
  const linkPath = dir + '/link.feature', submodule = dir + '/nested';
  const linkBlob = git('rev-parse', 'HEAD:readme');
  git('update-index', '--add', '--cacheinfo', '120000', linkBlob, linkPath);
  git('update-index', '--add', '--cacheinfo', '160000', base, submodule);
  git('commit', '-qm', 'tested Features');
  const [tested, firstBlob, secondBlob] = git('rev-parse', 'HEAD', 'HEAD:' + first, 'HEAD:' + second).split(/\r?\n/);
  fs.writeFileSync(path.join(repo, first), feature(['99']));
  fs.unlinkSync(path.join(repo, alias));
  git('add', '-u');
  git('commit', '-qm', 'newer Features');
  const changed = [second, first + '::OR-02,or-01', alias + '::OR-01', second, linkPath].join(';');
  const trace = path.join(output, 'historical-trace.ndjson');
  const result = spawnSync(process.execPath, args('--record', '--head', tested, '--base', base, '--changed-scenarios',
    changed, '--regression-scenarios', first + '::OR-01'), {
    cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_TRACE2_EVENT: trace },
  });
  assert.equal(result.status, 0, result.stderr);
  const round = JSON.parse(result.stdout);
  assert.deepEqual(round.scenarios.map(s => [s.path, s.blob, s.ids, s.role]), [
    [second, secondBlob, ['OR-03'], 'changed'], [first, firstBlob, ['OR-02', 'or-01'], 'changed'],
    [alias, firstBlob, ['OR-01'], 'changed'], [second, secondBlob, ['OR-03'], 'changed'],
    [linkPath, linkBlob, [], 'changed'], [first, firstBlob, ['OR-01'], 'regression'],
  ]);
  assert.equal(Object.keys(round.files).length, 130);
  assert.equal(round.worktreeSnapshot, undefined);
  const queries = fs.readFileSync(trace, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line))
    .filter(event => event.event === 'start').map(event => event.argv);
  assert.equal(queries.filter(argv => argv.includes('ls-tree')).length, 2);
  assert.equal(queries.filter(argv => argv.includes('ls-tree') && argv.includes('-lz')).length, 1);
  assert.ok(queries.some(argv => argv.includes('--show-toplevel') && argv.includes(base + '^{commit}')));
  assert.ok(!queries.some(argv => argv.includes('--verify') && argv.includes(base + '^{commit}')));
  assert.deepEqual(queries.filter(argv => argv.includes('cat-file')).map(argv => argv.at(-1)), ['--batch']);

  // A legacy ./ spelling is resolved by Git's revision:path syntax once across roles.
  fs.writeFileSync(trace, '');
  const legacy = JSON.parse(execFileSync(process.execPath, args('--record', '--head', tested, '--base', tested,
    '--changed-scenarios', '././' + alias, '--regression-scenarios', '././' + alias + '::OR-01'), {
    cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_TRACE2_EVENT: trace },
  }));
  assert.deepEqual(legacy.scenarios, [{ path: './' + alias, blob: null, ids: ['OR-01', 'OR-02'], role: 'changed' },
    { path: './' + alias, blob: null, ids: ['OR-01'], role: 'regression' }]);
  const legacyCalls = fs.readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse)
    .filter(event => event.event === 'start' && event.argv.includes('cat-file'));
  assert.equal(legacyCalls.length, 1);
  const single = await localVerification(t, repo, output)(0, '--record', '--head', tested, '--base', tested, '--regression-scenarios', first + '::OR-01');
  assert.deepEqual(single.scenarios, [{ path: first, blob: firstBlob, ids: ['OR-01'], role: 'regression' }]);
  const published = fs.readFileSync(path.join(output, 'verification.json'));
  const invalidLegacy = spawnSync(process.execPath, args('--record', '--head', tested, '--base', tested,
    '--changed-scenarios', '././' + damaged), { cwd: repo, encoding: 'utf8' });
  assert.notEqual(invalidLegacy.status, 0);
  assert.match(invalidLegacy.stderr, /Invalid UTF-8 in Feature/);
  assert.deepEqual(fs.readFileSync(path.join(output, 'verification.json')), published);
  // Keep the damaged blob on the CLI above. Exercise other Git failures in this process.
  const cwd = process.cwd();
  const log = t.mock.method(console, 'log', () => {});
  const common = ['--dir', output, '--record', '--head', tested, '--base', tested, '--changed-scenarios'];
  try {
    process.chdir(repo);
    for (const invalid of [dir + '/absent.feature', second + '::OR-99', dir, submodule, second.replace('/other', '//other')]) {
      await assert.rejects(verificationCommand([...common, first + ';' + invalid]),
        error => error instanceof Error && !(error instanceof TypeError) && !/Unknown option/.test(error.message), invalid);
      assert.deepEqual(fs.readFileSync(path.join(output, 'verification.json')), published);
      assert.equal(log.mock.callCount(), 0);
    }
  } finally {
    process.chdir(cwd);
  }
});

test('captured out-of-scope working changes still require a rerun after cleanup', async t => {
  const { repo, base, output } = fixture(t);
  const verify = localVerification(t, repo, output);
  const extra = path.join(repo, 'local-settings.json');
  fs.writeFileSync(extra, '{}');
  const round = await verify(0, '--record', '--capture-revision', '--base', base);
  assert.equal(round.revision.head, base);
  assert.match(round.revision.dirtySha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(round.dirtyPaths, []);
  fs.unlinkSync(extra);
  assert.equal((await verify(1, '--check')).verdict, 'rerun');
});

test('same resolved commits skip empty Git ranges and keep working, staged and explicit scopes', async t => {
  const { repo, git, base, output } = fixture(t);
  git('config', 'core.longpaths', 'true');
  fs.writeFileSync(path.join(repo, 'readme'), 'staged\n');
  git('add', 'readme');
  fs.writeFileSync(path.join(repo, 'readme'), 'base\n');
  fs.writeFileSync(path.join(repo, 'new.feature'), 'Feature: Order\n@OR-01\nScenario: placed\n');
  const trace = path.join(output, 'ranges.ndjson');
  function traced(argv, trace) {
    const result = spawnSync(process.execPath, argv, { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_TRACE2_EVENT: trace } });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  const commands = file => fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line))
    .filter(e => e.event === 'start').map(e => e.argv);
  const record = await localVerification(t, repo, output, trace)(0, '--record', '--base', 'HEAD', '--changed-scenarios', 'new.feature::OR-01');
  assert.deepEqual(record.commits, []);
  assert.deepEqual(record.scenarios[0].ids, ['OR-01']);
  assert.deepEqual(record.dirtyPaths, ['new.feature']);
  const planTrace = path.join(output, 'preview.ndjson');
  const receipt = traced([cli, 'quality-plan', '--base', 'HEAD', '--review-reason', 'reviewed',
    '--preview-output', path.join(output, 'plan.json')], planTrace);
  const plan = JSON.parse(fs.readFileSync(receipt.previewPath, 'utf8'));
  assert.deepEqual(plan.paths, ['new.feature', 'readme']);
  const previewQueries = commands(planTrace);
  const recordQueries = commands(trace);
  assert.ok(![...recordQueries, ...previewQueries].some(argv => argv.includes(base + '..' + base) || argv.includes(base + '...' + base)));
  assert.equal(recordQueries.filter(argv => argv.includes('HEAD^{commit}')).length, 1);
  assert.equal(previewQueries.filter(argv => argv.includes('HEAD^{commit}')).length, 1);
  assert.equal(previewQueries.filter(argv => argv.includes('--show-toplevel')).length, 1);
  const pinnedTrace = path.join(output, 'pinned.ndjson');
  const explicit = await localVerification(t, repo, output, pinnedTrace)(0, '--record', '--head', base, '--base', base, '--commits', 'HEAD,' + base);
  const pinnedQueries = commands(pinnedTrace);
  assert.ok(pinnedQueries.length > 0);
  assert.ok(!pinnedQueries.some(argv => argv.includes(base + '^{commit}')));
  assert.ok(!pinnedQueries.some(argv => argv.some(arg => arg.startsWith('--batch-check'))));
  assert.deepEqual(explicit.commits.map(entry => entry.sha), [base, base]);
  assert.ok(Object.hasOwn(explicit.files, 'readme'));
  const missing = '1'.repeat(base.length);
  const legacy = { ...record, base: missing, head: missing };
  delete legacy.fileScope;
  fs.writeFileSync(path.join(output, 'verification.json'), JSON.stringify({ rounds: [legacy] }));
  assert.ok((await localVerification(t, repo, output)(1, '--check')).reasons.some(reason => reason.includes('無法重建舊驗證紀錄的受測範圍')));
});

test('quality-plan reads ordinary staged, working and untracked paths in one status without updating the index', t => {
  const { repo, output, git, base } = fixture(t);
  const write = (file, text) => fs.writeFileSync(path.join(repo, file), text);
  write('.gitignore', '*.local\n');
  for (const name of ['old name', 'staged-delete', 'working-delete', 'staged-and-restored']) write(name, 'initial\n');
  git('add', '.');
  git('commit', '-qm', 'prepare statuses');
  const head = git('rev-parse', 'HEAD');
  git('mv', 'old name', 'new [name]');
  git('rm', '-q', 'staged-delete');
  fs.unlinkSync(path.join(repo, 'working-delete'));
  write('staged-and-restored', 'index\n');
  git('add', 'staged-and-restored');
  write('staged-and-restored', 'initial\n');
  write('intent-to-add', 'new\n');
  git('add', '-N', 'intent-to-add');
  write('untouched.local', 'ignored\n');
  write('  空 白.txt', 'untracked\n');
  git('config', 'status.showUntrackedFiles', 'no');
  git('config', 'status.renames', 'true');
  const index = path.join(repo, '.git', 'index');
  const before = fs.statSync(index, { bigint: true }).mtimeNs;
  const trace = path.join(output, 'quality-status.ndjson');
  const result = spawnSync(process.execPath, [cli, 'quality-plan', '--base', base, '--review-reason', 'inspect changes'], {
    cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_TRACE2_EVENT: trace },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.statSync(index, { bigint: true }).mtimeNs, before);
  const paths = ['.gitignore', 'old name', 'new [name]', 'staged-delete', 'working-delete', 'staged-and-restored',
    'intent-to-add', '  空 白.txt'].sort((a, b) => a.localeCompare(b));
  assert.deepEqual(JSON.parse(result.stdout).paths, paths);
  const starts = fs.readFileSync(trace, 'utf8').trim().split('\n').map(row => JSON.parse(row))
    .filter(e => e.event === 'start').map(e => e.argv);
  assert.equal(starts.filter(args => args.includes('--porcelain=v2')).length, 1);
  assert.equal(starts.filter(args => args.includes('rev-parse')).length, 1);
  assert.ok(starts.some(args => args.includes('HEAD^{commit}') && args.includes(base + '^{commit}')));
  assert.equal(probeCheckoutMetadata(repo, undefined, 'HEAD^').base, base);
  assert.deepEqual(starts.filter(args => args.includes('diff') || args.includes('ls-files')).map(args => args.at(-2)),
    [base + '...' + head]);
});

test('quality-plan retains the pinned HEAD, submodule ignore and deleted intent-to-add semantics', t => {
  const { repo, git, base } = fixture(t);
  const file = name => path.join(repo, name);
  fs.writeFileSync(file('later'), 'committed later\n');
  git('add', 'later');
  git('commit', '-qm', 'new HEAD');
  const [head, blob] = git('rev-parse', 'HEAD', 'HEAD:readme').split(/\r?\n/);
  assert.deepEqual(changedPaths(repo, base, base), ['later']);
  fs.writeFileSync(file('intent'), 'uncommitted\n');
  git('add', '-N', 'intent');
  fs.unlinkSync(file('intent'));
  assert.deepEqual(changedPaths(repo, head, head), []);
  git('reset', '-q', '--', 'intent');
  execFileSync('git', ['-C', repo, 'update-index', '--index-info'], {
    input: '0 ' + '0'.repeat(blob.length) + '\treadme\n100644 ' + blob + ' 1\treadme\n100644 ' + blob + ' 2\treadme\n',
  });
  assert.deepEqual(changedPaths(repo, head, head), ['readme']);
  git('reset', '-q', '--', 'readme');

  // The pinned diffs honor the project's submodule ignore configuration.
  git('init', '-q', '--template=', 'nested');
  fs.writeFileSync(file('nested/readme'), 'clean child\n');
  git('-C', 'nested', 'add', 'readme');
  git('-C', 'nested', '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-qm', 'child');
  fs.writeFileSync(file('.gitmodules'), '[submodule "nested"]\n\tpath = nested\n\turl = ../repo\n');
  git('add', '.gitmodules', 'nested');
  git('commit', '-qm', 'commit gitlink');
  const nestedHead = git('rev-parse', 'HEAD');
  fs.writeFileSync(file('nested/readme'), 'dirty child\n');
  git('config', 'submodule.nested.ignore', 'all');
  assert.deepEqual(changedPaths(repo, nestedHead, nestedHead), []);
  git('config', 'submodule.nested.ignore', 'none');
  assert.deepEqual(changedPaths(repo, nestedHead, nestedHead), ['nested']);
});

test('quality-plan retains the order of distinct paths with equal collation', t => {
  const { repo, git } = fixture(t);
  const first = 'caf\u00e9', second = 'cafe\u0301';
  const write = (file, text) => fs.writeFileSync(path.join(repo, file), text);
  for (const name of [first, second]) write(name, 'base\n');
  const names = fs.readdirSync(repo);
  if (!names.includes(first) || !names.includes(second)) return t.skip('File system folds equivalent Unicode names');
  git('add', '.');
  git('commit', '-qm', 'two distinct Unicode paths');
  const head = git('rev-parse', 'HEAD');
  write(second, 'staged\n');
  git('add', '--', second);
  write(second, 'base\n');
  write(first, 'unstaged\n');
  assert.deepEqual(changedPaths(repo, head, head), [first, second]);
});

test('verification rejects invalid result counts before appending a round', async t => {
  const { repo, output, args, base } = fixture(t);
  const round = await localVerification(t, repo, output)(0, '--record', '--base', base, '--passed', '+3', '--failed', '1', '--blocked', '0');
  assert.deepEqual(round.result, { passed: 3, failed: 1, blocked: 0, notRun: 0 });
  const file = path.join(output, 'verification.json');
  const saved = fs.readFileSync(file);
  const res = spawnSync(process.execPath, args('--record', '--base', base, '--not-run=-1'), { cwd: repo, encoding: 'utf8' });
  assert.equal(res.status, 2, res.stdout + res.stderr);
  assert.match(res.stderr, /--not-run 必須為非負整數/);
  assert.deepEqual(fs.readFileSync(file), saved);
  for (const [name, value, expected] of [
    ['passed', '-1', '非負整數'], ['failed', '-1', '非負整數'], ['blocked', '-1', '非負整數'],
    ['passed', '1.5', '整數'], ['failed', '9007199254740992', '整數'],
  ]) {
    await assert.rejects(verificationCommand(['--dir', output, '--record', '--base', base, '--' + name + '=' + value]),
      { message: '--' + name + ' 必須為' + expected });
    assert.deepEqual(fs.readFileSync(file), saved);
  }
});

test('verification records named engineering checks without feature files and keeps prior rounds unchanged', async t => {
  const { repo, output, args, base } = fixture(t);
  const verify = localVerification(t, repo, output);
  const previous = await verify(0, '--record', '--base', base);
  assert.equal(Object.hasOwn(previous, 'engineeringChecks'), false);
  const selected = await verify(0, '--record', '--base', base, '--engineering-check', 'CLI-01',
    '--engineering-check', 'DB-02', '--passed', '2');
  assert.deepEqual(selected.engineeringChecks, ['CLI-01', 'DB-02']);
  assert.deepEqual(selected.scenarios, []);
  assert.equal(selected.result.passed, 2);
  assert.match((await verify(1, '--check')).reasons.join(' '), /工程檢查/);
  const file = path.join(output, 'verification.json');
  const saved = fs.readFileSync(file);
  assert.deepEqual(JSON.parse(saved).rounds, [previous, selected]);
  const res = spawnSync(process.execPath, args('--check', '--engineering-check', 'CLI-01'), { cwd: repo, encoding: 'utf8' });
  assert.equal(res.status, 2, res.stdout + res.stderr);
  assert.match(res.stderr, /--engineering-check/);
  assert.deepEqual(fs.readFileSync(file), saved);
  for (const ids of [[' '], [' CLI-01'], ['CLI-01', 'CLI-01']]) {
    const options = ids.flatMap(id => ['--engineering-check', id]);
    await assert.rejects(verificationCommand(['--dir', output, '--record', '--base', base, ...options]), /--engineering-check/);
    assert.deepEqual(fs.readFileSync(file), saved);
  }
});

test('工程存證並行讀取遠端設定與受測檔案，保留網址遮蔽和設定失敗的保護', async t => {
  const { output, repo, git, base } = fixture(t);
  const verify = localVerification(t, repo, output);
  git('remote', 'add', 'origin', 'https://fixture-account:example@example.invalid/source.git');
  const args = ['--record', '--capture-revision', '--base', 'HEAD', '--commits', base];
  const start = childProcess.execFile, run = childProcess.spawnSync;
  let pending, overlap = false;
  const launch = t.mock.method(childProcess, 'execFile', (program, args, options, callback) => {
    const child = start(program, args, options, callback);
    if (program === 'git' && args.includes('config')) pending = child;
    return child;
  });
  const inspect = t.mock.method(childProcess, 'spawnSync', (program, args, options) => {
    if (program === 'git' && args.includes('ls-tree') && pending?.exitCode === null) overlap = true;
    return run(program, args, options);
  });
  syncBuiltinESMExports();
  try {
    const round = await verify(0, ...args);
    assert.deepEqual(round.files, { readme: git('rev-parse', 'HEAD:readme') });
    assert.match(round.repo.url, /^bdd-remote-sha256:[a-f0-9]{64}$/);
    assert.ok(overlap, '開始查詢受測檔案時，遠端設定應已在背景讀取');
    const file = path.join(output, 'verification.json');
    const saved = fs.readFileSync(file);
    git('config', 'remote.origin.url', 'bdd-remote-sha256:fixture-account');
    await assert.rejects(verify(0, ...args), error =>
      /指紋前綴/.test(error.message) && !error.message.includes('fixture-account'));
    assert.deepEqual(fs.readFileSync(file), saved);
  } finally {
    launch.mock.restore();
    inspect.mock.restore();
    syncBuiltinESMExports();
  }
});

test('乾淨的工程來源共用首尾狀態，忽略檔、索引旗標及下一次修改仍須檢查', async t => {
  const { output, repo, git, base } = fixture(t);
  const assignment = contractExample('assignment');
  assignment.scenarios = [];
  assignment.approvedPlan = { path: 'plan.json', sha256: 'a'.repeat(64) };
  assignment.target = { ...assignment.target, repo, workDir: repo, head: base };
  assignment.engineeringChecks = ['readme', 'ignored.js'].map((file, i) => ({
    id: 'SRC-' + i, path: file, action: 'Inspect source', expected: 'Matches config', evidence: 'Log',
  }));
  const file = path.join(output, 'assignment.json');
  fs.writeFileSync(file, JSON.stringify(assignment));
  const flags = ['--record', '--capture-revision', '--base', 'HEAD', '--engineering-assignment', file, '--engineering-check'];
  const trace = path.join(output, 'engineering.ndjson');
  const clean = await localVerification(t, repo, output, trace)(0, ...flags, 'SRC-0');
  assert.deepEqual(clean.revision, { head: base, dirtySha256: null });
  assert.deepEqual(clean.dirtyPaths, []);
  assert.deepEqual(clean.files, { readme: git('rev-parse', 'HEAD:readme') });
  assert.deepEqual(clean.fileModes, { readme: '100644' });
  const calls = fs.readFileSync(trace, 'utf8').trim().split(/\r?\n/).map(JSON.parse)
    .filter(event => event.event === 'start').map(event => event.argv);
  assert.equal(calls.filter(argv => argv.includes('status')).length, 2, JSON.stringify(calls));
  assert.equal(calls.filter(argv => argv.includes('--porcelain=v2')).length, 2);
  assert.ok(calls.some(argv => argv.includes('ls-files') && argv.includes('-v')));

  const verify = localVerification(t, repo, output);
  fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '\n/ignored.js\n');
  fs.writeFileSync(path.join(repo, 'ignored.js'), 'local');
  const ignored = await verify(0, ...flags, 'SRC-1');
  assert.equal(ignored.revision.dirtySha256, null);
  assert.deepEqual(ignored.dirtyPaths, ['ignored.js']);
  const recordFile = path.join(output, 'verification.json');
  const saved = fs.readFileSync(recordFile);
  for (const flag of ['assume-unchanged', 'skip-worktree']) {
    git('update-index', '--' + flag, '--', 'readme');
    await assert.rejects(verify(0, ...flags, 'SRC-0'), /assume-unchanged 或 skip-worktree/);
    assert.deepEqual(fs.readFileSync(recordFile), saved);
    git('update-index', '--no-' + flag, '--', 'readme');
  }
  fs.appendFileSync(path.join(repo, 'readme'), 'changed');
  const dirty = await verify(0, ...flags, 'SRC-0');
  assert.match(dirty.revision.dirtySha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(dirty.dirtyPaths, ['readme']);
});

test('連結工作樹共用版本查詢取得索引位置，仍會核對實際索引更新', async t => {
  const { output, git, base } = fixture(t);
  const linked = path.join(path.dirname(output), 'linked');
  git('worktree', 'add', '-q', '--detach', linked, base);
  const nested = path.join(linked, 'nested');
  fs.mkdirSync(nested);
  const trace = path.join(output, 'linked.ndjson');
  const flags = ['--record', '--capture-revision', '--base', 'HEAD'];
  const clean = await localVerification(t, nested, output, trace)(0, ...flags);
  assert.equal(clean.worktreeSnapshot.tree, git('rev-parse', 'HEAD^{tree}'));
  const calls = fs.readFileSync(trace, 'utf8').trim().split(/\r?\n/).map(JSON.parse)
    .filter(event => event.event === 'start').map(event => event.argv);
  assert.equal(calls.filter(argv => argv.includes('rev-parse')).length, 2, JSON.stringify(calls));
  assert.ok(calls.some(argv => argv.includes('--show-prefix') && argv.includes('HEAD')));

  const index = path.resolve(linked, git('-C', linked, 'rev-parse', '--git-path', 'index'));
  const stat = fs.statSync;
  let samples = 0;
  t.mock.method(fs, 'statSync', function (name, ...args) {
    if (name === index && ++samples === 2) git('-C', linked, 'update-index', '--skip-worktree', '--', 'readme');
    return stat.call(this, name, ...args);
  });
  await assert.rejects(localVerification(t, nested, output)(0, ...flags), /工作樹在快照擷取期間變更/);
  assert.equal(samples, 2);
  assert.equal(JSON.parse(fs.readFileSync(path.join(output, 'verification.json'))).rounds.length, 1);
});

test('engineering assignment binds selected source paths to this checkout even with an empty commit range', async t => {
  const { output, repo, git, base } = fixture(t);
  const verify = localVerification(t, repo, output);
  const assignment = contractExample('assignment');
  const check = (id, file) => ({ id, path: file, action: 'Inspect source', expected: 'Matches config', evidence: 'Log' });
  git('mv', 'readme', 'config.yml');
  git('commit', '-qm', 'replace config');
  const [head, configBlob] = git('rev-parse', 'HEAD', 'HEAD:config.yml').split(/\r?\n/);
  assignment.scenarios = [];
  assignment.approvedPlan = { path: 'plan.json', sha256: 'a'.repeat(64) };
  assignment.engineeringChecks = [check('CFG', 'config.yml'), check('OLD', 'readme'), check('OTHER', 'other.yml')];
  const rootSpelling = fs.realpathSync.native(repo) + path.sep + '.';
  assignment.target = { ...assignment.target, repo: rootSpelling, workDir: rootSpelling, head };
  const file = path.join(output, 'assignment.json');
  const save = () => fs.writeFileSync(file, JSON.stringify(assignment));
  save();
  const flags = ['--record', '--base', head, '--engineering-check', 'OLD', '--engineering-check', 'CFG',
    '--engineering-assignment', file, '--passed', '2'];
  async function tracedRecord(label, expectedRootQueries) {
    const trace = path.join(output, label + '.jsonl');
    const recorded = await localVerification(t, repo, output, trace)(0, ...flags);
    const commands = fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      .filter(event => event.event === 'start').map(event => event.argv);
    const roots = commands.filter(argv => argv.at(-2) === 'rev-parse' && argv.at(-1) === '--show-toplevel');
    assert.equal(roots.length, expectedRootQueries, JSON.stringify(roots));
    return recorded;
  }
  const round = await tracedRecord('root', 0);
  assert.deepEqual(round.engineeringSources, [{ id: 'OLD', path: 'readme' }, { id: 'CFG', path: 'config.yml' }]);
  assert.deepEqual(round.files, { readme: null, 'config.yml': configBlob });
  assert.deepEqual(round.fileModes, { readme: null, 'config.yml': '100644' });
  assert.equal((await verify(0, '--check')).verdict, 'current');
  fs.writeFileSync(path.join(repo, 'other.yml'), 'unselected');
  git('add', 'other.yml');
  git('commit', '-qm', 'change unselected');
  assert.equal((await verify(0, '--check')).verdict, 'still-valid');
  fs.writeFileSync(path.join(repo, 'readme'), 'reinstated');
  fs.appendFileSync(path.join(repo, 'config.yml'), 'updated');
  assert.deepEqual((await verify(1, '--check')).dirtyPaths.sort(), ['config.yml', 'readme']);
  git('add', '.');
  git('commit', '-qm', 'change selected');
  assert.deepEqual((await verify(1, '--check')).changedFiles.sort(), ['config.yml', 'readme']);
  git('switch', '--detach', head);
  fs.appendFileSync(path.join(repo, 'config.yml'), 'tested local change');
  const nested = path.join(repo, 'nested-workdir');
  fs.mkdirSync(nested);
  assignment.target.workDir = nested;
  save();
  assert.deepEqual((await tracedRecord('nested', 1)).dirtyPaths, ['config.yml']);
  git('restore', '--', 'config.yml');
  assert.equal((await verify(1, '--check')).verdict, 'rerun');
  const recordFile = path.join(output, 'verification.json');
  for (const patch of [{ engineeringSources: [round.engineeringSources[0]] }, { files: {} }, { fileModes: {} }]) {
    fs.writeFileSync(recordFile, JSON.stringify({ rounds: [{ ...round, ...patch }] }));
    assert.match((await verify(1, '--check')).reasons.join(' '), /工程檢查/);
  }
  const saved = fs.readFileSync(recordFile);
  const reject = async (expected, ...extra) => {
    const cwd = process.cwd();
    const log = t.mock.method(console, 'log', () => {});
    try {
      process.chdir(repo);
      await assert.rejects(verificationCommand(['--dir', output, ...flags, ...extra]), expected);
      assert.equal(log.mock.callCount(), 0);
      assert.deepEqual(fs.readFileSync(recordFile), saved);
    } finally {
      process.chdir(cwd);
      log.mock.restore();
    }
  };
  for (const mode of [['--check'], ['--record', '--base', 'HEAD']]) {
    await assert.rejects(verificationCommand(['--dir', output, ...mode, '--engineering-assignment', file]),
      /--engineering-assignment 須與 --record 及 --engineering-check/);
    assert.deepEqual(fs.readFileSync(recordFile), saved);
  }
  await reject(/派工未指定工程檢查.*unknown/, '--engineering-check', 'unknown');
  await reject(/--engineering-assignment 的 checkout/, '--head', base);
  git('init', '--quiet', '--template=', nested);
  await reject(/--engineering-assignment 的 checkout/);
  assignment.target.workDir = repo;
  assignment.target.head = base;
  save();
  await reject(/--engineering-assignment 的 checkout/);
  assignment.target.head = head;
  assignment.target.repo = output;
  save();
  await reject(/--engineering-assignment 的 checkout/);
});

test('verification-round expands a bound compact rerun receipt and rejects conflicting mappings', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-expand-rerun-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'history.json'), receiptFile = path.join(dir, '回執.json');
  const head = '1'.repeat(40), other = '2'.repeat(40);
  const round = { head, commits: ['a', 'b', 'c', 'd'].map(subject => ({ sha: head, subject })) };
  const mapping = ['same', 'subject', 'patch', 'missing'].map((status, i) => ({
    source: head, target: status === 'same' ? head : status === 'missing' ? null : other, status, subject: round.commits[i].subject,
  }));
  const receipt = briefCheck({ verdict: 'rerun', recorded: { head }, commits: mapping }, true, file, 0, round);
  fs.writeFileSync(file, JSON.stringify({ rounds: [round, { head }] }));
  const save = value => fs.writeFileSync(receiptFile, '\uFEFF' + JSON.stringify(value));
  save(receipt);
  const cmd = spawnSync(process.execPath, [cli, 'verification-round', '--expand-rerun', receiptFile], { encoding: 'utf8' });
  assert.equal(cmd.status, 0, cmd.stderr);
  assert.deepEqual(JSON.parse(cmd.stdout), mapping);
  let printed;
  t.mock.method(console, 'log', value => { printed = JSON.parse(value); });
  const exceptions = () => readVerificationRound(['--expand-rerun', receiptFile, '--exceptions-only']);
  assert.equal(await exceptions(), 0);
  assert.deepEqual(printed, mapping.slice(1).map((row, i) => ({ index: i + 1, ...row })));
  assert.throws(() => readVerificationRound(['--exceptions-only']), /須搭配/);
  const run = () => readVerificationRound(['--expand-rerun', receiptFile]);
  for (const changes of [{ missing: [1] }, { missing: [9] }, { patch: [[2]] }, { subject: null },
    { patch: [[2, 'wrong-target']] }, { subject: [[1, 'a'.repeat(41)]] }, { patch: [[2, head]] }]) {
    save({ ...receipt, commitMatches: { ...receipt.commitMatches, ...changes } });
    await assert.rejects(run, /回執/);
    await assert.rejects(exceptions, /回執/);
  }
  save({ ...receipt, roundIndex: 1 });
  await assert.rejects(run, /原輪次/);
  save({ ...receipt, recorded: { head: other } });
  await assert.rejects(run, /原輪次/);
  assert.throws(() => readVerificationRound(['--expand-rerun', receiptFile, '--part', 'round']), /單獨/);
  const reads = t.mock.method(fs, 'readFileSync');
  for (const malformed of [{ roundSha256: null }, { commitMatches: { ...receipt.commitMatches, missing: [3, 3] } }]) {
    save({ ...receipt, ...malformed });
    await assert.rejects(run, /回執/);
  }
  assert.equal(reads.mock.calls.filter(call => call.arguments[0] === file).length, 0);
  reads.mock.restore();
  const invalid = { ...round, commits: [{ sha: 'broken' }, ...round.commits.slice(1)] };
  fs.writeFileSync(file, JSON.stringify({ rounds: [invalid] }));
  save({ ...receipt, roundSha256: createHash('sha256').update(JSON.stringify(invalid)).digest('hex') });
  await assert.rejects(run, /來源 commit SHA 無效：0/);
});

test('verification-round 拒絕輸出帶授權參數的舊回執，即使原始雜湊正確', t => {
  const head = 'd'.repeat(40);
  const round = { head, repo: { name: 'sample', url: 'https://example.invalid/repo?token=fixture' } };
  const sha = createHash('sha256').update(JSON.stringify(round)).digest('hex');
  t.mock.method(fs, 'readFileSync', () => Buffer.from(JSON.stringify({ rounds: [round] })));
  const log = t.mock.method(console, 'log', () => {});
  for (const part of ['result', 'snapshot', 'round']) {
    assert.throws(() => readVerificationRound(['--file', 'x', '--head', head, '--index', '0',
      '--round-sha256', sha, '--part', part]), /舊紀錄含敏感遠端/);
  }
  assert.equal(log.mock.callCount(), 0);
});

test('verification-round pins the complete round before projecting any part', t => {
  const head = 'b'.repeat(40);
  const round = { head, note:'initial', result:{passed:1} };
  const read = t.mock.method(fs,'readFileSync',()=>Buffer.from(JSON.stringify({rounds:[round]})));
  const log = t.mock.method(console,'log',()=>{});
  const sha = createHash('sha256').update(JSON.stringify(round)).digest('hex').toUpperCase();
  const get = (...args) => readVerificationRound(['--file','x','--head',head,'--index','0','--round-sha256',...args]);
  assert.throws(()=>get('short'),/round-sha256/);
  assert.throws(()=>get(sha,'--round-sha256',sha),/round-sha256/);
  assert.equal(read.mock.callCount(),0);
  get(sha,'--part','counts');
  assert.equal(read.mock.callCount(),1);
  round.note = 'changed';
  assert.throws(()=>get(sha,'--part','counts'),/原輪次/);
  assert.throws(()=>get(sha),/原輪次/);
  assert.equal(log.mock.callCount(),1);
});

test('verification-round batches scoped IDs in source order and refuses partial matches', t => {
  const head = 'a'.repeat(40);
  const scenarios = [{path:'a',ids:['A']},{path:'b',ids:['A']},{path:'b',ids:['B']},{path:'a',ids:['A','B']}];
  const read = t.mock.method(fs,'readFileSync',()=>Buffer.from(JSON.stringify({rounds:[{ head,scenarios }]})));
  const log = t.mock.method(console,'log',()=>{});
  const query = (...args) => readVerificationRound(['--file','x','--index','0','--head',head,'--part','scenarios', ...args]);
  const a = ['--feature-path','a','--scenario','A'];
  const b = ['--feature-path','b','--scenario','B'];
  assert.throws(()=>query(...a,'--feature-path','b'),/scenario/);
  assert.throws(()=>query('--scenario','B',...a,...b),/scenario/);
  assert.equal(read.mock.callCount(),0);
  query(...b,...a,...b);
  assert.deepEqual(JSON.parse(log.mock.calls[0].arguments[0]).scenarios,[scenarios[0],scenarios[2],scenarios[3]]);
  assert.equal(read.mock.callCount(),1);
  assert.throws(()=>query(...a,...b,'--scenario','C'),/b C/);
  assert.equal(log.mock.callCount(),1);
});

test('verification-round rejects ambiguous receipt inputs before file access', t => {
  const read = t.mock.method(fs,'readFileSync',()=>assert.fail());
  for (const key of ['file','index','head','expand-rerun']) assert.throws(()=>readVerificationRound(['--'+key,'a','--'+key+'=b']),/不可重複/);
  assert.equal(read.mock.callCount(),0);
});


test('D2 verification copies keep refs, index, objects and worktree private', t => {
  const a = fixture(t);
  fs.writeFileSync(path.join(a.repo, 'readme'), 'changed');
  a.git('add', '.');
  a.git('commit', '-qm', 'private');
  const b = fixture(t);
  assert.equal(b.base, a.base);
  assert.equal(b.git('rev-parse', 'HEAD'), b.base);
  assert.equal(b.git('status', '--porcelain'), '');
  assert.equal(b.git('rev-list', '--all'), b.base);
  assert.equal(fs.readFileSync(path.join(b.repo, 'readme'), 'utf8'), 'base\n');
});
