import test from 'node:test';
import assert from 'node:assert/strict';
import { promptEntries, decodePrompts, createMeter, checkPrompts, limits, measure, workspace } from './check-prompts.mjs';

const originals = workspace();
const meter = createMeter();

test('選測、備料與 UI 執行共用代表列規則，保留逐列驗收與局部復跑', () => {
  const refs = 'skills/bdd-local-test/references/';
  for (const file of [refs + 'scenario-planning.md', refs + 'execution-ui.md',
    'skills/bdd-fixture-prepare/SKILL.md', 'skills/bdd-test-plan/SKILL.md']) {
    assert.match(originals.get(file), /\(.*ui-first-row\.md\)/, file);
  }
  const rules = originals.get(refs + 'ui-first-row.md');
  for (const term of ['正式列', '選項', '真實操作', '未執行', '獨立列繼續', '產品失敗', '逐列', '寫入結果不明']) {
    assert.ok(rules.includes(term), term);
  }
});

test('撰寫、獨立審查及選測共用業務規則反例分析', () => {
  const refs = 'skills/bdd-local-test/references/';
  const coverage = originals.get(refs + 'scenario-coverage.md');
  for (const term of ['前置條件', '不變量', '後置條件', '錯誤實作', '反例']) {
    assert.ok(coverage.includes(term), term);
  }
  for (const file of ['skills/bdd-scenario-authoring/SKILL.md', refs + 'feature-guide.md',
    'skills/bdd-scenario-audit/references/reviewer.md', refs + 'execution-scope-review.md',
    refs + 'scenario-planning.md', refs + 'scenario-reviewer.md']) {
    assert.match(originals.get(file), /反例.*scenario-coverage\.md/, file);
  }
  assert.ok(originals.get('skills/bdd-test-plan/SKILL.md').includes('scenario-planning.md)'));
});

test('報告與兩道審核共用逐項證據分類', () => {
  const refs = 'skills/bdd-local-test/references/';
  const rules = originals.get(refs + 'reporting.md');
  for (const name of ['Tested', 'Trusted', 'Not applicable', 'Proven']) {
    assert.ok(rules.includes('| ' + name + ' |'), name);
  }
  for (const file of ['skills/bdd-result-audit/SKILL.md', refs + 'issue-reply-criteria.md']) {
    assert.ok(originals.get(file).includes('reporting.md#證據分類)'), file);
  }
  assert.ok(originals.get('skills/bdd-issue-reply-audit/SKILL.md').includes('issue-reply-criteria.md)'));
});

test('review gates link the same failure contract without replacing the scenario issue format', () => {
  const refs = 'skills/bdd-local-test/references/';
  const files = ['scenario-review', 'scenario-reviewer', 'execution-scope-review', 'approved-plan-review',
    'quality-gate', 'screenshot-review', 'result-report-review', 'issue-consistency-review', 'issue-reply',
    'archive-predelivery', 'develop-merge'].map(name => refs + name + '.md');
  for (const name of ['local-test', 'test-plan', 'scenario-audit', 'result-audit', 'issue-reply-audit',
    'ui-design-spec', 'verification-check']) files.push('skills/bdd-' + name + '/SKILL.md');
  for (const file of files) assert.ok(originals.get(file)?.includes('review-failure.md)'), file);
  const contract = originals.get(refs + 'review-failure.md');
  for (const field of ['reviewFailures', 'reason', 'codeEvidence', 'snippet', 'evidenceGap', 'review-check']) {
    assert.ok(contract.includes(field), field);
  }
  assert.match(originals.get(refs + 'scenario-reviewer.md'), /issues[\s\S]+reviewFailures/);
});

test('prompt budgets include discovery, role-specific paths and repeated API workers', () => {
  const docs = new Map(originals);
  const { totals } = measure(docs, false, false, meter);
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
  const docs = new Map(originals);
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
  const docs = new Map(originals);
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
  const docs = new Map(originals);
  for (const name of ['parallel-assignment', 'parallel-scheduling', 'resume-run', 'stage-writeback']) {
    docs.delete(prefix + name + '.md');
  }
  const { totals, sizes } = measure(docs, true, true, meter);
  assert.equal(totals.continueDispatch, totals.dispatch + sizes.get(prefix + 'parallel-followup.md').tokens);
  assert.equal(totals.issueStage, sizes.get(prefix + 'execution-order.md').tokens);
  assert.throws(() => measure(docs, false, false, meter), /Missing prompt/);
});

test('worker routes charge optional setup and evidence only when loaded', () => {
  const docs = new Map(originals);
  const prefix = 'skills/bdd-local-test/references/';
  const { totals, sizes } = measure(docs, false, false, meter);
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
  assert.equal(totals.uiEvidence - totals.uiScreenshots, sizes.get(evidence).tokens + totals.isolatedBrowser - totals.browser);
  docs.delete(evidence);
  docs.delete(prefix + 'execution-screenshots.md');
  const old = measure(docs, false, true, meter).totals;
  for (const [full, basic] of details) assert.equal(old[full], old[basic]);
  assert.equal(old.uiEvidence, old.ui);
  assert.throws(() => measure(docs, false, false, meter), /Missing prompt/);
});


test('per-comparison meter reuses only exact text and keeps discovery separate', () => {
  let calls = 0;
  const count = createMeter(value => { calls++; return [...value]; });
  const path = 'skills/example/SKILL.md';
  const text = '\uFEFF---\nname: 例\ndescription: 🧪\n---\nname: ignored';
  const first = count(path, text);
  assert.equal(first.chars, [...text].length);
  assert.equal(first.discovery, [...'name: 例\ndescription: 🧪'].length);
  assert.equal(first.tokens, first.chars);
  assert.equal(count(path, text), first);
  assert.equal(calls, 2);
  assert.ok(Object.isFrozen(first));
  assert.equal(count('other.md', text).discovery, 0);
  assert.equal(calls, 3);
  assert.equal(count(path, text + '!').tokens, first.tokens + 1);
  assert.equal(calls, 5);
  const docs = new Map(originals);
  const a = measure(docs, false, false, count);
  const previous = calls;
  const b = measure(docs, false, true, count);
  assert.equal(calls, previous);
  assert.deepEqual(a.totals, b.totals);
  a.sizes.clear();
  assert.equal(b.sizes.size, docs.size);
});


test('historical prompts share blobs and reject corrupt tree or batch data', () => {
  const oid = 'f'.repeat(40), second = 'a'.repeat(64);
  const a = 'skills/a/SKILL.md', b = 'skills/b/references/x\ty.md';
  const tree = '100644 blob ' + oid + '\t' + a + '\0';
  const entries = promptEntries(tree + tree.replace(a, b) + tree.replace(a, 'other.txt'));
  assert.deepEqual([...entries], [[oid, [a, b]]]);
  assert.ok(promptEntries(tree.replace(oid, second)).has(second));
  for (const bad of ['missing', tree.replace('100644', '120000'), tree.replace('blob', 'tree'), tree.replace(oid, '1')]) {
    assert.throws(() => promptEntries(bad), /Invalid Git/);
  }
  const batch = oid + ' blob 5\n單\r\n\n';
  assert.deepEqual([...decodePrompts(entries, Buffer.from(batch))], [[a, '單\n'], [b, '單\n']]);
  for (const bad of ['', batch.slice(0,-1), batch + 'extra', batch.replace(oid, second),
      batch.replace('blob','tree'), batch.replace('5','-1'), batch.replace('5','9'), batch.replace('5','2.5')]) {
    assert.throws(() => decodePrompts(entries, Buffer.from(bad)), /Git/);
  }
});


test('prompt anchors understand repeated headings, encoded links and fenced examples', () => {
  const file = 'skills/a/SKILL.md';
  const ref = 'skills/a/references/說 明.md';
  const link = 'references/' + encodeURIComponent('說 明.md');
  const docs = new Map([[file, ['# Local', '[here](#local)', '[x](' + link + '#%E6%B8%AC%E8%A9%A6)',
    '[x](' + link + '#測試-1)', '[x](' + link + '#測試-2)', '[x](' + link + '#last-title)',
    '[remote](//example.com/path.md)', '[empty](references/empty.md)'].join('\n')],
    [ref, ['# 測試', '  ## 測試 ###', '### 測試', '~~~js', '# hidden', '~~~',
      '````sh', '```', '# hidden2', '````', '## Last Title'].join('\n')],
    ['skills/a/references/empty.md', '']]);
  assert.deepEqual(checkPrompts(docs, {}, {}), []);
  docs.set(file, '[x](' + link + '#hidden) [x](' + link + '#hidden2) [x](bad%ZZ.md) [y](#bad%)');
  const errors = checkPrompts(docs, {}, {});
  assert.equal(errors.filter(e => e.includes('unknown anchor')).length, 2);
  assert.equal(errors.filter(e => e.includes('invalid link encoding')).length, 2);
});


test('each hot document has an independent ceiling and old releases can lack optional routes', () => {
  const docs = new Map(originals);
  const { totals, sizes } = measure(docs, false, false, meter);
  for (const [route, name] of [
    ['readiness','run-query'], ['coordination','run-coordination'], ['insights','run-insights'],
    ['workerIntake','parallel-worker'], ['workerResult','parallel-worker-result'],
    ['dispatchEntry','parallel-bdd'], ['adoption','parallel-followup'], ['handoff','parallel-assignment'],
    ['targetCheck','environment-confirmation'], ['serviceLaunch','service-launch'],
  ]) {
    const file = 'skills/bdd-local-test/references/' + name + '.md';
    assert.equal(totals[route], sizes.get(file).tokens);
    assert.equal(checkPrompts(new Map(), { [route]: limits[route] + 1 }, limits).length, 1);
  }
  docs.delete('skills/bdd-local-test/references/run-query.md');
  assert.equal(measure(docs, false, true, meter).totals.readiness, undefined);
  assert.throws(() => measure(docs, false, false, meter), /Missing prompt for readiness/);
});

test('run routes load setup, write, recovery and timing only on demand', () => {
  const docs = new Map(originals);
  const prefix = 'skills/bdd-local-test/references/';
  const file = name => prefix + 'run-' + name + '.md';
  const { totals, sizes } = measure(docs, false, false, meter);
  const parts = ['needs', 'observation', 'registry', 'write', 'recovery', 'clock'];
  const size = name => sizes.get(file(name)).tokens;
  assert.equal(totals.claimRun, size('query') + size('coordination'));
  assert.equal(totals.setupRun, totals.claimRun + size('registry') + size('observation'));
  assert.equal(totals.writeRun, totals.claimRun + size('write'));
  assert.equal(totals.recoverRun, totals.claimRun + size('recovery'));
  assert.equal(totals.timedRun, totals.claimRun + size('clock') + size('insights'));
  assert.equal(totals.allRunGuides, totals.claimRun + size('insights') + parts.reduce((n, p) => n + size(p), 0));
  assert.match(docs.get(file('query')), /--gap-limit/);
  assert.match(docs.get(file('insights')), /--stats.*waitStats/);
  for (const [guide, flags] of Object.entries({
    recovery: ['--action', 'matched'], needs: ['--affected-offset', 'affectedOmitted'],
    insights: ['--slow-limit', 'slowOmitted', '--phases', 'phaseStats'],
  })) {
    for (const flag of flags) {
      assert.ok(docs.get(file(guide)).includes(flag), flag);
      if (flag.startsWith('--')) assert.ok(!docs.get(file('query')).includes(flag), flag);
    }
  }
  for (const flag of ['owner', 'resource-type', 'access', 'needs-limit', 'needs-offset', 'affected-limit']) {
    assert.ok(docs.get(file('needs')).includes('--' + flag), flag);
  }
  assert.match(docs.get(file('query')), /summary --role coordinator --brief --limit 3/);
  assert.doesNotMatch(docs.get(file('query')), /begin-write|first-operation|000000000000/);
  assert.match(docs.get(file('write')), /begin-write[\s\S]*resolve-write/);
  assert.match(docs.get(file('recovery')), /interrupt[\s\S]*resource-release[\s\S]*`release`/);
  for (const part of parts) {
    const parent = ['observation', 'needs'].includes(part) ? 'query' : 'coordination';
    assert.ok(docs.get(file(parent)).includes('(run-' + part + '.md)'));
    const worker = new Map([[prefix + 'parallel-worker.md', '[bad](run-' + part + '.md)']]);
    assert.ok(checkPrompts(worker, {}, {}).some(error => error.includes('coordinator')));
    docs.delete(file(part));
  }
  const legacy = measure(docs, false, true, meter).totals;
  assert.equal(legacy.setupRun, legacy.claimRun);
  assert.equal(legacy.allRunGuides, legacy.claimRun + legacy.insights);
  assert.throws(() => measure(docs, false, false, meter), /Missing prompt/);
});

test('preparation routes separate confirmed reuse, service verification and shared writes', () => {
  const docs = new Map(originals);
  const ref = name => 'skills/bdd-local-test/references/' + name + '.md';
  const { totals, sizes } = measure(docs, false, false, meter);
  const cost = name => sizes.get(ref(name)).tokens;
  assert.equal(totals.recheckService, totals.reuse + cost('service-readiness'));
  assert.equal(totals.launch, totals.recheckService + cost('service-launch'));
  assert.equal(totals.fixtureSequence, totals.fixtures + cost('fixture-sequence'));
  assert.equal(totals.fixtures, sizes.get('skills/bdd-fixture-prepare/SKILL.md').tokens +
    totals.targetCheck + cost('fixture-lookup'));
  assert.ok(docs.get('skills/bdd-fixture-prepare/SKILL.md').includes('fixture-lookup.md'));
  assert.match(docs.get(ref('service-data-preparation')), /--needs.*run-needs/);
  assert.match(docs.get(ref('fixture-lookup')), /begin-write.*resolve-write/);
  assert.match(docs.get(ref('service-startup')), /service-readiness.md/);
  assert.doesNotMatch(docs.get(ref('fixture-lookup')), /service-launch|run-registry/);
  for (const name of ['fixture-lookup', 'fixture-sequence', 'service-readiness']) docs.delete(ref(name));
  const old = measure(docs, false, true, meter).totals;
  assert.equal(old.fixtures, old.fixtureSequence);
  assert.equal(old.reuse, old.recheckService);
  assert.equal(old.prepareAll, old.data + old.service);
  assert.throws(() => measure(docs, false, false, meter), /Missing prompt/);
});

test('UI and resource handoff routes charge conditional guides once and keep workers isolated', () => {
  const docs = new Map(originals);
  const ref = name => 'skills/bdd-local-test/references/' + name + '.md';
  const { totals, sizes } = measure(docs, false, false, meter);
  const cost = name => sizes.get(ref(name)).tokens;
  assert.equal(totals.uiScreenshots - totals.ui, cost('execution-screenshots'));
  assert.equal(totals.uiExceptions - totals.uiEvidence, cost('execution-exceptions'));
  assert.equal(totals.executionAll, totals.commonExecution + cost('execution-exceptions'));
  assert.equal(totals.resourceHandoff, totals.readiness + cost('run-needs'));
  assert.match(docs.get(ref('run-needs')), /--resource.*affectedOmitted/s);
  assert.match(docs.get(ref('execution-ui')), /execution-screenshots\.md/);
  assert.match(docs.get(ref('local-execution')), /execution-exceptions\.md/);
  assert.match(docs.get(ref('execution-exceptions')), /@模擬.*阻塞/);
  assert.match(docs.get(ref('execution-screenshots')), /screenshot-masking\.md/);
  for (const name of ['execution-screenshots', 'execution-exceptions', 'test-kit-api']) {
    const leak = new Map([[ref(name), '[coordinator](run-needs.md)']]);
    assert.ok(checkPrompts(leak, {}, {}).some(error => error.includes('coordinator')));
  }
  for (const name of ['execution-screenshots', 'execution-exceptions', 'run-needs']) docs.delete(ref(name));
  const old = measure(docs, false, true, meter).totals;
  assert.equal(old.uiScreenshots, old.ui);
  assert.equal(old.uiExceptions, old.uiEvidence);
  assert.equal(old.resourceHandoff, old.readiness);
  assert.throws(() => measure(docs, false, false, meter), /Missing prompt/);
});

test('dispatch routes charge the requested generator and keep checks independent', () => {
  const docs = new Map(originals);
  const ref = name => 'skills/bdd-local-test/references/' + name + '.md';
  const { totals, sizes } = measure(docs, false, false, meter);
  const common = totals.dispatchEntry + totals.dispatchCheck + totals.handoff;
  const contract = docs.get(ref('parallel-bdd-contract'));
  assert.match(contract, /--assignment.*[\s\S]*issueCount.*approvedPlan.sha256/);
  assert.doesNotMatch(contract, /--templates?\b/);
  assert.match(docs.get(ref('dispatch-batch')), /--templates .*--dispatch-order .*--output-dir/);
  assert.match(docs.get(ref('dispatch-single')), /--template .*--output /);
  assert.match(docs.get(ref('run-needs')), /--affected-limit/);
  assert.equal(totals.dispatch, common + sizes.get(ref('dispatch-batch')).tokens);
  assert.equal(totals.singleDispatch, common + sizes.get(ref('dispatch-single')).tokens);
  assert.equal(totals.allDispatch, totals.dispatch + totals.singleDispatch - common);
  for (const name of ['dispatch-batch', 'dispatch-single']) {
    assert.ok(contract.includes('(' + name + '.md)'));
    assert.match(docs.get(ref(name)), /parallel-bdd-contract.md#派工前核對/);
    const leak = new Map([[ref('parallel-worker'), '[bad](' + name + '.md)']]);
    assert.ok(checkPrompts(leak, {}, {}).some(error => error.includes('coordinator')));
    docs.delete(ref(name));
  }
  const old = measure(docs, false, true, meter).totals;
  assert.equal(old.dispatch, old.singleDispatch);
  assert.equal(old.allDispatch, old.dispatch);
  assert.throws(() => measure(docs, false, false, meter), /Missing prompt/);
});
