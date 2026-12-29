import { contractExample } from './contract-example.mjs';
import { copyEmptyGitDir } from './empty-git-fixture.mjs';
import { runParallelCommand } from './parallel-command-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { briefSummary, parallelSummary, summarize } from '../scripts/lib/parallel-summary.mjs';
import { parallelPlan } from '../scripts/lib/parallel-plan.mjs';
import { checkModifiedPaths, checkSeparateDirectories, evidenceChecker, groupEvidenceChecker } from '../scripts/lib/summary-evidence.mjs';

const cli = fileURLToPath(new URL('../scripts/cli.mjs', import.meta.url));

test('brief summary resolves displayed result paths in one bounded pass', () => {
  const size = 256;
  let visited = 0;
  const groups = Array.from({ length: size }, (_, i) => ({
    get groupId() { visited++; return 'group-' + i; },
    result: '/result-' + i,
  }));
  const rows = groups.map((_, i) => ({
    groupId: 'group-' + i, feature: 'suite.feature', kind: 'changed', id: 'AA-' + i, status: 'passed',
  }));
  rows[0].status = 'failed';
  const summary = {
    runId: 'R1', eligibleForReview: false, groups, scenarios: rows, issues: [],
    counts: { passed: size - 1, failed: 1, blocked: 0, 'not-run': 0 },
  };
  for (const all of [false, true]) {
    visited = 0;
    assert.equal(briefSummary(summary, '.', all).nonPassing[0].result, '/result-0');
    assert.equal(visited, 1);
  }
  for (const row of rows) row.status = 'failed';
  summary.counts = { ...summary.counts, passed: 0, failed: size };
  summary.scenarios = rows.reverse();
  visited = 0;
  const all = briefSummary(summary, '.', true);
  assert.deepEqual(all.nonPassing.map(group => group.result), rows.map(row => '/result-' + row.id.slice(3)));
  assert.equal(visited, size);
  summary.groups = groups.slice(1);
  assert.throws(() => briefSummary(summary, '.', true), /Missing summary group.*group-0/);
});

test('brief summary reads details only for displayed non-passing rows', () => {
  const passed = { status: 'passed', get feature() { throw new Error('read passed row detail'); } };
  const counts = { passed: 1, failed: 1, blocked: 0, 'not-run': 0 };
  const actual = briefSummary({ counts, issues: [], scenarios: [passed],
    engineeringChecks: [{ groupId: 'ci', path: 'build.yml', id: 'build', status: 'failed' }],
    groups: [{ groupId: 'ci', result: 'result.json' }] }, '.', false);
  assert.deepEqual(actual.nonPassing[0].items, [{ kind: 'engineering', path: 'build.yml', id: 'build', status: 'failed' }]);
});

test('parallel summary checks masking hashes and verification rounds, deduplicates checkouts and preserves blockers', t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-summary-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const group = path.join(temp, 'group');
  const evidence = path.join(group, 'evidence');
  const coord = path.join(group, 'coordination/attempt#1');
  fs.mkdirSync(evidence, { recursive: true });
  fs.mkdirSync(coord, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', temp, ...args], { encoding: 'utf8' }).trim();
  copyEmptyGitDir(temp);
  git('-c', 'user.name=Fixture', '-c', 'user.email=bdd@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'fixture');
  const head = git('rev-parse', 'HEAD');
  const [a, r] = ['assignment', 'result'].map(contractExample);
  a.outputDir = group;
  Object.assign(a.target, { repo: temp, workDir: temp, head });
  const scenario = a.scenarios[0];
  const round = {
    repo: { name: path.basename(temp), url: '' }, head, dirtyPaths: [],
    scenarios: [{ path: scenario.feature, ids: [scenario.id], role: scenario.kind }],
    result: { passed: 1, failed: 0, blocked: 0, notRun: 0 },
  };
  const json = (file, data) => fs.writeFileSync(file, '\uFEFF' + JSON.stringify(data));
  const assignment = path.join(coord, 'assignment.json');
  json(assignment, a);
  json(path.join(group, 'verification.json'), { rounds: [round] });
  const image = 'evidence/圖片.png';
  r.scenarios[0].evidence = [image + '#step'];
  json(path.join(coord, 'result.json'), r);
  // A directory's # is literal. A sibling file before the # must never be
  // mistaken for the result of this attempt.
  json(path.join(group, 'coordination/attempt'), { ...r, attempt: r.attempt + 1 });
  fs.writeFileSync(path.join(evidence, '圖片.png'), 'fixture');
  fs.writeFileSync(path.join(group, 'REPORT.md'), 'report');
  const ledger = path.join(group, 'masking.json');
  json(ledger, { files: { [image]: { method: 'css', sha256: createHash('sha256').update('fixture').digest('hex').toUpperCase() } } });
  function run(name, code, extra = [], { trace, briefFields, cliDispatch = false } = {}) {
    const output = path.join(temp, name);
    const args = ['--output-dir', output, '--assignment', assignment, ...extra];
    const result = cliDispatch
      ? spawnSync(process.execPath, [cli, 'parallel-summary', ...args], { encoding: 'utf8' })
      : runParallelCommand(t, parallelSummary, args, trace);
    assert.equal(result.status, code, result.stderr || result.stdout);
    if (code < 2) {
      const summaryPath = path.join(output, 'summary.json');
      const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
      const expected = extra.includes('--brief') || extra.includes('--all-non-passing') ? {
        runId: summary.runId, eligibleForReview: summary.eligibleForReview, counts: summary.counts,
        issueCount: summary.issues.length, summaryPath, ...(summary.issues.length && { firstIssue: summary.issues[0] }), ...briefFields,
      } : summary;
      assert.deepEqual(JSON.parse(result.stdout), expected);
      return summary;
    }
    assert.equal(result.stdout, '');
    assert.ok(result.stderr);
  }
  const valid = run('valid', 0, [], { cliDispatch: true });
  assert.equal(valid.eligibleForReview, true);
  assert.deepEqual(run('valid-brief', 0, ['--brief'], { cliDispatch: true }), valid);
  for (const file of ['summary.json', 'SUMMARY.md']) {
    assert.deepEqual(fs.readFileSync(path.join(temp, 'valid-brief', file)), fs.readFileSync(path.join(temp, 'valid', file)));
  }
  const resultPath = path.join(coord, 'result.json');
  const roundFile = path.join(group, 'verification.json');
  const original = fs.readFileSync(roundFile);
  fs.writeFileSync(roundFile, Buffer.concat([Buffer.from('{"ignored":"'), Buffer.from([0xff]),
    Buffer.from('","rounds":' + JSON.stringify([round]) + '}')]));
  const malformed = summarize([assignment], path.join(temp, 'malformed-record'));
  assert.equal(malformed.counts.passed, 0);
  assert.ok(malformed.issues.some(issue => issue.includes('Invalid JSON in ' + roundFile)));
  fs.writeFileSync(roundFile, original);
  const pending = { feature: scenario.feature, id: scenario.id, reason: 'Retry' };
  for (const [change, reason] of [
    [{ rerunScenarios: [pending] }, /Pending rerun/],
    [{ resourceStates: [...r.resourceStates, { id: 'other-group', released: true }] }, /Unexpected resource state/],
  ]) {
    json(resultPath, { ...r, ...change });
    const reads = t.mock.method(fs, 'openSync');
    let rejected;
    try {
      rejected = summarize([assignment], path.join(temp, 'invalid-state'));
      assert.equal(reads.mock.calls.some(call => call.arguments[0] === ledger || call.arguments[0] === path.join(group, image)), false);
    } finally { reads.mock.restore(); }
    assert.match(rejected.issues.join('\n'), reason);
    assert.equal(rejected.counts.passed, 0);
  }
  json(resultPath, r);
  const unused = Array.from({ length: 256 }, (_, i) => 'UNREQUESTED-' + i);
  const [recorded] = round.scenarios;
  json(roundFile, { rounds: [{ ...round, scenarios: [
    { ...recorded, role: 'regression', ids: unused },
    { ...recorded, ids: [scenario.id, ...unused] },
  ] }] });
  const lower = String.prototype.toLowerCase;
  let unusedIds = 0;
  const inspected = t.mock.method(String.prototype, 'toLowerCase', function () {
    if (String(this).startsWith('UNREQUESTED-')) unusedIds++;
    return lower.call(this);
  });
  assert.equal(summarize([assignment], path.join(temp, 'filtered-round')).counts.passed, 1);
  inspected.mock.restore();
  assert.equal(unusedIds, 0, 'skip IDs from unrelated roles and stop when all submitted rows match');
  json(resultPath, { ...r, scenarios: [{ ...r.scenarios[0], status: 'failed' }] });
  json(roundFile, { rounds: [{ ...round, result: { ...round.result, passed: 0, failed: 1 } }] });
  const failedGroup = { groupId: a.groupId, result: resultPath,
    items: [{ feature: scenario.feature, id: scenario.id, kind: scenario.kind, status: 'failed' }] };
  const failed = run('failed-brief', 0, ['--brief'], { briefFields: { nonPassing: [failedGroup] } });
  assert.equal(failed.eligibleForReview, false);
  assert.equal(failed.counts.failed, 1);
  assert.deepEqual(failed.issues, []);
  const failureDetails = { category: 'business-rule', reason: 'private reason', reproduction: ['private input'],
    rootCauseStatus: 'unconfirmed', codeEvidence: null, nextAction: 'check logs' };
  const v2 = { ...r, contractVersion: 2, scenarios: [{ ...r.scenarios[0], status: 'failed', failureDetails }] };
  const submit = reference => {
    v2.scenarios[0].evidence = [reference];
    json(resultPath, v2);
    return summarize([assignment], path.join(temp, 'failure-check'));
  };
  fs.writeFileSync(path.join(group, 'empty.txt'), '');
  fs.writeFileSync(path.join(evidence, 'unmasked.png'), 'private screenshot');
  for (const [file, reason] of [['empty.txt', /Empty/], ['evidence/unmasked.png', /Invalid image masking/]]) {
    const invalid = submit(file);
    assert.match(invalid.issues.join('\n'), reason);
    assert.equal(invalid.counts.failed, 0);
    assert.equal(invalid.counts['not-run'], 1);
  }
  const adopted = submit(image);
  assert.deepEqual(adopted.issues, []);
  const indexed = briefSummary(adopted, temp, false).nonPassing[0];
  assert.equal(indexed.resultSha256, createHash('sha256').update(fs.readFileSync(resultPath)).digest('hex'));
  assert.equal(indexed.roundIndex, 0);
  assert.equal(indexed.attempt, a.attempt);
  assert.deepEqual(indexed.items[0].diagnostic,
    { resultPointer: '/scenarios/0', evidenceCount: 1, rootCauseStatus: 'unconfirmed' });
  assert.doesNotMatch(JSON.stringify(adopted), /private reason|private input/);
  const saved = runParallelCommand(t, parallelSummary, ['--assignment', assignment, '--output-dir', path.join(temp, 'v2-page'), '--limit', '1']);
  const first = JSON.parse(saved.stdout);
  const page = runParallelCommand(t, parallelSummary, ['--read-summary', first.summaryPath, '--sha256', first.sha256]);
  assert.deepEqual(JSON.parse(page.stdout).nonPassing, [indexed]);
  json(resultPath, { ...r, scenarios: [{ ...r.scenarios[0], status: 'failed' }] });
  const secondOutput = path.join(temp, 'second');
  const attempt = path.join(secondOutput, 'coordination', 'attempt-2');
  fs.mkdirSync(attempt, { recursive: true });
  const secondFile = path.join(attempt, 'assignment.json');
  const secondResultPath = path.join(attempt, 'result.json');
  const rows = [scenario.id, 'SS-14', 'SS-15'].map(id => ({ feature: 'other.feature', id, kind: 'regression' }));
  const statuses = ['blocked', 'not-run', 'failed'];
  const secondGroup = { groupId: 'second', attempt: 2 };
  json(secondFile, { ...a, ...secondGroup, outputDir: secondOutput, scenarios: rows });
  json(secondResultPath, { ...r, ...secondGroup, artifacts: { report: 'REPORT.md', masking: null },
    scenarios: rows.map((row, i) => ({ ...r.scenarios[0], ...row, status: statuses[i], reason: 'Needs follow-up', evidence: [] })) });
  json(path.join(secondOutput, 'verification.json'), { rounds: [{ ...round,
    scenarios: [{ path: rows[0].feature, ids: rows.map(row => row.id), role: 'regression' }],
    result: { passed: 0, failed: 1, blocked: 1, notRun: 1 } }] });
  fs.writeFileSync(path.join(secondOutput, 'REPORT.md'), 'Observed failures');
  const limited = runParallelCommand(t,parallelSummary,['--output-dir',path.join(temp,'paged'),
    '--assignment',assignment,'--assignment',secondFile,'--limit','1']);
  assert.equal(limited.status,0,limited.stderr);
  const receipt = JSON.parse(limited.stdout);
  assert.equal(receipt.omitted,3);
  assert.equal(receipt.sha256,createHash('sha256').update(fs.readFileSync(receipt.summaryPath)).digest('hex'));
  const read = (...opts) => runParallelCommand(t,parallelSummary,['--read-summary',receipt.summaryPath,'--sha256',receipt.sha256,...opts]);
  for (const status of ['blocked','not-run','failed']) {
    const result = read('--status',status,'--limit','1');
    assert.equal(result.status,0,result.stderr);
    const page = JSON.parse(result.stdout);
    assert.deepEqual(page.counts,receipt.counts);
    assert.equal(page.nonPassing[0].items[0].status,status);
  }
  assert.equal(read('--status','passed').status,2);
  assert.equal(read('--status','blocked','--offset','1').status,2);
  assert.equal(JSON.parse(read('--status','failed','--offset','1').stdout).nonPassing[0].groupId,'second');
  run('capped-brief', 0, ['--brief', '--assignment', secondFile], { briefFields: {
    nonPassing: [failedGroup, { groupId: 'second', result: secondResultPath,
      items: [{ ...rows[0], status: 'blocked' }, { ...rows[1], status: 'not-run' }] }],
    omitted: 1,
  } });
  run('all-non-passing', 0, ['--all-non-passing', '--assignment', secondFile], { briefFields: {
    nonPassing: [failedGroup, { groupId: 'second', result: secondResultPath,
      items: rows.map((row, i) => ({ ...row, status: statuses[i] })) }],
  } });
  const stdout = [], stderr = [];
  t.mock.method(console, 'log', line => stdout.push(line));
  t.mock.method(console, 'error', line => stderr.push(line));
  const rejections = [
    ['interrupted', { result: { taskStatus: 'interrupted' } }, /Task incomplete/],
    ['stale-attempt', { result: { attempt: a.attempt + 1 } }, /identity mismatch: attempt/],
    ['wrong-version', { result: { execution: { ...r.execution, serviceVersion: 'old-build' } } }, /Actual version differs/],
    ['invalid-status', { result: { scenarios: [{ ...r.scenarios[0], status: 'green' }] } }, /Invalid result schema/],
    ['duplicate-scenario', { result: { scenarios: [...r.scenarios, r.scenarios[0]] } }, /Duplicate result scenario/],
    ['outside-evidence', { result: { scenarios: [{ ...r.scenarios[0], evidence: ['../outside.json'] }] } }, /Artifact escapes outputDir/],
    ['missing-evidence', { result: { scenarios: [{ ...r.scenarios[0], evidence: ['missing.json'] }] } }, /Missing artifact/],
    ['dirty-version', { round: { dirtyPaths: ['src/login.cs'] } }, /Dirty version/],
    ['missing-dirty-paths', { round: { dirtyPaths: undefined } }, /Incomplete verification round structure/],
    ['wrong-count', { round: { result: { ...round.result, passed: 2 } } }, /Verification count mismatch/],
  ];
  const assignments = rejections.map(([groupId, overrides], index) => {
    const id = 'SS-' + (20 + index);
    const caseDir = path.join(group, 'coordination', groupId);
    const file = path.join(caseDir, 'assignment.json');
    const verification = { ...r.verification, path: 'verification-' + groupId + '.json' };
    const result = { ...r, ...overrides.result, groupId, verification };
    fs.mkdirSync(caseDir);
    json(file, { ...a, groupId, scenarios: [{ ...scenario, id }] });
    json(path.join(caseDir, 'result.json'), { ...result, scenarios: result.scenarios.map(row => ({ ...row, id })) });
    json(path.join(group, verification.path), { rounds: [{
      ...round, ...overrides.round, scenarios: [{ ...round.scenarios[0], ids: [id] }],
    }] });
    return file;
  });
  const rejectedDir = path.join(temp, 'rejected');
  const code = parallelSummary(['--output-dir', rejectedDir, ...assignments.flatMap(file => ['--assignment', file])]);
  assert.equal(code, 1, stderr.join('\n'));
  assert.deepEqual(stderr, []);
  const rejected = JSON.parse(fs.readFileSync(path.join(rejectedDir, 'summary.json'), 'utf8'));
  assert.equal(stdout.length, 1);
  assert.deepEqual(JSON.parse(stdout.pop()), rejected);
  assert.equal(rejected.eligibleForReview, false);
  assert.deepEqual(rejected.groups.map(group => group.groupId), rejections.map(([name]) => name));
  for (const [name, , reason] of rejections) {
    const firstIssue = rejected.issues.find(issue => issue.startsWith(name + ': '));
    assert.match(firstIssue ?? '', reason, name);
  }
  json(roundFile, { rounds: [round] });
  fs.unlinkSync(resultPath);
  const missing = run('missing-result', 1, ['--brief']);
  assert.equal(missing.counts['not-run'], 1);
  assert.ok(missing.issues.length > 1);
  json(resultPath, r);
  const nonexistent = '1'.repeat(head.length);
  json(assignment, { ...a, target: { ...a.target, head: nonexistent } });
  json(roundFile, { rounds: [{ ...round, head: nonexistent }] });
  const unknown = summarize([assignment], path.join(temp, 'nonexistent-revision'));
  assert.equal(unknown.eligibleForReview, false);
  assert.ok(unknown.issues.length);
  json(assignment, a);
  json(roundFile, { rounds: [round] });
  run('valid', 2, ['--brief']);
  const duplicate = summarize([assignment, assignment], path.join(temp, 'duplicate'));
  assert.equal(duplicate.eligibleForReview, false);
  assert.equal(duplicate.counts.passed, 1);
  const secondCoord = path.join(group, 'coordination/second');
  fs.mkdirSync(secondCoord);
  const otherAssignment = structuredClone(a);
  otherAssignment.groupId = 'other-team';
  otherAssignment.target.repo = group;
  json(path.join(secondCoord, 'assignment.json'), otherAssignment);
  json(path.join(secondCoord, 'result.json'), { ...r, groupId: 'other-team' });
  const aliased = summarize([assignment, path.join(secondCoord, 'assignment.json')], path.join(temp, 'shared-checkout'));
  assert.equal(aliased.eligibleForReview, false);
  assert.equal(aliased.counts.passed, 1);
  assert.match(aliased.issues.join('\n'), /Repeated cross-group/);
  const linked = path.join(temp, 'linked checkout 中文');
  git('worktree', 'add', '--quiet', '--detach', linked, head);
  const subdir = path.join(linked, 'nested');
  fs.mkdirSync(subdir);
  Object.assign(otherAssignment.target, { repo: subdir, workDir: linked });
  const secondRound = structuredClone(round);
  secondRound.repo.name = path.basename(linked);
  secondRound.repo.url = 'https://example.invalid/linked-only.git';
  git('config', 'extensions.worktreeConfig', 'true');
  git('-C', linked, 'config', '--worktree', 'remote.origin.url', secondRound.repo.url);
  const secondResult = structuredClone(r);
  secondResult.groupId = otherAssignment.groupId;
  secondResult.verification.path = 'linked-verification.json';
  function summarizePair(name, code, trace) {
    json(path.join(group, secondResult.verification.path), { rounds: [secondRound] });
    json(path.join(secondCoord, 'assignment.json'), otherAssignment);
    json(path.join(secondCoord, 'result.json'), secondResult);
    return run(name, code, ['--assignment', path.join(secondCoord, 'assignment.json')], { trace });
  }
  const repeated = summarizePair('linked-duplicate', 1);
  assert.deepEqual(repeated.issues, ['Repeated cross-group scenario requires manual review: ' + scenario.feature + '|' + scenario.id]);
  assert.equal(repeated.counts.passed, 1);
  const secondId = 'SS-14';
  otherAssignment.scenarios[0].id = secondId;
  secondRound.scenarios[0].ids = [secondId];
  secondResult.scenarios[0].id = secondId;
  const trace = path.join(temp, 'linked-trace.ndjson');
  const independent = summarizePair('linked-distinct', 0, trace);
  assert.equal(independent.eligibleForReview, true);
  assert.equal(independent.counts.passed, 2);
  assert.deepEqual(independent.groups.map(g => g.version.repo.name), [path.basename(temp), path.basename(linked)]);
  assert.deepEqual(independent.groups.map(g => g.version.repo.url), ['', secondRound.repo.url]);
  const cleanUrl = secondRound.repo.url;
  secondRound.repo.url += '?token=fixture';
  const sensitive = summarizePair('linked-unsafe', 1);
  assert.match(sensitive.issues.join('\n'), /sensitive repository URL/);
  assert.doesNotMatch(JSON.stringify(sensitive), /token=fixture/);
  secondRound.repo.url = cleanUrl;
  const discovery = fs.readFileSync(trace, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line))
    .filter(event => event.event === 'start' && event.argv.includes('--git-common-dir'));
  assert.equal(discovery.length, 2);
  assert.ok(discovery.every(event => event.argv.includes('--show-toplevel')), 'discover both paths in one Git process per checkout');
  if (process.platform !== 'win32') {
    const multiline = path.join(temp, 'linked\ncheckout');
    git('worktree', 'move', linked, multiline);
    Object.assign(otherAssignment.target, { repo: multiline, workDir: multiline });
    secondRound.repo.name = path.basename(multiline);
    assert.equal(summarizePair('linked-newline', 0).counts.passed, 2);
  }
  const checkRound = name => {
    const summary = summarize([assignment], path.join(temp, name));
    assert.equal(summary.eligibleForReview, false, name);
    assert.equal(summary.counts['not-run'], 1, name);
    return summary.issues.join('\n');
  };
  const verificationPath = path.join(group, 'verification.json');
  json(verificationPath, { rounds: { 0: round } });
  assert.match(checkRound('invalid-rounds'), /Invalid verification roundIndex/);
  round.scenarios[0].blob = null;
  json(verificationPath, { rounds: [round] });
  checkRound('uncommitted-scenario');
  delete round.scenarios[0].blob;
  if (process.platform !== 'win32') {
    round.scenarios[0].path = scenario.feature.toUpperCase();
    json(verificationPath, { rounds: [round] });
    checkRound('case-mismatch');
    round.scenarios[0].path = scenario.feature;
  }
  json(verificationPath, { rounds: [round] });
  fs.appendFileSync(path.join(evidence, '圖片.png'), 'changed');
  const stale = run('stale', 1);
  assert.equal(stale.counts['not-run'], 1);
  assert.match(stale.issues.join('\n'), /Invalid image masking/);
  run('group/summary', 2);
  assert.ok(!fs.existsSync(path.join(group, 'summary')));
  r.taskStatus = 'blocked';
  r.blockers = [{ reason: 'Missing account', scenarioIds: [scenario.id], resolution: null }];
  r.verification = null;
  Object.assign(r.scenarios[0], { status: 'blocked', reason: 'Missing account', evidence: [] });
  json(path.join(coord, 'result.json'), r);
  assert.equal(run('blocked', 1).counts.blocked, 1);
});

test('shared checkout queries stay bounded and a concurrent remote change prevents adoption', t => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-summary-git-'));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const temp = path.join(fixture, 'repo');
  const workDirAlias = path.join(fixture, 'workdir');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.mkdirSync(temp);
  fs.symlinkSync(temp, workDirAlias, linkType);
  const git = (...args) => execFileSync('git', ['-C', temp, ...args], { encoding: 'utf8' }).trim();
  copyEmptyGitDir(temp);
  git('-c', 'user.name=Fixture', '-c', 'user.email=bdd@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'fixture');
  const head = git('rev-parse', 'HEAD');
  const url = 'https://example.invalid/fixture.git';
  git('remote', 'add', 'origin', url);
  const [assignment, result] = ['assignment', 'result'].map(contractExample);
  const write = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
  const files = ['A', 'B', 'C', 'D'].map((groupId, index) => {
    const outputDir = path.join(temp, groupId);
    fs.mkdirSync(outputDir);
    const id = 'SS-' + (10 + index);
    const scenario = { ...assignment.scenarios[0], id };
    const file = path.join(outputDir, 'assignment.json');
    write(file, { ...assignment, outputDir, groupId, target: { ...assignment.target, repo: temp, workDir: workDirAlias, head }, scenarios: [scenario] });
    write(path.join(outputDir, 'result.json'), { ...result, groupId,
      scenarios: [{ ...result.scenarios[0], id, evidence: ['REPORT.md#result'] }], artifacts: { report: 'REPORT.md', masking: null } });
    write(path.join(outputDir, 'verification.json'), { rounds: [{
      head, repo: { name: path.basename(temp), url }, dirtyPaths: [],
      scenarios: [{ path: scenario.feature, ids: [id], role: scenario.kind }],
      result: { passed: 1, failed: 0, blocked: 0, notRun: 0 },
    }] });
    fs.writeFileSync(path.join(outputDir, 'REPORT.md'), '## Result\nPassed');
    return file;
  });
  const destination = path.join(temp, 'summary');
  const trace = path.join(temp, 'trace.ndjson');
  function tracedSummary(assignments, code, output) {
    fs.writeFileSync(trace, '');
    const run = spawnSync(process.execPath, [cli, 'parallel-summary', '--output-dir', output,
      ...assignments.flatMap(file => ['--assignment', file])], { encoding: 'utf8', env: {
        ...process.env, GIT_TRACE2_EVENT: trace, GIT_CONFIG_GLOBAL: path.join(temp, 'empty.gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
      } });
    assert.equal(run.status, code, run.stderr || run.stdout);
    assert.equal(JSON.parse(run.stdout).counts.passed, assignments.length);
    return fs.readFileSync(trace, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line))
      .filter(event => event.event === 'start').map(event => event.argv);
  }
  const commands = tracedSummary(files, 0, destination);
  const calls = arg => commands.filter(argv => argv.includes(arg)).length;
  const commitReads = commands.filter(argv => argv.includes(head + '^{commit}'));
  assert.equal(commitReads.length, 2, 'resolve the shared commit once per pass');
  assert.ok(commitReads.every(argv => argv.includes('--show-toplevel')), 'resolve checkout and commit together');
  assert.equal(calls('--show-scope'), 2, 'read the shared repo identity once per pass');
  assert.equal(calls('remote'), 0, 'ordinary fetch URLs need no separate remote lookup');
  assert.equal(calls('--show-toplevel'), 2, 'discover root, shared metadata and commit in the first probe, then recheck');
  assert.ok(commitReads[0].includes('--git-common-dir'));

  // A and B share the root across two commits; B and C share a commit across two workDirs.
  // Both shared facts must be read again after processing the groups' evidence.
  git('-c', 'user.name=Fixture', '-c', 'user.email=bdd@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'second');
  const second = git('rev-parse', 'HEAD');
  const originals = new Map();
  for (const [i, workDir] of [[1, workDirAlias], [2, path.dirname(files[2])]]) {
    const roundFile = path.join(path.dirname(files[i]), 'verification.json');
    originals.set(files[i], fs.readFileSync(files[i]));
    originals.set(roundFile, fs.readFileSync(roundFile));
    const assigned = JSON.parse(originals.get(files[i])), recorded = JSON.parse(originals.get(roundFile));
    Object.assign(assigned.target, { head: second, workDir });
    recorded.rounds[0].head = second;
    write(files[i], assigned);
    write(roundFile, recorded);
  }
  const mixedTrace = tracedSummary(files.slice(0, 3), 1, path.join(temp, 'mixed-summary'));
  for (const sha of [head, second]) {
    assert.equal(mixedTrace.filter(argv => argv.includes('--show-toplevel') && argv.includes(sha + '^{commit}')).length, 2);
  }
  for (const [file, bytes] of originals) fs.writeFileSync(file, bytes);

  const independent = path.join(temp, 'independent');
  fs.mkdirSync(independent);
  git('-C', independent, 'init', '-q', '--template=');
  git('-C', independent, '-c', 'user.name=Fixture', '-c', 'user.email=bdd@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'independent');
  git('-C', independent, 'remote', 'add', 'origin', url);
  const independentHead = git('-C', independent, 'rev-parse', 'HEAD');
  const independentAssignment = JSON.parse(fs.readFileSync(files[1], 'utf8'));
  Object.assign(independentAssignment.target, { repo: independent, workDir: independent, head: independentHead });
  write(files[1], independentAssignment);
  const independentRecord = path.join(temp, 'B', 'verification.json');
  const independentRound = JSON.parse(fs.readFileSync(independentRecord, 'utf8'));
  independentRound.rounds[0].repo.name = path.basename(independent);
  independentRound.rounds[0].head = independentHead;
  write(independentRecord, independentRound);

  const originalRead = fs.readFileSync;
  const lastRound = path.join(temp, 'D', 'verification.json');
  let moved = false;
  const read = t.mock.method(fs, 'readFileSync', function(file, ...args) {
    if (file === lastRound && !moved) {
      moved = true;
      git('remote', 'set-url', 'origin', url + '-moved');
      fs.unlinkSync(workDirAlias);
      fs.symlinkSync(independent, workDirAlias, linkType);
    }
    return originalRead.call(this, file, ...args);
  });
  const changed = summarize(files, destination);
  read.mock.restore();
  assert.equal(changed.eligibleForReview, false);
  assert.ok(changed.issues.some(issue => /repo changed during summary.*workDir/i.test(issue)));
  assert.ok(changed.issues.some(issue => /repo changed during summary.*repo identity/i.test(issue)));
  assert.deepEqual(changed.scenarios.map(s => s.status), ['not-run', 'passed', 'not-run', 'not-run']);
  assert.deepEqual(changed.counts, { passed: 1, failed: 0, blocked: 0, 'not-run': 3 });
  fs.unlinkSync(workDirAlias);
  fs.symlinkSync(temp, workDirAlias, linkType);
  const next = summarize(files, destination);
  assert.deepEqual(next.counts, changed.counts);
  assert.ok(!next.issues.some(issue => /repo changed during summary/i.test(issue)));
  assert.match(next.issues.join('\n'), /Verification repo differs/);

  git('remote', 'set-url', 'origin', url);
  const otherDir = JSON.parse(fs.readFileSync(files[2], 'utf8'));
  otherDir.target.workDir = path.join(temp, 'missing-directory');
  write(files[2], otherDir);
  const otherHead = JSON.parse(fs.readFileSync(files[3], 'utf8'));
  otherHead.target.head = '1'.repeat(head.length);
  write(files[3], otherHead);
  const otherRound = JSON.parse(fs.readFileSync(lastRound, 'utf8'));
  otherRound.rounds[0].head = otherHead.target.head;
  write(lastRound, otherRound);
  const mixed = summarize(files, destination);
  assert.deepEqual(mixed.counts, { passed: 2, failed: 0, blocked: 0, 'not-run': 2 });
  assert.ok(mixed.issues.includes('C: Assignment workDir differs from repo'));
  assert.ok(mixed.issues.includes('D: Recorded HEAD is not an existing full commit SHA'));
});

test('separate existing summary directories resolve directly without metadata probes', t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-summary-direct-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const group = path.join(temp, 'group'), destination = path.join(temp, 'summary');
  fs.mkdirSync(group);
  fs.mkdirSync(destination);
  const stat = t.mock.method(fs, 'lstatSync');
  checkSeparateDirectories(group, destination);
  assert.equal(stat.mock.callCount(), 0);
  assert.throws(() => checkSeparateDirectories(group, path.join(group, 'missing', 'report')), /separate from group/);
});

test('summary destination cannot alias group output through a directory link', t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-summary-link-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const group = path.join(temp, 'group');
  const link = path.join(temp, 'link');
  fs.mkdirSync(group);
  try { fs.symlinkSync(group, link, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) {
    if (error.code === 'EPERM') return t.skip('Environment cannot create directory links');
    throw error;
  }
  assert.throws(() => checkSeparateDirectories(group, path.join(link, 'nested', 'summary')), /separate from group/);
});

test('approved assignments account for the entire plan even when the caller omits a group', t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-approved-summary-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const repo = path.join(temp, 'checkout');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  copyEmptyGitDir(repo);
  fs.writeFileSync(path.join(repo, 'list.feature'), '@AA-01\nScenario: First\n@BB-01\nScenario: Second\n');
  git('add', 'list.feature');
  git('-c', 'user.name=Fixture', '-c', 'user.email=bdd@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'fixture');
  const head = git('rev-parse', 'HEAD');
  const [baseAssignment, baseResult] = ['assignment', 'result'].map(contractExample);
  const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
  const planFile = path.join(temp, 'approved.json');
  const plan = {
    contractVersion: 3, scope: 'non-batch', runId: 'approved-run',
    groups: ['A', 'B'].map(groupId => ({
      groupId, repo, revision: { head, dirtySha256: null }, scenarios: [{
        feature: 'list.feature', id: groupId.repeat(2) + '-01', kind: 'changed',
        assertions: [{ requirement: 'List items', action: 'Load the list', expected: 'One item', method: 'API', evidence: 'Response body' }],
      }],
    })),
  };
  write(planFile, plan);
  function templateAssignment(file) {
    const run = runParallelCommand(t, parallelPlan, ['--plan', planFile, '--template', file]);
    assert.equal(run.status, 0, run.stderr || run.stdout);
    return JSON.parse(run.stdout);
  }
  const files = plan.groups.map(group => {
    const outputDir = path.join(temp, group.groupId);
    const coord = path.join(outputDir, 'coordination', 'attempt-1');
    fs.mkdirSync(coord, { recursive: true });
    const template = { ...baseAssignment, runId: plan.runId, groupId: group.groupId, outputDir,
      target: { ...baseAssignment.target, repo, workDir: repo, head }, resources: [] };
    delete template.scenarios;
    const templateFile = path.join(coord, 'template.json');
    write(templateFile, template);
    const assignment = templateAssignment(templateFile);
    const file = path.join(coord, 'assignment.json');
    write(file, assignment);
    const [{ feature, id, kind }] = assignment.scenarios;
    write(path.join(coord, 'result.json'), { ...baseResult, runId: plan.runId, groupId: group.groupId, approvedPlanSha256: assignment.approvedPlan.sha256,
      scenarios: [{ ...baseResult.scenarios[0], feature, id, kind, evidence: ['REPORT.md#result'] }],
      artifacts: { report: 'REPORT.md', masking: null }, resourceStates: [] });
    write(path.join(outputDir, 'verification.json'), { rounds: [{
      repo: { name: path.basename(repo), url: '' }, head, dirtyPaths: [], revision: group.revision,
      scenarios: [{ path: feature, ids: [id], role: kind }], result: { passed: 1, failed: 0, blocked: 0, notRun: 0 },
    }] });
    fs.writeFileSync(path.join(outputDir, 'REPORT.md'), '## Result\nOne item');
    return file;
  });
  function summary(name, code, inputs, ...options) {
    const args = ['--output-dir', path.join(temp, name), ...inputs.flatMap(file => ['--assignment', file]), ...options];
    const run = ['both', 'implicit'].includes(name)
      ? spawnSync(process.execPath, [cli, 'parallel-summary', ...args], { encoding: 'utf8' })
      : runParallelCommand(t, parallelSummary, args);
    assert.equal(run.status, code, run.stderr || run.stdout);
    const output = JSON.parse(run.stdout);
    if (name === 'implicit') assert.deepEqual(output, JSON.parse(fs.readFileSync(path.join(temp, name, 'summary.json'))));
    return output;
  }
  const complete = summary('both', 0, files);
  assert.equal(complete.eligibleForReview, true);
  assert.equal(complete.counts.passed, 2);
  assert.equal(complete.approvedPlan.sha256, createHash('sha256').update(fs.readFileSync(planFile)).digest('hex'));
  const open = fs.openSync;
  const switchPlan = t.mock.method(fs, 'openSync', function (file, ...args) {
    const fd = open.call(this, file, ...args);
    if (file === path.join(temp, 'B', 'REPORT.md')) fs.appendFileSync(planFile, '\n');
    return fd;
  });
  try {
    const destination = path.join(temp, 'changed-plan');
    const out = runParallelCommand(t, parallelSummary, ['--plan', planFile, '--output-dir', destination,
      ...files.flatMap(file => ['--assignment', file])]);
    assert.equal(out.status, 2);
    assert.match(out.stderr, /changed before publication/);
    assert.equal(fs.existsSync(destination), false);
  } finally {
    switchPlan.mock.restore();
    write(planFile, plan);
  }
  for (const [mode, options] of [['implicit', []], ['explicit', ['--plan', planFile]]]) {
    const incomplete = summary(mode, 1, [files[0]], ...options);
    assert.equal(incomplete.eligibleForReview, false);
    assert.deepEqual(incomplete.counts, { passed: 1, failed: 0, blocked: 0, 'not-run': 1 });
    assert.match(incomplete.issues.join('\n'), /\bB\b/);
    assert.deepEqual(incomplete.scenarios.map(s => [s.groupId, s.id, s.status]), [['A', 'AA-01', 'passed'], ['B', 'BB-01', 'not-run']]);
  }
  const missing = summary('none', 1, [], '--plan', planFile, '--brief');
  assert.equal(missing.counts['not-run'], 2);
  assert.match(missing.firstIssue, /Missing approved group/);
  assert.equal(missing.nonPassing, undefined);

  function rejectedSummary(name, inputs) {
    const rejected = summarize(inputs, path.join(temp, name));
    assert.ok(rejected.issues.length, name);
    return rejected;
  }

  const original = JSON.parse(fs.readFileSync(files[0], 'utf8'));
  const extraDir = path.join(temp, 'A', 'coordination', 'extra');
  fs.mkdirSync(extraDir);
  const extra = path.join(extraDir, 'assignment.json');
  for (const [name, variant, passed] of [
    ['unexpected', { groupId: 'X' }, 2],
    ['duplicate-attempt', { attempt: 2 }, 1],
  ]) {
    write(extra, { ...original, ...variant });
    for (const [order, inputs] of [['first', [extra, ...files]], ['last', [...files, extra]]]) {
      const conflict = rejectedSummary(name + '-' + order, inputs);
      assert.equal(conflict.eligibleForReview, false);
      assert.equal(conflict.counts.passed, passed);
      assert.equal(conflict.counts['not-run'], 2 - passed);
    }
  }
  const liveScope = original.scenarios[0];
  for (const [name, changedScope] of [
    ['different-kind', { ...liveScope, kind: 'regression' }],
    ['different-assertions', { ...liveScope, assertions: [{ ...liveScope.assertions[0], expected: 'Two items' }] }],
  ]) {
    write(files[0], { ...original, scenarios: [changedScope] });
    const mismatch = rejectedSummary(name, files);
    assert.equal(mismatch.eligibleForReview, false);
    assert.deepEqual(mismatch.scenarios.map(s => s.status), ['not-run', 'passed']);
  }
  const legacy = structuredClone(original);
  delete legacy.approvedPlan;
  delete legacy.scenarios[0].assertions;
  write(files[0], legacy);
  const mixed = rejectedSummary('mixed', files);
  assert.equal(mixed.eligibleForReview, false);
  assert.equal(mixed.counts['not-run'], 1);

  write(files[0], original);
  fs.appendFileSync(planFile, '\n');
  const changed = rejectedSummary('changed-plan', files);
  assert.equal(changed.eligibleForReview, false);
  assert.equal(changed.counts['not-run'], 2);
  plan.groups[0].scenarios[0].assertions[0].expected = 'Two items';
  write(planFile, plan);
  for (const file of files) {
    const template = path.join(path.dirname(file), 'template.json');
    write(file, templateAssignment(template));
  }
  const stale = rejectedSummary('old-results', files);
  assert.equal(stale.eligibleForReview, false);
  assert.equal(stale.counts['not-run'], 2);
  assert.match(stale.issues.join('\n'), /Result approved plan digest/);
});

test('summary batches historical Features and isolates missing paths, IDs, invalid encodings and mismatched blobs', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-summary-history-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'checkout');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  copyEmptyGitDir(repo);
  const features = ['one.feature', '中文 two.feature', 'three.feature', 'absent.feature', 'bad-encoding.feature'];
  const ids = ['AA-01', 'AA-02', 'AA-03', 'AA-04', 'AA-05'];
  for (const [i, feature] of features.slice(0, 3).entries()) {
    fs.writeFileSync(path.join(repo, feature), '@' + ids[i] + '\nScenario: At the tested revision\n');
  }
  fs.writeFileSync(path.join(repo, 'bad-encoding.feature'), Buffer.concat([Buffer.from('@AA-01\nScenario: '), Buffer.from([0xff])]));
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'features');
  const head = git('rev-parse', 'HEAD');
  const firstBlob = git('rev-parse', head + ':' + features[0]);
  // The working tree has the missing ID/path. Only committed contents may satisfy this plan.
  fs.writeFileSync(path.join(repo, features[2]), '@AA-99\nScenario: New ID');
  fs.writeFileSync(path.join(repo, features[3]), '@AA-04\nScenario: New file');
  const [template, result] = ['assignment', 'result'].map(contractExample);
  const revision = { head, dirtySha256: null };
  const groups = features.map((feature, i) => ({
    groupId: 'team-' + i, revision, repo, scenarios: [{ feature, id: i === 2 ? 'AA-99' : ids[i], kind: 'changed',
      assertions: [{ requirement: 'Read', action: 'Read list', expected: 'Item', method: 'API', evidence: 'Report' }] }],
  }));
  const plan = { contractVersion: 3, scope: 'non-batch', runId: template.runId, groups };
  const write = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
  const planFile = path.join(root, 'approved.json');
  write(planFile, plan);
  const sha256 = createHash('sha256').update(fs.readFileSync(planFile)).digest('hex');
  const files = groups.map(({ groupId, scenarios }) => {
    const [{ feature, id, kind }] = scenarios;
    const dir = path.join(root, groupId);
    fs.mkdirSync(dir);
    const file = path.join(dir, 'assignment.json');
    write(file, { ...template, groupId, outputDir: dir, target: { ...template.target, repo, workDir: repo, head },
      scenarios, approvedPlan: { path: planFile, sha256 } });
    write(path.join(dir, 'result.json'), { ...result, groupId, approvedPlanSha256: sha256,
      scenarios: [{ ...result.scenarios[0], feature, id, kind, evidence: ['REPORT.md'] }], artifacts: { report: 'REPORT.md', masking: null } });
    write(path.join(dir, 'verification.json'), { rounds: [{ revision, head, repo: { name: 'checkout', url: '' }, dirtyPaths: [],
      scenarios: [{ path: feature, ids: [id], role: kind, blob: feature === features[0] ? firstBlob : undefined }],
      result: { passed: 1, failed: 0, blocked: 0, notRun: 0 } }] });
    fs.writeFileSync(path.join(dir, 'REPORT.md'), 'Checked list');
    return file;
  });
  const trace = path.join(root, 'trace');
  const run = runParallelCommand(t, parallelSummary, ['--output-dir', path.join(root, 'out'),
    ...files.flatMap(f => ['--assignment', f])], trace);
  assert.equal(run.status, 1, run.stderr || run.stdout);
  const summary = JSON.parse(run.stdout);
  assert.deepEqual(summary.scenarios.map(s => s.status), ['passed', 'passed', 'not-run', 'not-run', 'not-run']);
  assert.ok(summary.issues.some(issue => issue.includes('AA-99')));
  assert.ok(summary.issues.some(issue => issue.includes('absent.feature')));
  assert.ok(summary.issues.some(issue => issue.startsWith('team-4: Invalid UTF-8 in Feature')));
  const calls = fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(event => event.event === 'start' && event.argv.includes('cat-file'));
  assert.equal(calls.filter(event => event.argv.includes('--batch')).length, 1);
  assert.equal(calls.length, 1, 'a malformed blob or an absent path must not trigger individual content queries');

  // An older result can spell a valid revision:path with ./ even though it
  // differs from the approved assignment. Git still resolves the original name.
  const firstDir = path.dirname(files[0]);
  const resultFile = path.join(firstDir, 'result.json');
  const verificationFile = path.join(firstDir, 'verification.json');
  const savedResult = JSON.parse(fs.readFileSync(resultFile)), savedRound = JSON.parse(fs.readFileSync(verificationFile));
  const changedRound = structuredClone(savedRound);
  changedRound.rounds[0].result.passed = 2;
  write(verificationFile, changedRound);
  const countTrace = path.join(root, 'count-trace');
  const beforeEvidence = t.mock.method(fs, 'openSync');
  try {
    const invalid = runParallelCommand(t, parallelSummary, ['--output-dir', path.join(root, 'wrong-count'),
      '--assignment', files[0]], countTrace);
    assert.equal(invalid.status, 1, invalid.stderr || invalid.stdout);
    assert.match(JSON.parse(invalid.stdout).issues.join('\n'), /Verification count mismatch: passed/);
    assert.equal(beforeEvidence.mock.calls.some(call => call.arguments[0] === path.join(firstDir, 'REPORT.md')), false);
    const commands = fs.readFileSync(countTrace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      .filter(event => event.event === 'start').map(event => event.argv);
    assert.equal(commands.some(args => args.includes('cat-file') || args.includes('ls-tree')), false);
  } finally {
    beforeEvidence.mock.restore();
  }
  changedRound.rounds[0].result.passed = 1;
  changedRound.rounds[0].scenarios[0].blob = git('rev-parse', head + ':' + features[1]);
  write(verificationFile, changedRound);
  const wrongBlob = summarize(files.slice(0, 2), path.join(root, 'wrong-blob'));
  assert.deepEqual(wrongBlob.scenarios.slice(0, 2).map(s => s.status), ['not-run', 'passed']);
  assert.ok(wrongBlob.issues.some(issue => issue.startsWith('team-0: Recorded Feature blob differs')));
  changedRound.rounds[0].scenarios[0].blob = firstBlob.toUpperCase();
  changedRound.rounds[0].repo.url = '.git';
  write(verificationFile, changedRound);
  assert.ok(summarize([files[0]], path.join(root, 'absent-remote')).issues.includes('team-0: Verification repo differs from assignment'));
  git('remote', 'add', 'origin', 'https://EXAMPLE.invalid/Team/repo.git');
  changedRound.rounds[0].repo.url = 'https://example.invalid/Team/repo';
  write(verificationFile, changedRound);
  assert.equal(summarize([files[0]], path.join(root, 'equivalent-remote')).scenarios[0].status, 'passed');
  changedRound.rounds[0].repo.url = 'https://example.invalid/team/repo';
  write(verificationFile, changedRound);
  assert.ok(summarize([files[0]], path.join(root, 'different-remote')).issues.includes('team-0: Verification repo differs from assignment'));
  git('remote', 'remove', 'origin');
  const legacyName = './' + features[0];
  const legacyResult = structuredClone(savedResult), legacyRound = structuredClone(savedRound);
  legacyResult.scenarios[0].feature = legacyRound.rounds[0].scenarios[0].path = legacyName;
  write(resultFile, legacyResult);
  write(verificationFile, legacyRound);
  const legacy = summarize(files, path.join(root, 'legacy-spelling'));
  assert.ok(legacy.issues.includes('Unexpected result scenario: ' + legacyName + '|' + ids[0]));
  assert.ok(!legacy.issues.some(issue => issue.startsWith('team-0:')), legacy.issues.join('\n'));
  legacyResult.scenarios[0].feature = legacyRound.rounds[0].scenarios[0].path = 'bad-encoding.feature';
  delete legacyRound.rounds[0].scenarios[0].blob;
  write(resultFile, legacyResult);
  write(verificationFile, legacyRound);
  const damaged = summarize(files, path.join(root, 'invalid-historical-encoding'));
  assert.ok(damaged.issues.some(issue => issue.startsWith('team-0: Invalid UTF-8 in Feature')));
  write(resultFile, savedResult);
  write(verificationFile, savedRound);

  fs.unlinkSync(path.join(root, 'team-1', 'result.json'));
  const staleFile = path.join(root, 'team-2', 'verification.json');
  const stale = JSON.parse(fs.readFileSync(staleFile));
  stale.rounds[0].repo.name = 'other-checkout';
  write(staleFile, stale);
  const blockedFile = path.join(root, 'team-3', 'result.json');
  const blocked = JSON.parse(fs.readFileSync(blockedFile));
  blocked.taskStatus = 'blocked';
  blocked.verification = null;
  blocked.blockers = [{ reason: 'no account', scenarioIds: [ids[3]], resolution: null }];
  Object.assign(blocked.scenarios[0], { status: 'blocked', reason: 'no account', evidence: [] });
  write(blockedFile, blocked);
  const partialTrace = path.join(root, 'partial-trace');
  const partial = runParallelCommand(t, parallelSummary, ['--output-dir', path.join(root, 'partial'),
    ...files.slice(0, 4).flatMap(f => ['--assignment', f])], partialTrace);
  assert.equal(partial.status, 1, partial.stderr);
  const detail = JSON.parse(partial.stdout);
  assert.deepEqual(detail.scenarios.map(s => s.status), ['passed', 'not-run', 'not-run', 'blocked', 'not-run']);
  assert.deepEqual(detail.issues.map(s => s.split(':')[0]), ['Missing approved group', 'team-1', 'Missing or unacceptable scenario result',
    'team-2', 'Missing or unacceptable scenario result', 'team-3', 'team-3']);
  const reads = fs.readFileSync(partialTrace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(event => event.event === 'start' && event.argv.includes('cat-file')).map(event => event.argv);
  assert.equal(reads.length, 1);
  assert.ok(reads[0].includes(head + ':' + features[0]), 'only the completed, version-matched submission needs a historical Feature');

  stale.rounds[0].repo.name = 'checkout';
  write(staleFile, stale);
  const invalidFile = path.join(root, 'team-2', 'result.json');
  const invalid = JSON.parse(fs.readFileSync(invalidFile));
  const proof = path.join(root, 'team-2', 'proof.md');
  fs.writeFileSync(proof, '## Observation\nActual evidence');
  invalid.scenarios[0].evidence = ['proof.md#observation', 'missing-evidence.txt'];
  write(invalidFile, invalid);
  let evidenceReads = 0;
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', function(file, ...args) {
    if (file === proof) evidenceReads++;
    return open.call(this, file, ...args);
  });
  const mixed = summarize(files, path.join(root, 'mixed'));
  assert.match(mixed.issues.find(message => message.startsWith('team-2:')), /找不到指定編號：AA-99/);
  assert.equal(evidenceReads, 0, 'a missing historical ID must stop the group before evidence contents are read');
});

test('editable paths retain PowerShell string wildcard and literal rules', t => {
  checkModifiedPaths(['src/a/b.js', 'file3.txt', 'f*.js'], ['src/*.js', 'file[0-9].txt', 'f\x60*.js']);
  assert.throws(() => checkModifiedPaths(['filex.txt'], ['file[0-9].txt']), /Unauthorized/);
  assert.throws(() => checkModifiedPaths(['src/../outside'], ['*']), /Unsafe/);
  const grants = Array.from({ length: 64 }, (_, i) => 'src/item-' + i);
  grants.push('src/*.js', 'case[1].txt');
  checkModifiedPaths(['src/item-62', 'src/example.js', 'case1.txt'], grants);
  assert.throws(() => checkModifiedPaths(['src/item-62', 'case[1].txt'], grants), /Unauthorized/);
  assert.throws(() => checkModifiedPaths(['src/item-62', '../outside'], [...grants, '../outside']), /Unsafe/);
  const regexp = t.mock.method(globalThis, 'RegExp', RegExp);
  checkModifiedPaths(['src/item-62', 'src/example.js'], grants);
  assert.equal(regexp.mock.callCount(), 2, 'only the wildcard grants need a regex');
  if (process.platform === 'win32') {
    checkModifiedPaths(['SRC/ITEM-62'], grants);
    assert.equal(regexp.mock.callCount(), 4, 'folded ASCII literals need no regex either');
    checkModifiedPaths(['src/ς'], [...grants, 'src/Σ']);
    assert.throws(() => checkModifiedPaths(['src/K'], [...grants, 'src/k']), /Unauthorized/);
  }
  regexp.mock.restore();
  assert.throws(() => checkModifiedPaths(['src/item-62'], [...grants, '[z-a]']), SyntaxError);
});

test('shared report spellings resolve once and verify one digest per physical report', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-report-alias-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'REPORT.md');
  fs.writeFileSync(file, '## Hit\nProof.');
  const references = ['REPORT.md#hit', './REPORT.md#hit'];
  const rows = Array.from({ length: 32 }, () => ({ evidence: references }));
  const { check, recheck } = groupEvidenceChecker(root);
  const before = t.mock.method(fs, 'lstatSync');
  for (const row of rows) for (const ref of row.evidence) check(ref, true);
  assert.equal(before.mock.calls.filter(call => call.arguments[0] === file).length, 2);
  before.mock.restore();
  const open = t.mock.method(fs, 'openSync');
  const stat = t.mock.method(fs, 'lstatSync');
  recheck();
  assert.equal(open.mock.calls.filter(call => call.arguments[0] === file).length, 1);
  assert.equal(stat.mock.calls.filter(call => call.arguments[0] === file).length, 2);
  stat.mock.restore();
  fs.writeFileSync(file, '## Hit\nChanged.');
  assert.throws(recheck, /Evidence changed/);
  const lstat = fs.lstatSync, fstat = fs.fstatSync;
  t.mock.method(fs, 'lstatSync', (name, opts) => {
    const value = lstat(name, opts);
    if (value && name === file && opts?.bigint) value.ino = 0n;
    return value;
  });
  t.mock.method(fs, 'fstatSync', (fd, opts) => {
    const value = fstat(fd, opts);
    if (opts?.bigint) value.ino = 0n;
    return value;
  });
  const weak = groupEvidenceChecker(root);
  weak.check('REPORT.md#hit', true);
  open.mock.resetCalls();
  weak.recheck();
  assert.equal(open.mock.calls.filter(call => call.arguments[0] === file).length, 1);
});

test('single report fragments, masked images and derivative mappings stay valid through group acceptance', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-evidence-recheck-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'evidence'));
  const report = path.join(root, 'REPORT.md');
  fs.writeFileSync(report, '# Hit\nProof');
  // Exercise same-tick rewrites even on filesystems with a finer clock than ext4.
  const statCalls = [];
  for (const method of ['lstatSync', 'fstatSync']) {
    const original = fs[method];
    t.mock.method(fs, method, (target, opts) => {
      const value = original(target, opts);
      if (method === 'lstatSync') statCalls.push(target);
      if (value && opts?.bigint) { value.ctimeNs = 10n; value.mtimeNs = 10n; }
      return value;
    });
  }
  const markdown = groupEvidenceChecker(root);
  markdown.check('REPORT.md#hit', true);
  fs.writeFileSync(report, '# New\nProof');
  assert.throws(markdown.recheck, /Evidence changed/);
  const plain = groupEvidenceChecker(root);
  plain.check('REPORT.md', true);
  fs.writeFileSync(report, '# Hit\nProof');
  assert.throws(plain.recheck, /Evidence changed/);
  assert.throws(() => plain.check('REPORT.md#hit', true), /Evidence changed/);

  const mapped = 'evidence/chart.webp', original = 'evidence/chart.png';
  const image = path.join(root, mapped), ledger = path.join(root, 'masking.json');
  const digest = text => createHash('sha256').update(text).digest('hex');
  const record = { sha256: digest('masked'), derivedFrom: { name: original, sha256: digest('source') } };
  const save = (row, extra = {}) => fs.writeFileSync(ledger, JSON.stringify({ files: { [mapped]: row, ...extra } }));
  fs.writeFileSync(image, 'masked');
  save(record);
  const checked = groupEvidenceChecker(root);
  statCalls.length = 0;
  for (let i = 0; i < 32; i++) {
    checked.check(original, true);
    checked.check(mapped, true);
  }
  assert.equal(statCalls.filter(file => file === image).length, 1);
  assert.equal(statCalls.filter(file => file === path.join(root, original)).length, 1);
  save(record, { 'evidence/other.webp': { sha256: digest('other') } });
  checked.recheck();
  save({ ...record, sha256: digest('revoked') });
  assert.throws(checked.recheck, /Evidence changed/);
  save({ ...record, derivedFrom: { ...record.derivedFrom, sha256: digest('other source') } });
  assert.throws(checked.recheck, /Evidence changed/);
  save(record);
  fs.writeFileSync(path.join(root, original), 'new source');
  assert.throws(checked.recheck, /Evidence changed/);
  fs.unlinkSync(path.join(root, original));
  fs.writeFileSync(image, 'MASKED');
  assert.throws(checked.recheck, /Evidence changed/);
});

test('passing plain attachments are rechecked once per path including empty or missing evidence', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-attachment-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'proof.log');
  fs.writeFileSync(file, 'ready');
  const checker = groupEvidenceChecker(root);
  const inspect = t.mock.method(fs, 'lstatSync');
  for (let i = 0; i < 50; i++) checker.check('proof.log', true);
  checker.recheck();
  assert.equal(inspect.mock.calls.filter(call => call.arguments[0] === file).length, 3);
  fs.renameSync(file, file + '.old');
  fs.writeFileSync(file, 'other');
  assert.throws(checker.recheck, /Evidence changed/);
  fs.writeFileSync(file, '');
  assert.throws(checker.recheck, /Empty passing evidence/);
  fs.unlinkSync(file);
  assert.throws(checker.recheck, /Missing artifact/);
});

test('Markdown evidence opened after a path replacement cannot borrow the original metadata', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-replaced-evidence-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'proof.md');
  fs.writeFileSync(file, '# Original\nObserved');
  const open = fs.openSync;
  const swap = t.mock.method(fs, 'openSync', (name, flags, ...args) => {
    if (name === file && typeof flags === 'number') {
      fs.renameSync(file, file + '.saved');
      fs.writeFileSync(file, '# Foreign\nObserved');
    }
    return open(name, flags, ...args);
  });
  assert.throws(() => groupEvidenceChecker(root).check('proof.md#foreign', true), /Evidence changed/);
  swap.mock.restore();
  assert.equal(fs.readFileSync(file, 'utf8'), '# Foreign\nObserved');
});

test('recheck resolves every image spelling that could switch its restored evidence folder', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-restored-spellings-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const upper = path.join(root, 'EVIDENCE'), lower = path.join(root, 'evidence');
  fs.mkdirSync(upper);
  fs.writeFileSync(path.join(upper, 'chart.webp'), 'masked');
  const sha256 = createHash('sha256').update('masked').digest('hex');
  fs.writeFileSync(path.join(root, 'masking.json'), JSON.stringify({ files: {
    'EVIDENCE/chart.webp': { sha256, derivedFrom: { name: 'evidence/chart.png', sha256 } },
  } }));
  // Exercise the same missing-lowercase lookup on case-insensitive volumes.
  const stat = fs.lstatSync;
  let restoredOnly = true;
  t.mock.method(fs, 'lstatSync', (file, ...args) =>
    restoredOnly && file === lower ? undefined : stat(file, ...args));
  const direct = groupEvidenceChecker(root), archived = groupEvidenceChecker(root);
  direct.check('EVIDENCE/chart.webp', true);
  direct.check('evidence/chart.webp', true);
  archived.check('evidence/chart.png', true);
  direct.recheck();
  archived.recheck();
  if (!fs.existsSync(lower)) {
    fs.mkdirSync(lower);
    fs.writeFileSync(path.join(lower, 'chart.webp'), 'masked');
  }
  restoredOnly = false;
  assert.throws(direct.recheck, /Evidence changed.*evidence\/chart.webp/);
  assert.throws(archived.recheck, /Evidence changed.*evidence\/chart.webp/);
});

test('numbered heading collisions keep their GitHub-style suffixes independent of HTML anchors', async () => {
  const { markdownAnchors, reportEvidence } = await import('../scripts/lib/report-anchors.mjs');
  const text = '<a id="shop-2"></a>\n' + ['Shop', 'Shop-1', 'Shop', 'Shop-1', 'Shop', 'Shop-2']
    .map(title => '## ' + title + '\nObserved.\n').join('');
  assert.deepEqual([...markdownAnchors(text)], ['shop-2', 'shop', 'shop-1', 'shop-1-1', 'shop-3', 'shop-2-1']);
  const { populated } = reportEvidence(text);
  for (const slug of ['shop', 'shop-1', 'shop-2', 'shop-1-1', 'shop-3', 'shop-2-1']) assert.ok(populated.has(slug));
});

test('Setext headings check the immediately preceding row when the underline is reached', async () => {
  const { markdownAnchors, reportEvidence } = await import('../scripts/lib/report-anchors.mjs');
  const lines = ['- List item', '---', '1. Item', '---', '| Table |', '---', '<span>Markup</span>', '---',
    ' ', '---', '  **Summary**  ', '===', 'recorded'];
  assert.deepEqual([...markdownAnchors(lines.join('\r\n'))], ['summary']);
  assert.deepEqual([...reportEvidence(lines.join('\n')).populated], ['summary']);
  const fenced = ['> ~~~~', '## hidden', '> ~~~', '> ~~~~ trailing', '<a id="hidden">', '> ~~~~', '# Visible', 'Observed.'].join('\n');
  assert.deepEqual([...markdownAnchors(fenced)], ['visible']);
  for (const separator of ['\n', '\r\n', '\r']) {
    const report = ['\uFEFFActual results', '===', 'See [data](evidence/data.csv) and `[sample](fake.log)`.'].join(separator);
    assert.deepEqual([...markdownAnchors(report)], ['actual-results']);
    assert.deepEqual([...reportEvidence(report).attachments], ['evidence/data.csv']);
  }
});

test('Markdown evidence fragments must identify a report heading or explicit anchor', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-report-sections-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'REPORT.md'), [
    '# SS-13', '## **訂單** [明細](list)', '## 訂單 明細', '### SS-13',
    '補充佐證', '--------', '<a name="Stable-ID"></a>', '<span id="another"></span>',
    '```md', '## sample', '<a id="example">', '```', '<!-- <a id="hidden"> -->',
  ].join('\n'));
  const check = evidenceChecker(root);
  for (const fragment of ['ss-13', 'ss-13-1', '訂單-明細', encodeURIComponent('訂單-明細-1'), '補充佐證', 'Stable-ID', 'another']) {
    check('REPORT.md#' + fragment, true);
  }
  check('REPORT.md', true);
  for (const fragment of ['missing', 'sample', 'example', 'hidden', 'ss-13-2']) {
    assert.throws(() => check('REPORT.md#' + fragment, true), /REPORT\.md#/);
  }
});

test('passing evidence has bytes and Markdown anchors require valid UTF-8', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-evidence-bytes-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'empty.log'), '');
  fs.writeFileSync(path.join(root, 'REPORT.md'), Buffer.concat([Buffer.from('# Hit\nObservation '), Buffer.from([0xff])]));
  const check = evidenceChecker(root);
  assert.throws(() => check('empty.log', true), /Empty passing evidence/);
  check('empty.log', false);
  assert.throws(() => check('REPORT.md#hit', true), /Invalid UTF-8 Markdown/);
});

test('HTML report evidence reads actual element attributes and leaves code samples out', async () => {
  const { markdownAnchors, reportEvidence } = await import('../scripts/lib/report-anchors.mjs');
  const report = [
    '## HTML',
    '<img href="wrong.txt" alt="2 > 1" SRC="evidence/screen.png" src="duplicate.png">',
    '<a src="wrong.txt" href="evidence/log.csv" title="[unused](sample.json)">log</a>',
    '<span data.note="example id=phantom [unused](sample.txt)" id="observed">value</span>',
    '<img-preview src="fiction.png">', '\\<img src="escaped.png">',
    'See `a ``` [unused](example.txt) z` and [actual](extra.log).',
    '![file](<picture>)', '[download]: <report.txt>', '[download]',
    '## Unfilled', '<span title="a > b"></span>',
  ].join('\n');
  assert.deepEqual([...markdownAnchors(report)], ['html', 'observed', 'unfilled']);
  const { populated, attachments } = reportEvidence(report);
  assert.deepEqual([...attachments], ['evidence/screen.png', 'evidence/log.csv', 'extra.log', 'picture', 'report.txt']);
  assert.deepEqual([...populated], ['html', 'observed']);
  const adjacent = ['![caption]<i></i>(evidence/missing.png)', '!<span></span>[link](data:image/png;base64,AAA)',
    '![<b>label</b>](evidence/actual.png)'].join('\n');
  assert.deepEqual([...reportEvidence(adjacent).attachments], ['evidence/actual.png']);
});

test('comment examples and indented code preserve following report evidence', async () => {
  const { markdownAnchors, reportEvidence } = await import('../scripts/lib/report-anchors.mjs');
  const report = [
    'Explain `<!--` and \\<!-- literally. <!-- real comment',
    '## Hidden', '--> visible again', '## First', 'Observed.',
    '    <!-- code example', '    [sample](evidence/fake.csv)',
    '## Second', 'Observed [receipt](evidence/actual.csv).',
  ].join('\n');
  assert.deepEqual([...markdownAnchors(report)], ['first', 'second']);
  const { populated, attachments } = reportEvidence(report);
  assert.deepEqual([...populated], ['first', 'second']);
  assert.deepEqual([...attachments], ['evidence/actual.csv']);
  const inline = 'Example `<!--`\n## Observed\nProof.';
  const escaped = 'Example \\<!--\n## Observed\nProof.';
  for (const example of [inline, escaped]) assert.deepEqual([...markdownAnchors(example)], ['observed']);
});

test('report attachments preserve balanced destinations and decoded attribute names', async () => {
  const { markdownAnchors, reportEvidence } = await import('../scripts/lib/report-anchors.mjs');
  const report = [
    '<a id="observation&amp;receipt"></a>', '## Result', 'Observed.',
    '[nested](evidence/trace(a(b)).csv "Title") [adjacent](next.txt)',
    '[escaped](evidence/list\\(1\\).tsv) [malformed](bad((a).csv)',
    '<img src="evidence/size&#x2d;a&amp;b.png">', '[ref]: evidence/a&#38;b.txt', '[ref]',
    '\\![ordinary link](opaque) ![actual image](extensionless)',
  ].join('\n');
  assert.ok(markdownAnchors(report).has('observation&receipt'));
  assert.deepEqual([...reportEvidence(report).attachments], [
    'evidence/trace(a(b)).csv', 'next.txt', 'evidence/list(1).tsv', 'evidence/size-a&b.png', 'extensionless', 'evidence/a&b.txt',
  ]);
});

test('literal backtick examples and thematic breaks leave later evidence sections visible', async () => {
  const { markdownAnchors, reportEvidence } = await import('../scripts/lib/report-anchors.mjs');
  const report = ['---', '===', '', '***', '---', '',
    '```snippet `sample`', '## Observed', '[log](run.log)', '```md', '# Sample', '[fake](fake.log)', '```'].join('\n');
  assert.deepEqual([...markdownAnchors(report)], ['observed']);
  const { populated, attachments } = reportEvidence(report);
  assert.deepEqual([...populated], ['observed']);
  assert.deepEqual([...attachments], ['run.log']);
});

test('report-only evidence requires section contents and collects referenced local attachments', async t => {
  const { reportEvidence } = await import('../scripts/lib/report-anchors.mjs');
  const plainLine = 'Actual response contained three rows.';
  const markdownOnly = '[API response](trace.json)';
  const matchAll = String.prototype.matchAll;
  let attachmentScans = 0;
  t.mock.method(String.prototype, 'matchAll', function(pattern) {
    if ((String(this) === plainLine || String(this) === markdownOnly) && pattern.source.startsWith('<(a|img)')) attachmentScans++;
    return matchAll.call(this, pattern);
  });
  const { populated, attachments } = reportEvidence([
    '# Run', '## Empty', '<!-- nothing yet -->', '## SS-1', '### Response',
    '```json', '{"count": 3, "example": "![x](ignore.png)"}', '```',
    '## SS-1', '----', '<a id="scenario-2"></a>', 'Observed count', '--------------',
    'The list returned three rows. `![sample](ignore.svg)`',
    '[trace](evidence/%E6%B8%AC%E8%A9%A6.json#section)', '![view][screen]', '<img src="output.png">',
    '[screen]: <./evidence/Result page.png> "result"', '[unused]: evidence/unused.png',
    '[online](https://example.org/evidence/external.json)', '<!-- ![x](comment.png) -->',
    markdownOnly, '![截圖 [詳情]](evidence/details.png)',
    '## Plain', plainLine, '## Last', '| --- | :---: |', '<填寫該情境的實際操作與觀察結果。>',
  ].join('\n'));
  assert.deepEqual([...populated].sort(), ['run', 'ss-1', 'response', 'scenario-2', 'observed-count', 'plain'].sort());
  assert.deepEqual([...attachments].sort(), ['evidence/測試.json', 'evidence/Result page.png', 'evidence/details.png', 'output.png', 'trace.json'].sort());
  assert.equal(attachmentScans, 0);
  const paths = ['plain.json', './x/../plain.json#part', 'evidence//one%20item.log?raw',
    'bad%name.csv', 'logs\\run.json', 'evidence/.../run.json'];
  assert.deepEqual([...reportEvidence(paths.map(name => '[proof](' + name + ')').join('\n')).attachments],
    ['plain.json', 'evidence/one item.log', 'bad%name.csv', 'logs/run.json', 'evidence/.../run.json']);
  for (const separator of ['\n', '\r', '\r\n']) {
    assert.deepEqual([...reportEvidence('\uFEFF## Proof' + separator + 'Observed.').populated], ['proof']);
  }
  assert.throws(() => reportEvidence('## IC-01\n![screen](data:image/png;base64,AA==)'), /遮罩/);
});

test('brief summary limits cross scenario and engineering boundaries without reading skipped details', () => {
  const summary = { counts:{failed:2,blocked:1,'not-run':0},issues:[],
    scenarios:[{status:'failed',get id(){throw Error('skipped');}},{status:'passed'}],
    engineeringChecks:[{groupId:'g',id:'B',status:'blocked'},{groupId:'g',id:'C',status:'failed'}],
    groups:[{groupId:'g',result:'r'}] };
  const page = briefSummary(summary,'.',false,{offset:1,limit:1});
  assert.equal(page.nonPassing[0].items[0].id,'B');
  assert.equal(page.omitted,1);
  assert.equal(page.offset,1);
  assert.throws(()=>briefSummary(summary,'.',false,{offset:3}),/Offset/);
});

test('brief summary pages bind the exact saved bytes and avoid writing or adopting results again', t => {
  const data = {contractVersion:1,runId:'R', eligibleForReview:false, issues:[], groups:[{groupId:'g',result:'r'}],
    counts:{failed:2,passed:0,blocked:0,'not-run':0}, scenarios:['A','B'].map(id=>({id,status:'failed',groupId:'g',feature:'a'}))};
  const bytes = Buffer.from(JSON.stringify(data)+'\r\n');
  const sha = createHash('sha256').update(bytes).digest('hex');
  const reads = t.mock.method(fs,'readFileSync',()=>bytes);
  const log = t.mock.method(console,'log',()=>{});
  t.mock.method(console,'error',()=>{});
  const page = (...args)=>parallelSummary(['--read-summary','original.json','--sha256',sha,...args]);
  for (const flags of [['--offset','-1'],['--limit','0'],['--output-dir','out'],['--sha256',sha]]) assert.equal(page(...flags),2);
  assert.equal(reads.mock.callCount(),0);
  assert.equal(page('--limit','1','--offset','1'),0);
  assert.equal(JSON.parse(log.mock.calls[0].arguments[0]).nonPassing[0].items[0].id,'B');
  bytes[0]=0;
  assert.equal(page(),2);
  assert.equal(log.mock.callCount(),1);
});

test('brief summary pages adoption issues first and rejects inconsistent totals', t => {
  const data = {contractVersion:1,runId:'R',eligibleForReview:false,issues:['a','b','c'],groups:[],scenarios:[],
    counts:{failed:0,blocked:0,passed:0,'not-run':0}};
  t.mock.method(fs,'readFileSync',()=>Buffer.from(JSON.stringify(data)));
  const log = t.mock.method(console,'log',()=>{});
  t.mock.method(console,'error',()=>{});
  const read = () => parallelSummary(['--read-summary','s','--sha256',createHash('sha256').update(JSON.stringify(data)).digest('hex'),
    '--offset','1','--limit','1']);
  assert.equal(read(),1);
  const page=JSON.parse(log.mock.calls[0].arguments[0]);
  assert.deepEqual(page.issues,['b']);
  assert.equal(page.omitted,1);
  assert.ok(!('firstIssue' in page));
  data.counts.failed=1;
  assert.equal(read(),2);
  data.counts.failed=0;
  data.eligibleForReview=true;
  assert.equal(read(),2);
  assert.equal(log.mock.callCount(),1);
});

test('brief summary read CLI uses only the lightweight reader', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'bdd-summary-reader-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file = path.join(dir,'summary.json');
  const bytes = JSON.stringify({contractVersion:1,runId:'r',issues:[],groups:[],scenarios:[],
    eligibleForReview:false,counts:{passed:0,failed:0,blocked:0,'not-run':0}});
  fs.writeFileSync(file,bytes);
  const result = spawnSync(process.execPath,[cli,'parallel-summary','--read-summary',file,
    '--sha256',createHash('sha256').update(bytes).digest('hex')],{encoding:'utf8',env:{...process.env,NODE_DEBUG:'esm'}});
  assert.equal(result.status,0,result.stderr);
  assert.equal(JSON.parse(result.stdout).runId,'r');
  assert.doesNotMatch(result.stderr,/parallel-summary\.mjs|summary-evidence\.mjs|parallel-plan\.mjs/);
});

test('brief summary validates the tail even after selecting a deep page', t => {
  const rows = Array.from({length:101},(_,i)=>({id:String(i),feature:'f',groupId:'a',status:'blocked'}));
  const data = {contractVersion:1,runId:'R',eligibleForReview:false,issues:[],groups:[{groupId:'a',result:'path'}],
    scenarios:rows,counts:{passed:0,failed:0,blocked:101,'not-run':0}};
  t.mock.method(fs,'readFileSync',()=>Buffer.from(JSON.stringify(data)));
  const log = t.mock.method(console,'log',()=>{});
  t.mock.method(console,'error',()=>{});
  const read = ()=>parallelSummary(['--read-summary','s','--sha256',createHash('sha256').update(JSON.stringify(data)).digest('hex'),
    '--limit','1','--offset','98','--status','blocked']);
  assert.equal(read(),0);
  const page = JSON.parse(log.mock.calls[0].arguments[0]);
  assert.equal(page.nonPassing[0].items[0].id,'98');
  assert.equal(page.omitted,2);
  rows.at(-1).status='invalid';
  assert.equal(read(),2);
  assert.equal(log.mock.callCount(),1);
});

test('brief summary scopes paging to requested groups, retaining global counts', t => {
  const groups=['a','b','c'].map(groupId=>({groupId,result:groupId}));
  const data={contractVersion:1,runId:'r',eligibleForReview:false,issues:[],groups,
    counts:{passed:1,failed:2,blocked:1,'not-run':0},scenarios:[
      {groupId:'a',status:'failed',id:'x'}, {groupId:'b',status:'failed',id:'y'},
      {groupId:'b',status:'blocked',id:'z'},{groupId:'c',status:'passed',id:'p'}]};
  const bytes=Buffer.from(JSON.stringify(data));
  t.mock.method(fs,'readFileSync',()=>bytes);
  const page=(...args)=>runParallelCommand(t,parallelSummary,['--read-summary','file','--sha256',
    createHash('sha256').update(bytes).digest('hex'),...args]);
  const got=JSON.parse(page('--group','b','--group','b','--offset','1').stdout);
  assert.deepEqual(got.groupIds,['b']);
  assert.equal(got.matchedCount,2);
  assert.equal(got.nonPassing[0].items[0].id,'z');
  assert.deepEqual(got.counts,data.counts);
  assert.equal(JSON.parse(page('--group','c').stdout).matchedCount,0);
  assert.equal(page('--group','a','--group','bad').status,2);
  assert.equal(page('--group','b','--status','failed','--offset','1').status,2);
});

test('brief summary rejects ambiguous publication inputs before checking paths', t => {
  const calls=t.mock.method(fs,'lstatSync',()=>assert.fail());
  for (const name of ['plan','output-dir']) {
    const res=runParallelCommand(t,parallelSummary,['--'+name,'a','--'+name+'=b']);
    assert.equal(res.status,2);
    assert.match(res.stderr,/不可重複/);
  }
  assert.equal(calls.mock.callCount(),0);
});

test('brief summary group counts preserve global status and omit row details', t => {
  const data={contractVersion:1,runId:'R',eligibleForReview:false,issues:[],groups:[{groupId:'b'},{groupId:'a'}],
    counts:{passed:1,failed:1,blocked:1,'not-run':0},scenarios:[{groupId:'a',status:'passed',feature:'secret'},
    {groupId:'b',status:'blocked'}],engineeringChecks:[{groupId:'b',status:'failed'}]};
  const bytes=()=>Buffer.from(JSON.stringify(data));
  t.mock.method(fs,'readFileSync',bytes);
  const read=(...args)=>runParallelCommand(t,parallelSummary,['--read-summary','s','--sha256',createHash('sha256').update(bytes()).digest('hex'),'--group-counts',...args]);
  const result=read();
  assert.ok(!result.stdout.includes('secret'));
  const page=JSON.parse(result.stdout);
  assert.deepEqual(page.counts,data.counts);
  assert.deepEqual(page.groupCounts.map(x=>[x.groupId,x.counts.failed,x.counts.blocked,x.counts.passed]),[['b',1,1,0],['a',0,0,1]]);
  assert.equal(JSON.parse(read('--group','a').stdout).groupCounts.length,1);
  assert.equal(read('--limit','2').status,2);
  data.scenarios[0].groupId='unknown';
  assert.equal(read().status,2);
});

test('brief summary rejects ambiguous or missing group identities outside a filtered page', t => {
  const data={contractVersion:1,runId:'r',eligibleForReview:false,issues:[],
    groups:[{groupId:'a',result:'ra'},{groupId:'b',result:'rb'}],
    counts:{passed:1,failed:1,blocked:0,'not-run':0},scenarios:[{groupId:'a',status:'failed'},{groupId:'b',status:'passed'}]};
  t.mock.method(fs,'readFileSync',()=>Buffer.from(JSON.stringify(data)));
  const read=()=>runParallelCommand(t,parallelSummary,['--read-summary','s','--sha256',
    createHash('sha256').update(JSON.stringify(data)).digest('hex'),'--group','a']);
  assert.equal(read().status,0);
  data.groups.push(data.groups[1]);
  assert.equal(read().status,2);
  data.groups.pop();
  data.scenarios[1].groupId='c';
  assert.equal(read().status,2);
  data.scenarios[1].groupId='b';
  data.groups[0].result='';
  assert.equal(read().stdout,'');
});
