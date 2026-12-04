import { contractExample } from './contract-example.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { summarize as collectSummary } from '../scripts/lib/parallel-summary.mjs';

const cli = fileURLToPath(new URL('../scripts/bdd.mjs', import.meta.url));

test('summary adopts a recorded round and rejects the same result when its evidence disappears', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-summary-flow-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'product');
  const output = path.join(tmp, 'group');
  const attempt = path.join(output, 'coordination', 'attempt-1');
  fs.mkdirSync(repo);
  fs.mkdirSync(attempt, { recursive: true });
  const [assignment, result] = ['assignment', 'result'].map(contractExample);
  const scenario = assignment.scenarios[0];
  const feature = path.join(repo, scenario.feature);
  fs.mkdirSync(path.dirname(feature), { recursive: true });
  fs.writeFileSync(feature, 'Feature: Checkout\n@' + scenario.id + ' @#1 @API\nScenario: Complete order\n');
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '--template=');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-qm', 'feature');
  function run(code, ...args) {
    const res = spawnSync(process.execPath, [cli, ...args], { cwd: repo, encoding: 'utf8' });
    assert.equal(res.status, code, res.stderr || res.stdout);
    return JSON.parse(res.stdout);
  }
  const head = git('rev-parse', 'HEAD');
  const round = run(0, 'verification', '--record', '--dir', output, '--commits', head,
    '--changed-scenarios', scenario.feature, '--passed', '1');
  assert.equal(round.head, head);
  assert.deepEqual(round.scenarios[0].ids, [scenario.id]);
  assert.equal(run(0, 'verification', '--check', '--dir', output).verdict, 'current');

  Object.assign(assignment.target, { repo, workDir: repo, head });
  assignment.outputDir = output;
  result.artifacts.masking = null;
  result.scenarios[0].evidence = ['observation.txt'];
  const record = path.join(attempt, 'assignment.json');
  fs.writeFileSync(record, JSON.stringify(assignment));
  fs.writeFileSync(path.join(attempt, 'result.json'), JSON.stringify(result));
  fs.writeFileSync(path.join(output, 'REPORT.md'), 'Test report');
  const evidence = path.join(output, 'observation.txt');
  fs.writeFileSync(evidence, 'Order completed');
  function summarize(code, name) {
    const dir = path.join(tmp, name);
    const summary = run(code, 'parallel-summary', '--assignment', record, '--output-dir', dir);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'summary.json'), 'utf8')), summary);
    return summary;
  }
  const accepted = summarize(0, 'accepted');
  assert.equal(accepted.eligibleForReview, true);
  assert.equal(accepted.counts.passed, 1);
  fs.unlinkSync(evidence);
  const incomplete = summarize(1, 'incomplete');
  assert.equal(incomplete.eligibleForReview, false);
  assert.equal(incomplete.counts['not-run'], 1);
  result.scenarios[0].evidence = ['REPORT.md#ss-13'];
  fs.writeFileSync(path.join(attempt, 'result.json'), JSON.stringify(result));
  const collect = () => collectSummary([record], path.join(tmp, 'review'));
  const missingSection = collect();
  assert.equal(missingSection.counts['not-run'], 1);
  assert.match(missingSection.issues.join('\n'), /REPORT\.md#ss-13/);
  fs.writeFileSync(path.join(output, 'REPORT.md'), '### SS-13\nObserved order completion\n');
  assert.equal(collect().eligibleForReview, true);

  const report = path.join(output, 'REPORT.md');
  const fragments = Array.from({ length: 100 }, (_, i) => 'row-' + i);
  const page = fragments.map(id => '## ' + id + '\nObserved order completion.').join('\n');
  fs.writeFileSync(report, page);
  fs.writeFileSync(path.join(output, 'other.md'), '## Details');
  result.scenarios[0].evidence = ['./REPORT.md#row-0', 'other.md#details', ...fragments.map(id => 'REPORT.md#' + id)];
  fs.writeFileSync(path.join(attempt, 'result.json'), JSON.stringify(result));
  let reportStats = 0;
  const lstat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', function(file, ...args) {
    if (file === report) reportStats++;
    return lstat.call(this, file, ...args);
  });
  const large = collect();
  assert.equal(large.eligibleForReview, true, large.issues.join('\n'));
  // One required report, two distinct spellings, a final resolution and a path
  // check after hashing the opened descriptor, regardless of the 100 fragments.
  assert.equal(reportStats, 5, 'each report spelling and the final digest are checked once');
  result.scenarios[0].evidence.push('REPORT.md#missing-final-anchor');
  fs.writeFileSync(path.join(attempt, 'result.json'), JSON.stringify(result));
  assert.match(collect().issues.join('\n'), /REPORT\.md#missing-final-anchor/);
  result.scenarios[0].evidence.pop();
  fs.writeFileSync(path.join(attempt, 'result.json'), JSON.stringify(result));
  let changed = false;
  const open = fs.openSync;
  let reportFd;
  t.mock.method(fs, 'openSync', function(file, ...args) {
    const fd = open.call(this, file, ...args);
    if (file === report) reportFd = fd;
    return fd;
  });
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', function(file, ...args) {
    const data = read.call(this, file, ...args);
    if (typeof file === 'number' && file === reportFd && !changed) {
      changed = true;
      fs.writeFileSync(report, page.replaceAll('completion', 'revocation'));
    }
    return data;
  });
  const stale = collect();
  assert.equal(changed, true, 'the report was modified after its descriptor supplied the selected sections');
  assert.equal(stale.counts['not-run'], 1);
  assert.match(stale.issues.join('\n'), /changed.*REPORT\.md/i);
});
