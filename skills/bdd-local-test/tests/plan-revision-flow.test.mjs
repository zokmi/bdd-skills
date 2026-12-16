import { contractExample } from './contract-example.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { captureApprovedRevision } from '../scripts/lib/approved-revision.mjs';
import { buildQualityPlan, qualityPlan } from '../scripts/lib/quality-plan.mjs';
import { parallelPlan } from '../scripts/lib/parallel-plan.mjs';
import { parallelSummary, summarize } from '../scripts/lib/parallel-summary.mjs';
import { localVerification } from './verification-fixture.mjs';

const cli = fileURLToPath(new URL('../scripts/bdd.mjs', import.meta.url));
const examples = ['assignment', 'result'].map(contractExample);
const save = (file, value) => fs.writeFileSync(file, JSON.stringify(value));

test('feedback selection honors reviewed documentation mappings and treats fenced keywords as scenario data', t => {
  const f = fixture(t);
  const { feature, id } = f.group.scenarios[0];
  const spec = path.join(f.repo, feature);
  const manifest = path.join(path.dirname(feature), 'MODULE.md');
  fs.writeFileSync(path.join(f.repo, manifest), '---\nprefix: SS\npaths:\n  - docs/**\n---\n');
  const baseline = ['Feature: Input records', '@' + id + ' @#1 @API', 'Scenario: Read a saved example',
    'Given the literal record', '"""text', 'Background: example data', '"""',
    'And the markdown record', '```txt', 'Rule: example data', '```', 'Then the preview shows one record',
    '@SS-98 @#1 @API', 'Scenario: Read another example', 'Then the example is visible'].join('\n');
  fs.writeFileSync(spec, baseline);
  f.git('add', '-f', '--', manifest, feature);
  f.commit();
  const args = { repo: f.repo, base: 'HEAD', issue: '1', 'static-passed': true, 'impact-complete': true, 'review-reason': 'Examples reviewed' };
  const docs = 'docs/records.md';
  fs.mkdirSync(path.join(f.repo, 'docs'));
  fs.writeFileSync(path.join(f.repo, docs), 'New example');
  const low = { ...args, 'review-risk': 'LOW' };
  assert.equal(buildQualityPlan(low).bddStatus, 'SKIPPED');
  const aliases = [docs, './' + docs, '.\\docs\\records.md', '././docs/././records.md'];
  const mappings = aliases.map(file => file + '=' + id);
  for (const options of [{ 'review-risk': 'LOW' }, { 'issue-scope': 'issue', 'review-risk': 'MEDIUM' }]) {
    const plan = buildQualityPlan({ ...args, ...options, 'impact-scenario': mappings });
    assert.equal(plan.bddStatus, 'PENDING');
    assert.deepEqual(plan.batchMappings ?? plan.scenarioImpact[0].mappings, [{ path: docs, id }]);
    assert.ok(plan.selected.some(row => row.scenarios.some(s => s.ids.includes(id))));
  }
  assert.throws(() => buildQualityPlan({ ...low, 'review-reason': '  \t' }), /--review-reason/);
  assert.throws(() => buildQualityPlan({ ...low, 'previous-verification': '' }), /--base.*--previous-verification/);
  assert.throws(() => buildQualityPlan({ ...low, base: '', 'previous-verification': 'last.json' }), /--base.*--previous-verification/);
  const limited = buildQualityPlan({ ...args, 'batch-path': aliases, 'impact-scenario': mappings });
  assert.deepEqual(limited.batchPaths, [docs]);
  assert.deepEqual(limited.batchMappings, [{ path: docs, id }]);
  fs.unlinkSync(path.join(f.repo, docs));
  fs.writeFileSync(spec, baseline.replace('shows one record', 'shows two records'));
  const changed = buildQualityPlan(args);
  assert.equal(changed.bddStatus, 'PENDING', JSON.stringify(changed.blockers));
  assert.deepEqual(changed.selected.flatMap(row => row.scenarios.flatMap(s => s.ids)), [id]);
  fs.writeFileSync(spec, baseline.replace('@SS-98', 'Rule: shared setup\n@SS-98'));
  assert.equal(buildQualityPlan(args).bddStatus, 'BLOCKED');
});

test('preview digest binds the exact bytes and selected paths require valid UTF-8', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-preview-encoding-'));
  t.after(() => removeFixture(dir));
  const file = path.join(dir, 'preview.json');
  const bytes = Buffer.from(JSON.stringify({ bddStatus: 'PENDING', staticPassed: true, selected: [],
    lint: [], unmatched: [], paths: ['X.md'] }));
  bytes[bytes.lastIndexOf('X.md')] = 255;
  fs.writeFileSync(file, bytes);
  const args = ['--read-preview', file, '--section', 'paths', '--sha256'];
  assert.throws(() => qualityPlan([...args, '0'.repeat(64)]), /SHA-256/);
  assert.throws(() => qualityPlan([...args, createHash('sha256').update(bytes).digest('hex')]), /encoded data|UTF-8/i);
});

function invokeFrom(cwd, expected, ...args) {
  const proc = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' });
  assert.equal(proc.status, expected, args.join(' ') + '\n' + proc.stderr + proc.stdout);
  return expected === 2 ? proc.stderr : proc.stdout;
}
const invoke = (expected, ...args) => invokeFrom(undefined, expected, ...args);

test('an engineering-only batch binds its check, actual result, evidence and verification round', t => {
  const f = fixture(t);
  const [{ feature, id }] = f.group.scenarios;
  fs.writeFileSync(path.join(f.repo, feature), '@' + id + ' @API @#1\nScenario: Amount\n');
  const manifest = path.join(path.dirname(feature), 'MODULE.md');
  fs.writeFileSync(path.join(f.repo, manifest), '---\nprefix: SS\npaths:\n  - src/**\n---\n');
  f.git('add', '-f', '--', manifest);
  f.commit();
  fs.writeFileSync(f.source, '42\n');
  f.commit();
  const base = 'HEAD^';
  const check = { id: 'amount-file', path: 'src/amount.txt', action: 'Read the generated file',
    expected: 'One line with 42', evidence: 'File contents in the report' };
  const checks = path.join(f.temp, 'checks.json');
  save(checks, [check]);
  const reference = JSON.parse(invoke(0, 'quality-plan', '--repo', f.repo, '--base', base, '--issue', '1',
    '--run-id', f.plan.runId, '--review-reason', 'Generated file format', '--impact-complete', '--static-passed',
    '--engineering-checks', checks, '--output', path.join(f.temp, 'selection.json')));
  const selected = JSON.parse(fs.readFileSync(reference.path, 'utf8'));
  Object.assign(f.group, { scenarios: [], engineeringChecks: [check], revision: selected.revision });
  Object.assign(f.plan, { scope: 'batch', selections: [reference] });
  save(f.planFile, f.plan);
  Object.assign(f.template.target, { head: f.group.revision.head, serviceVersion: null });
  Object.assign(f.template.environment, { apiUrl: null, uiUrl: null });
  save(f.templateFile, f.template);
  const assignment = JSON.parse(f.usePlan(0, '--template', f.templateFile));
  save(f.assignedFile, assignment);
  const output = f.template.outputDir;
  const record = JSON.parse(invokeFrom(f.repo, 0, 'verification', '--record', '--capture-revision', '--dir', output,
    '--base', base, '--engineering-check', check.id, '--engineering-assignment', f.assignedFile, '--passed', '1'));
  const observed = { id: check.id, expected: check.expected, actual: '42 followed by a newline',
    evidence: ['REPORT.md#amount'], status: 'passed', reason: null };
  const result = { ...structuredClone(examples[1]), approvedPlanSha256: assignment.approvedPlan.sha256,
    scenarios: [], engineeringChecks: [observed], artifacts: { report: 'REPORT.md', masking: null },
    resourceStates: [], execution: { tool: 'node', apiUrl: null, uiUrl: null, serviceVersion: null } };
  const resultFile = path.join(path.dirname(f.assignedFile), 'result.json');
  save(resultFile, result);
  fs.writeFileSync(path.join(output, 'REPORT.md'), '## Amount\n42\n');
  const accepted = f.summarize(0, 'accepted');
  assert.equal(accepted.eligibleForReview, true);
  assert.equal(accepted.counts.passed, 1);
  assert.deepEqual(accepted.scenarios, []);
  assert.deepEqual(accepted.engineeringChecks, [{ groupId: f.group.groupId, repo: f.repo, ...check, status: 'passed' }]);
  const verificationFile = path.join(output, 'verification.json');
  save(verificationFile, { rounds: [{ ...record, result: { ...record.result, passed: 0, failed: 1 } }] });
  save(resultFile, { ...result, engineeringChecks: [{ ...observed, status: 'failed' }] });
  const brief = JSON.parse(invoke(0, 'parallel-summary', '--brief', '--assignment', f.assignedFile,
    '--output-dir', path.join(f.temp, 'failed-brief')));
  assert.deepEqual(brief.nonPassing, [{ groupId: f.group.groupId, result: resultFile,
    items: [{ kind: 'engineering', path: check.path, id: check.id, status: 'failed' }] }]);
  assert.equal(brief.omitted, undefined);
  const codeEvidence = { path: 'src/amount.txt', line: 1, snippet: '42' };
  const failureDetails = { category: 'output', reason: 'wrong format', reproduction: ['read amount'],
    rootCauseStatus: 'confirmed', codeEvidence, nextAction: 'inspect generator' };
  const checkFailure = evidence => {
    save(resultFile, { ...result, contractVersion: 2, engineeringChecks: [
      { ...observed, status: 'failed', evidence, failureDetails },
    ] });
    return summarize([f.assignedFile], path.join(f.temp, 'failure-check'));
  };
  fs.writeFileSync(path.join(output, 'empty.txt'), '');
  assert.match(checkFailure(['empty.txt']).issues.join('\n'), /Empty/);
  const verified = checkFailure(observed.evidence);
  assert.deepEqual(verified.issues, []);
  assert.deepEqual(verified.engineeringChecks[0].diagnostic,
    { resultPointer: '/engineeringChecks/0', evidenceCount: 1, rootCauseStatus: 'confirmed' });
  codeEvidence.snippet = 'private wrong source';
  const mismatch = checkFailure(observed.evidence);
  assert.equal(mismatch.counts.failed, 0);
  assert.match(mismatch.issues.join('\n'), /engineeringChecks\/0.*codeEvidence/);
  assert.doesNotMatch(JSON.stringify(mismatch), /private wrong source/);
  codeEvidence.path = '../outside';
  assert.match(checkFailure(observed.evidence).issues.join('\n'), /codeEvidence/);
  save(verificationFile, { rounds: [record] });
  const endpoint = 'http://localhost:4200';
  save(f.assignedFile, { ...assignment, environment: { ...assignment.environment, uiUrl: endpoint } });
  save(resultFile, { ...result, execution: { ...result.execution, uiUrl: endpoint } });
  assert.equal(f.summarize(1, 'unknown-deployed-version').counts['not-run'], 1);
  save(f.assignedFile, assignment);
  function summarizeRejected(name) {
    const summary = summarize([f.assignedFile], path.join(f.temp, name));
    assert.ok(summary.issues.length, name);
    return summary;
  }
  for (const [name, rows] of [
    ['missing', []], ['duplicate', [observed, observed]], ['unexpected', [{ ...observed, id: 'other' }]],
    ['changed-expectation', [{ ...observed, expected: 'Anything' }]], ['no-observation', [{ ...observed, actual: ' ' }]],
    ['missing-evidence', [{ ...observed, evidence: ['REPORT.md#absent'] }]],
  ]) {
    save(resultFile, { ...result, engineeringChecks: rows });
    assert.equal(summarizeRejected(name).counts['not-run'], 1, name);
  }
  save(resultFile, result);
  save(path.join(output, 'verification.json'), { rounds: [{ ...record, engineeringChecks: [] }] });
  assert.equal(summarizeRejected('not-recorded').eligibleForReview, false);
  save(path.join(output, 'verification.json'), { rounds: [{ ...record, engineeringSources: [{ id: check.id, path: 'other.txt' }] }] });
  assert.equal(summarizeRejected('wrong-engineering-source').counts['not-run'], 1);
});

let seed;
const removeFixture = dir => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
after(() => { if (seed) removeFixture(seed.repo); });

function gitIn(repo, ...args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trimEnd();
}

function commitIn(repo) {
  gitIn(repo, '-c', 'user.name=Fixture', '-c', 'user.email=bdd@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qam', 'change');
}

const readRevision = repo => JSON.parse(invoke(0, 'parallel-plan', '--revision', repo));

function repositorySeed() {
  if (seed) return seed;
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-plan-revision-seed-'));
  try {
    const { feature, id } = examples[0].scenarios[0];
    fs.mkdirSync(path.dirname(path.join(repo, feature)), { recursive: true });
    fs.writeFileSync(path.join(repo, feature), '@' + id + '\nScenario: Read amount\n');
    fs.mkdirSync(path.join(repo, 'src'));
    fs.writeFileSync(path.join(repo, 'src', 'amount.txt'), 'original\n');
    gitIn(repo, 'init', '-q', '--template=');
    gitIn(repo, 'add', '-f', '--', feature, 'src/amount.txt');
    commitIn(repo);
    const revision = readRevision(repo);
    assert.deepEqual(revision, { head: gitIn(repo, 'rev-parse', 'HEAD'), dirtySha256: null });
    seed = { repo, revision };
    return seed;
  } catch (error) {
    removeFixture(repo);
    throw error;
  }
}

function fixture(t) {
  const baseline = repositorySeed();
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-plan-revision-'));
  t.after(() => removeFixture(temp));
  const repo = path.join(temp, 'product');
  fs.cpSync(baseline.repo, repo, { recursive: true, verbatimSymlinks: true });
  const workDir = path.join(repo, 'src');
  const source = path.join(workDir, 'amount.txt');
  const outputDir = path.join(temp, 'group');
  const coord = path.join(outputDir, 'coordination', 'attempt-1');
  fs.mkdirSync(coord, { recursive: true });
  const git = (...args) => gitIn(repo, ...args);
  const commit = () => commitIn(repo);
  const [a, r] = structuredClone(examples);
  const feature = a.scenarios[0].feature;
  const revision = () => captureApprovedRevision(repo);
  const group = {
    groupId: a.groupId, repo, revision: { ...baseline.revision }, scenarios: a.scenarios.map(s => ({
      ...s, assertions: [{ requirement: 'Correct amount', action: 'Read amount', expected: 'Matches input', method: 'API', evidence: 'Response' }],
    })),
  };
  const plan = { contractVersion: 3, scope: 'non-batch', runId: a.runId, groups: [group] };
  const planFile = path.join(temp, 'plan.json');
  const templateFile = path.join(temp, 'template.json');
  const assignedFile = path.join(coord, 'assignment.json');
  const template = { ...a, outputDir, resources: [], target: { ...a.target, repo, workDir, head: group.revision.head, dirtyPaths: [] } };
  delete template.scenarios;
  delete template.approvedPlan;
  save(templateFile, template);
  save(planFile, plan);
  function call(command, code, options) {
    const output = t.mock.method(console, code === 2 ? 'error' : 'log', () => {});
    try {
      assert.equal(command(options), code, options.join(' '));
      assert.equal(output.mock.callCount(), 1);
      return output.mock.calls[0].arguments[0];
    } finally {
      output.mock.restore();
    }
  }
  const usePlan = (code, ...args) => call(parallelPlan, code, ['--plan', planFile, ...args]);
  const summarize = (code, dir) => JSON.parse(call(parallelSummary, code,
    ['--assignment', assignedFile, '--output-dir', path.join(temp, dir)]));
  const verify = localVerification(t, repo, outputDir);
  async function record(assignment, capture = true) {
    save(assignedFile, assignment);
    const receipt = await verify(0, '--record', '--brief',
      '--head', assignment.target.head, '--commits', assignment.target.head, '--changed-scenarios', feature,
      '--passed', '1', ...(capture ? ['--capture-revision'] : []));
    fs.writeFileSync(path.join(outputDir, 'REPORT.md'), 'Result observed\n');
    save(path.join(coord, 'result.json'), { ...r, approvedPlanSha256: assignment.approvedPlan.sha256,
      verification: { path: 'verification.json', roundIndex: receipt.roundIndex },
      artifacts: { report: 'REPORT.md', masking: null }, resourceStates: [],
      scenarios: r.scenarios.map(s => ({ ...s, evidence: ['REPORT.md'] })),
    });
    return receipt;
  }
  return { temp, repo, source, git, commit, revision, group, plan, planFile, template, templateFile, assignedFile, record, usePlan, summarize };
}

test('live dispatch binds the reviewed checkout, historical summary uses the recorded candidate', async t => {
  const f = fixture(t);
  assert.ok(f.usePlan(0, '--report').includes(f.group.revision.head));
  const assigned = JSON.parse(invoke(0, 'parallel-plan', '--plan', f.planFile, '--template', f.templateFile));
  await f.record(assigned, false);
  const missingSnapshot = f.summarize(1, 'missing-recorded-snapshot');
  assert.equal(missingSnapshot.counts['not-run'], 1);
  assert.match(missingSnapshot.issues.join('\n'), /revision/i);
  assert.deepEqual(JSON.parse(f.usePlan(0, '--assignment', f.assignedFile)).issues, []);
  const untracked = path.join(f.repo, 'untracked-service.js');
  fs.writeFileSync(untracked, 'changed after dispatch\n');
  const receipt = await f.record(assigned);
  const dirtyRound = JSON.parse(fs.readFileSync(receipt.verificationPath, 'utf8')).rounds[receipt.roundIndex];
  assert.deepEqual(dirtyRound.dirtyPaths, []);
  assert.notEqual(dirtyRound.revision.dirtySha256, f.group.revision.dirtySha256);
  assert.equal(f.summarize(1, 'unreviewed-working-changes').counts['not-run'], 1);
  fs.unlinkSync(untracked);
  await f.record(assigned);
  const other = path.join(f.temp, 'other-worktree');
  f.git('worktree', 'add', '--detach', '-q', other, f.group.revision.head);
  save(f.templateFile, { ...f.template, target: { ...f.template.target, workDir: other } });
  assert.match(f.usePlan(2, '--template', f.templateFile), /workDir/);
  save(f.templateFile, f.template);

  fs.writeFileSync(path.join(f.repo, f.group.scenarios[0].feature), '@SS-21\nScenario: replacement\n');
  fs.writeFileSync(f.source, 'committed change\n');
  f.commit();
  const head = f.git('rev-parse', 'HEAD');
  assert.match(invoke(2, 'parallel-plan', '--plan', f.planFile, '--report'), /revision/i);
  assert.match(f.usePlan(2, '--template', f.templateFile), /revision/i);
  assert.match(f.usePlan(1, '--assignment', f.assignedFile), /revision/i);
  const historical = JSON.parse(invoke(0, 'parallel-summary', '--assignment', f.assignedFile,
    '--output-dir', path.join(f.temp, 'historical')));
  assert.equal(historical.eligibleForReview, true);
  await f.record({ ...assigned, target: { ...assigned.target, head } });
  const changedSubmission = f.summarize(1, 'unreviewed-head');
  assert.equal(changedSubmission.eligibleForReview, false);
  assert.equal(changedSubmission.counts['not-run'], 1);
});

test('old v2 records cannot turn an ID absent at the recorded commit into passing evidence', async t => {
  const f = fixture(t);
  const a = JSON.parse(f.usePlan(0, '--template', f.templateFile));
  await f.record(a);
  // Older recorders trusted the explicit ID in <feature>::<ID>.
  f.plan.contractVersion = 2;
  delete f.plan.scope;
  f.group.scenarios[0].id = 'SS-99';
  save(f.planFile, f.plan);
  a.scenarios = f.group.scenarios;
  a.approvedPlan.sha256 = createHash('sha256').update(fs.readFileSync(f.planFile)).digest('hex');
  save(f.assignedFile, a);
  const verification = path.join(f.template.outputDir, 'verification.json');
  const doc = JSON.parse(fs.readFileSync(verification));
  doc.rounds[0].scenarios[0].ids = ['SS-99'];
  save(verification, doc);
  const resultPath = path.join(path.dirname(f.assignedFile), 'result.json');
  const result = JSON.parse(fs.readFileSync(resultPath));
  result.scenarios[0].id = 'SS-99';
  result.approvedPlanSha256 = a.approvedPlan.sha256;
  save(resultPath, result);
  fs.writeFileSync(path.join(f.repo, a.scenarios[0].feature), '@SS-99\nScenario: added later\n');
  f.commit();
  const summary = f.summarize(1, 'stale-scenario');
  assert.equal(summary.counts['not-run'], 1);
  assert.match(summary.issues.join('\n'), /SS-99/);
});

test('dirty candidate dispatch rejects changes of content even with the same HEAD and dirty path list', t => {
  const f = fixture(t);
  fs.writeFileSync(f.source, 'reviewed dirty contents\n');
  f.group.revision = f.revision();
  assert.match(f.group.revision.dirtySha256, /^[a-f0-9]{64}$/);
  save(f.planFile, f.plan);
  assert.ok(f.usePlan(0, '--report').includes(f.group.revision.dirtySha256));
  assert.match(f.usePlan(2, '--template', f.templateFile), /dirty|revision/i);
  f.template.target.dirtyPaths = ['src/amount.txt'];
  save(f.templateFile, f.template);
  const assigned = JSON.parse(f.usePlan(0, '--template', f.templateFile));
  save(f.assignedFile, assigned);
  assert.deepEqual(JSON.parse(f.usePlan(0, '--assignment', f.assignedFile)).issues, []);
  fs.writeFileSync(f.source, 'other dirty contents\n');
  assert.match(f.usePlan(2, '--template', f.templateFile), /revision/i);
  assert.match(f.usePlan(1, '--assignment', f.assignedFile), /revision/i);
});

test('plan and recording reject scenario IDs absent from the tested feature', async t => {
  const f = fixture(t);
  const scenario = f.group.scenarios[0];
  const { head } = f.group.revision;
  const assigned = JSON.parse(f.usePlan(0, '--template', f.templateFile));
  scenario.id = 'SS-99';
  save(f.planFile, f.plan);
  assert.match(f.usePlan(2, '--report'), /SS-99/);
  assert.match(f.usePlan(2, '--template', f.templateFile), /SS-99/);
  save(f.assignedFile, assigned);
  assert.match(f.usePlan(1, '--assignment', f.assignedFile), /SS-99/);
  const verify = localVerification(t, f.repo, f.template.outputDir);
  const record = (selection, scope = ['--base', 'HEAD']) =>
    verify(0, '--record', '--regression-scenarios', selection, ...scope);
  assert.match(invokeFrom(f.repo, 2, 'verification', '--record', '--dir', f.template.outputDir,
    '--regression-scenarios', scenario.feature + '::SS-99', '--base', 'HEAD'), /SS-99/);
  assert.equal(fs.existsSync(path.join(f.template.outputDir, 'verification.json')), false);
  const file = path.join(f.repo, scenario.feature);
  fs.writeFileSync(file, '@SS-99\nDémonstration: legacy title\n@SS-77\nNotes: instructions\n@SS-78\nGiven data: one item\n@SS-79\n');
  f.commit();
  await assert.rejects(record(scenario.feature + '::SS-99', ['--head', head, '--base', head]), /SS-99/);
  const historical = await record(scenario.feature + '::SS-13', ['--head', head, '--commits', head]);
  assert.deepEqual(historical.commits.map(commit => commit.sha), [head]);
  assert.deepEqual(historical.scenarios[0].ids, ['SS-13']);
  f.group.revision = f.revision();
  save(f.planFile, f.plan);
  assert.match(f.usePlan(0, '--report'), /SS-99/);
  assert.deepEqual((await record(scenario.feature + '::SS-99')).scenarios[0].ids, ['SS-99']);
  assert.deepEqual((await record(scenario.feature)).scenarios[0].ids, ['SS-99']);
  const missingIds = ['SS-77', 'SS-78', 'SS-79'];
  await assert.rejects(record(scenario.feature + '::' + missingIds.join(',')), error => {
    for (const id of missingIds) assert.match(error.message, new RegExp(id));
    return true;
  });
  f.plan.groups = missingIds.map((id, index) => ({
    ...f.group, groupId: 'group-' + (index + 1), scenarios: [{ ...scenario, id }],
  }));
  save(f.planFile, f.plan);
  const reportError = f.usePlan(2, '--report');
  for (const id of missingIds) {
    assert.match(reportError, new RegExp(id));
  }
});

test('dispatch and summary use the physical checkout when directory names differ only in case', async t => {
  const f = fixture(t);
  const other = path.join(f.temp, 'Product');
  const assigned = JSON.parse(f.usePlan(0, '--template', f.templateFile));
  const target = { ...assigned.target, workDir: other };
  save(f.templateFile, { ...f.template, target });
  if (fs.existsSync(other)) {
    // Both spellings resolve to the same existing directory on this filesystem.
    await f.record(JSON.parse(f.usePlan(0, '--template', f.templateFile)));
    assert.equal(f.summarize(0, 'case-alias').eligibleForReview, true);
    return;
  }
  fs.cpSync(f.repo, other, { recursive: true });
  assert.match(f.usePlan(2, '--template', f.templateFile), /workDir/);
  await f.record({ ...assigned, target });
  assert.match(f.summarize(1, 'other-checkout').issues.join('\n'), /workDir/);

  f.plan.groups.push({ ...f.group, groupId: 'other', repo: other });
  save(f.planFile, f.plan);
  fs.writeFileSync(path.join(other, 'changed.txt'), 'changed after review');
  assert.match(f.usePlan(2, '--report'), /Candidate revision changed for group other/);
});

test('v1 plan records remain readable and fresh dispatch requires a candidate-bound plan', async t => {
  const f = fixture(t);
  f.plan.contractVersion = 1;
  delete f.plan.scope;
  delete f.group.revision;
  save(f.planFile, f.plan);
  const sha256 = createHash('sha256').update(fs.readFileSync(f.planFile)).digest('hex');
  await f.record({ ...f.template, scenarios: f.group.scenarios, approvedPlan: { path: f.planFile, sha256 } }, false);
  for (const args of [['--template', f.templateFile], ['--report'], ['--assignment', f.assignedFile]]) {
    assert.match(f.usePlan(2, ...args), /v1.*revision/i);
  }
  const summary = f.summarize(0, 'legacy');
  assert.equal(summary.eligibleForReview, true);
  assert.match(summary.limitation, /v1.*candidate/i);
  assert.match(fs.readFileSync(path.join(f.temp, 'legacy', 'SUMMARY.md'), 'utf8'), /v1.*candidate/i);
});

test('v2 results remain reviewable but cannot be dispatched without declaring the selection scope', async t => {
  const f = fixture(t);
  f.plan.contractVersion = 2;
  delete f.plan.scope;
  save(f.planFile, f.plan);
  const sha256 = createHash('sha256').update(fs.readFileSync(f.planFile)).digest('hex');
  await f.record({ ...f.template, scenarios: f.group.scenarios, approvedPlan: { path: f.planFile, sha256 } });
  for (const args of [['--template', f.templateFile], ['--report'], ['--assignment', f.assignedFile]]) {
    assert.match(f.usePlan(2, ...args), /v2.*batch selection/);
  }
  const history = f.summarize(0, 'historical-v2');
  assert.equal(history.eligibleForReview, true);
  assert.match(history.limitation, /v2.*batch selection/);
});
