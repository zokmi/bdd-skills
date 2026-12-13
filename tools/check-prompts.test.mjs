import test from 'node:test';
import assert from 'node:assert/strict';
import { checkPrompts, limits, measure, workspace } from './check-prompts.mjs';

test('prompt budgets include discovery, role-specific paths and repeated API workers', () => {
  const docs = workspace();
  const { totals } = measure(docs);
  assert.deepEqual(checkPrompts(docs, totals, limits), []);
  assert.equal(totals.threeApiGroups, totals.dispatch + 3 * totals.api + totals.summary);
  assert.deepEqual(Object.keys(totals).sort(), Object.keys(limits).sort());
  const errors = checkPrompts(new Map(), { ...totals, entry: limits.entry + 1 }, limits);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /entry/);
});

test('prompt checks detect broken references, stale sections, copied blocks and coordinator leakage', () => {
  const prefix = 'skills/bdd-local-test/references/';
  const paragraph = 'Repeated text '.repeat(14);
  const docs = new Map([
    [prefix + 'parallel-worker.md', '[x](missing.md) [y](parallel-summary.md#missing)\n\n' + paragraph],
    [prefix + 'parallel-summary.md', '# Summary\n\n' + paragraph],
  ]);
  const errors = checkPrompts(docs, {}, {});
  for (const pattern of [/missing skills/, /unknown anchor/, /Repeated paragraph/, /coordinator/]) {
    assert.ok(errors.some(error => pattern.test(error)), errors.join('\n'));
  }
});

test('standalone preparation routes reach target checks and keep execution and cleanup distinct', () => {
  const docs = workspace();
  const from = name => docs.get('skills/bdd-' + name + '/SKILL.md');
  for (const role of ['environment-prepare', 'fixture-prepare']) {
    assert.ok(from('local-test').includes('../bdd-' + role + '/SKILL.md'));
    assert.ok(from(role).includes('environment-confirmation.md'));
  }
  assert.ok(from('environment-prepare').includes('service-launch.md'));
  assert.ok(from('fixture-prepare').includes('fixture-retention.md'));
  assert.ok(!from('fixture-prepare').includes('service-launch.md'));
});

test('recovery and issue routing stay independent of worker instructions', () => {
  const docs = workspace();
  const prefix = 'skills/bdd-local-test/references/';
  const links = name => [...docs.get(prefix + name + '.md').matchAll(/\]\(([^)#]+)/g)].map(match => match[1]);
  assert.ok(links('parallel-followup').includes('resume-run.md'));
  assert.ok(links('resume-run').includes('parallel-scheduling.md'));
  assert.ok(links('execution-order').includes('stage-writeback.md'));
  assert.ok(links('fix-and-retest').includes('parallel-rerun.md'));
  assert.ok(!links('parallel-rerun').includes('fix-and-retest.md'));
  docs.set(prefix + 'local-execution.md', '[accidental handoff](execution-mode.md)');
  assert.ok(checkPrompts(docs, {}, {}).some(error => error.includes('coordinator')));
});

test('pre-split baselines count scheduling in the original dispatch contract', () => {
  const prefix = 'skills/bdd-local-test/references/';
  const docs = workspace();
  for (const name of ['parallel-assignment', 'parallel-scheduling', 'resume-run', 'stage-writeback']) {
    docs.delete(prefix + name + '.md');
  }
  const { totals, sizes } = measure(docs, true, true);
  assert.equal(totals.continueDispatch, totals.dispatch + sizes.get(prefix + 'parallel-followup.md').tokens);
  assert.equal(totals.issueStage, sizes.get(prefix + 'execution-order.md').tokens);
  assert.throws(() => measure(docs), /Missing prompt/);
});

test('worker routes charge optional setup and evidence only when loaded', () => {
  const docs = workspace();
  const prefix = 'skills/bdd-local-test/references/';
  const { totals, sizes } = measure(docs);
  const details = [
    ['apiSetup', 'api', 'api-example', 'test-kit-api'],
    ['databaseSetup', 'database', 'sql-examples', 'test-kit-sql'],
    ['isolatedBrowser', 'browser', 'playwright-isolated', 'worktree-playwright'],
  ];
  for (const [full, basic, name, parent] of details) {
    const file = name + '.md';
    assert.ok(docs.get(prefix + parent + '.md').includes('(' + file + ')'));
    assert.equal(totals[full] - totals[basic], sizes.get(prefix + file).tokens);
    docs.delete(prefix + file);
  }
  const evidence = prefix + 'worker-evidence.md';
  assert.equal(totals.uiEvidence - totals.ui, sizes.get(evidence).tokens + totals.isolatedBrowser - totals.browser);
  docs.delete(evidence);
  const old = measure(docs, false, true).totals;
  for (const [full, basic] of details) assert.equal(old[full], old[basic]);
  assert.equal(old.uiEvidence, old.ui);
  assert.throws(() => measure(docs), /Missing prompt/);
});
