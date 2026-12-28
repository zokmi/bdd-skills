import assert from 'node:assert/strict';
import childProcess, { execFile, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { promisify } from 'node:util';
import { captureEvidence } from '../scripts/lib/evidence-screenshot.mjs';
import { sourceFiles } from '../scripts/lib/archive-pack.mjs';
import { maskCommand } from '../scripts/lib/mask-evidence.mjs';
import { archiveCommandJson } from './archive-command-fixture.mjs';
import { compactGitignoreResult, ensureGitignore } from '../scripts/lib/gitignore.mjs';
import { resolveNewOutput } from '../scripts/lib/write-new-file.mjs';
import { copyEmptyGitDir } from './empty-git-fixture.mjs';
import { runCli } from '../scripts/bdd.mjs';
import { checkRelease } from '../../../tools/check-release.mjs';
import { checkSkillFiles } from '../../../tools/check-skill-files.mjs';
import { attachmentErrors, checkReviewFailures } from '../scripts/lib/review-check.mjs';

const cli = fileURLToPath(new URL('../scripts/bdd.mjs', import.meta.url));
const compatibilityCli = fileURLToPath(new URL('../scripts/bdd.cjs', import.meta.url));

function reviewExample(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-review-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const doc = fs.readFileSync(new URL('../references/review-failure.md', import.meta.url), 'utf8');
  const receipt = JSON.parse(doc.split('```json')[1].split('```')[0]);
  const [row] = receipt.reviewFailures;
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src/refund.ts'), '\r\n'.repeat(41) + '  if (order.shipped) return rejectRefund();\r\n');
  const check = change => checkReviewFailures({ reviewFailures: [{ ...row, ...change }] }, root, row.version);
  return { root, receipt, row, check };
}

test('review-check verifies the documented receipt and rejects incomplete or stale evidence', t => {
  const { root, check, row } = reviewExample(t);
  assert.ok(check({}).valid);
  for (const field of Object.keys(row)) assert.equal(check({ [field]: undefined }).valid, false, field);
  for (const change of [{ line: 0 }, { line: 41 }, { line: '42' }, { snippet: 'return' },
    { path: '../src/refund.ts' }, { path: 'src/../src/refund.ts' }, { path: 'missing' }]) {
    assert.equal(check({ codeEvidence: { ...row.codeEvidence, ...change } }).valid, false);
  }
  for (const change of [{ status: 'PASS' }, { version: 'old' }, { reason: '  ' }, { codeEvidence: null }]) {
    assert.equal(check(change).valid, false);
  }
  fs.writeFileSync(path.join(root, 'src/refund.ts'), '\n'.repeat(41) + 'return true;');
  assert.equal(check({}).valid, false);
});

test('review-check preserves known failures and never treats a missing citation as a code finding', t => {
  const { root, row, check } = reviewExample(t);
  const gap = { codeEvidence: null, evidenceGap: 'source unavailable' };
  assert.equal(check(gap).valid, false);
  for (const status of ['BLOCKED', 'UNVERIFIED', 'UNAVAILABLE']) assert.ok(check({ ...gap, status }).valid);
  assert.equal(check({ ...gap, kind: 'artifact' }).valid, false);
  assert.ok(check({ ...gap, kind: 'artifact', artifactEvidence: 'REPORT.md#R1 missing attachment' }).valid);
  const doc = fs.readFileSync(new URL('../../bdd-scenario-audit/references/combined-output.md', import.meta.url), 'utf8');
  const combined = JSON.parse(doc.split('```json')[1].split('```')[0]);
  const verify = () => checkReviewFailures(combined, root, row.version);
  assert.ok(verify().valid);
  combined.issues.push(['必修', row.item, row.reason, row.basis, row.fix]);
  assert.deepEqual(verify().errors, ['issues[0].item']);
  combined.reviewFailures.push(row);
  assert.deepEqual(verify(), { valid: true, count: 2, errors: [] });
  combined.issues.push([...combined.issues[0]]);
  assert.deepEqual(verify().errors, ['issues[1].item']);
  combined.audit.version = 'previous';
  assert.ok(verify().errors.includes('audit.version'));
});

test('review-check refuses source paths through directory links', t => {
  const { root, row, check } = reviewExample(t);
  fs.symlinkSync(path.join(root, 'src'), path.join(root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(check({ codeEvidence: { ...row.codeEvidence, path: 'alias/refund.ts' } }).valid, false);
});

test('review-check CLI returns diagnostics without echoing evidence or malformed input', t => {
  const { root, receipt, row } = reviewExample(t);
  const run = input => spawnSync(process.execPath, [cli, 'review-check', '--repo', root, '--version', row.version],
    { input, encoding: 'utf8' });
  const result = run(JSON.stringify(receipt));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { valid: true, count: 1, errors: [] });
  row.codeEvidence.snippet = 'private-fixture';
  for (const [input, exit] of [[JSON.stringify(receipt), 1], ['{"reviewFailures":[]}', 1], ['private-fixture', 2]]) {
    const invalid = run(input);
    assert.equal(invalid.status, exit);
    assert.equal(JSON.parse(invalid.stdout).valid, false);
    assert.doesNotMatch(invalid.stderr + invalid.stdout, /private-fixture/);
  }
});

test('release checks catch missing skills, case-mismatched links and broken eval inputs on any OS', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-skill-check-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true, maxRetries: 3 }));
  const dir = path.join(repo, 'skills', 'example');
  fs.mkdirSync(path.join(dir, 'evals'), { recursive: true });
  const check = () => checkSkillFiles(repo, './skills/');
  assert.throws(() => checkSkillFiles(repo, './other'), /plugin.json skills/);
  assert.throws(check, /SKILL.md/);
  const write = (name, body) => fs.writeFileSync(path.join(dir, name), body);
  write('SKILL.md', '---\nname: wrong\ndescription: x\n---');
  assert.throws(check, /matching name/);
  write('SKILL.md', '---\r\nname: example\r\ndescription: Test\r\n---\r\n[guide](../example/Guide.md#part) [web](https://example.org)');
  write('guide.md', '');
  assert.throws(check, /Guide.md/);
  fs.renameSync(path.join(dir, 'guide.md'), path.join(dir, 'Guide.md'));
  const row = { id: 1, files: ['evals/sample.json'] };
  const suite = (skill_name, ...evals) => write('evals/evals.json', JSON.stringify({ skill_name, evals }));
  suite('other', row);
  assert.throws(check, /skill suite/);
  suite('example', row);
  assert.throws(check, /#1.*sample.json/);
  write('evals/sample.json', '{}');
  assert.doesNotThrow(check);
  suite('example', row, row);
  assert.throws(check, /duplicate id/);
});

test('release checks verify the installed names and the commit behind the actual tag', t => {
  const root = new URL('../../../', import.meta.url);
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-release-check-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true, maxRetries: 3 }));
  const version = JSON.parse(fs.readFileSync(new URL('plugin.json', root))).version;
  const tag = 'v' + version;
  fs.mkdirSync(path.join(repo, 'skills/example'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'skills/example/SKILL.md'), '---\nname: example\ndescription: Test\n---');
  for (const file of ['plugin.json', '.claude-plugin/plugin.json', '.codex-plugin/plugin.json',
    '.claude-plugin/marketplace.json', '.agents/plugins/marketplace.json']) {
    const dest = path.join(repo, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(new URL(file, root), dest);
  }
  const cliCheck = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL('tools/check-release.mjs', root)), ...args],
    { cwd: repo, encoding: 'utf8', windowsHide: true });
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=BDD', '-c', 'user.email=bdd@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', '-c', 'core.hooksPath=' + path.join(repo, '.git', 'hooks'),
    ...args], { windowsHide: true });
  copyEmptyGitDir(repo);
  git('commit', '--allow-empty', '-qm', 'first');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const missing = cliCheck('--tag', tag);
  assert.equal(missing.status, 1);
  assert.ok(missing.stderr.includes(tag));
  assert.doesNotMatch(missing.stderr, /at (?:file:|checkRelease)/);
  git('tag', '-a', tag, '-m', 'release');
  const calls = [];
  const spawn = childProcess.spawnSync;
  const spy = t.mock.method(childProcess, 'spawnSync', (command, args, opts) => {
    if (command === 'git') calls.push(args[0]);
    return spawn(command, args, opts);
  });
  syncBuiltinESMExports();
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports(); });
  const verified = cliCheck('--tag', tag);
  assert.equal(verified.status, 0, verified.stderr);
  assert.match(verified.stdout, /verified/);
  assert.equal(checkRelease(repo, tag), version);
  assert.deepEqual(calls.splice(0), ['rev-parse']);
  git('commit', '--allow-empty', '-qm', 'second');
  assert.throws(() => checkRelease(repo, tag), /but HEAD is/);
  git('tag', '-f', tag);
  assert.throws(() => checkRelease(repo, tag), /not on origin\/main/);
  // Empty commits share a worktree. Point all three fixture refs at the desired history together.
  execFileSync('git', ['-C', repo, 'update-ref', '--stdin'], {
    input: 'update refs/remotes/origin/main HEAD\nupdate refs/tags/' + tag + ' HEAD^\nupdate HEAD HEAD^\n', windowsHide: true,
  });
  assert.equal(checkRelease(repo, tag), version, 'older tagged commit on origin/main');
  calls.length = 0;
  assert.equal(checkRelease(repo), version, 'ordinary PR check does not require a release tag');
  assert.equal(calls.length, 0);
  const clientFile = path.join(repo, '.claude-plugin/plugin.json');
  const original = fs.readFileSync(clientFile);
  fs.writeFileSync(clientFile, JSON.stringify({ ...JSON.parse(original), name: 'different' }));
  assert.throws(() => checkRelease(repo, 'v0.0.0'), /tag must match/);
  assert.throws(() => checkRelease(repo), /name and version must match/);
  fs.writeFileSync(clientFile, original);
  const codexFile = path.join(repo, '.codex-plugin/plugin.json');
  const codex = fs.readFileSync(codexFile);
  fs.writeFileSync(codexFile, JSON.stringify({ ...JSON.parse(codex), version: version + '-stale' }));
  assert.throws(() => checkRelease(repo), /\.codex-plugin\/plugin\.json name and version must match/);
  fs.writeFileSync(codexFile, codex);
  const marketplace = path.join(repo, '.agents/plugins/marketplace.json');
  for (const data of [null, {}, { plugins: [] }, { plugins: [null, { name: 'bdd-skills' }, { name: 'bdd-skills' }] }]) {
    fs.writeFileSync(marketplace, JSON.stringify(data));
    assert.throws(() => checkRelease(repo), /marketplace\.json must list/);
  }
  fs.writeFileSync(marketplace, '{');
  assert.throws(() => checkRelease(repo), /Cannot read .agents\/plugins\/marketplace\.json/);
});

test('documented Playwright CLI install commands select the release-tested version', () => {
  const root = new URL('../../../', import.meta.url);
  const workflow = fs.readFileSync(new URL('.github/workflows/release.yml', root), 'utf8');
  const pin = workflow.match(/^\s*npm install\b[^\r\n]*?\s(@playwright\/cli@\d+\.\d+\.\d+)\s*$/m)?.[1];
  assert.ok(pin, 'Release verification must install an exact Playwright CLI version');
  for (const guide of ['README.md', 'README.zh-TW.md', 'skills/bdd-local-test/references/worktree-playwright.md']) {
    const markdown = fs.readFileSync(new URL(guide, root), 'utf8');
    const installs = [...markdown.matchAll(/`npm install -g (@playwright\/cli[^`\s]*)`/g)];
    assert.ok(installs.length, 'Missing Playwright CLI install command in ' + guide);
    for (const [, spec] of installs) assert.equal(spec, pin, guide);
  }
});

for (const entry of [cli, compatibilityCli]) {
  test(`${path.basename(entry)} cli-session reports a blocked preflight in JSON`, () => {
    const result = spawnSync(process.execPath, [entry, 'cli-session'], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    const { status, error } = JSON.parse(result.stderr);
    assert.equal(status, 'blocked');
    assert.match(error, /<prepared\.json>/);
  });
}

test('standalone ESM commands run through a linked installation directory', async t => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd linked cli-'));
  const link = path.join(parent, 'plugin #1');
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  fs.symlinkSync(path.dirname(cli), link, 'junction');
  const commands = [
    ['bdd.mjs', 1], ['route-snippet.mjs', 2], ['probe-cli-route.mjs', 1],
    ['worktree-cli-session.mjs', 1], ['lib/archive-index.mjs', 1],
  ];
  const execute = promisify(execFile);
  const results = await Promise.allSettled(commands.map(([file]) =>
    execute(process.execPath, [path.join(link, file)], { encoding: 'utf8' })));
  for (const [i, [file, expected]] of commands.entries()) {
    assert.equal(results[i].status, 'rejected', file);
    assert.equal(results[i].reason.code, expected, file);
    assert.ok(results[i].reason.stderr.trim(), file);
  }
});

function fixture(t, prefix = 'bdd-cli-') {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', repo, ...args]);
  copyEmptyGitDir(repo);
  const run = (...args) => {
    const result = spawnSync(process.execPath, [cli, 'gitignore', '--repo', repo, ...args], { encoding: 'utf8' });
    assert.ok(result.stdout, result.stderr);
    return [result.status, JSON.parse(result.stdout)];
  };
  return { repo, git, run };
}

function screenshotFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd screenshot-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const output = path.join(root, '.bdd', 'run', 'evidence');
  fs.mkdirSync(output, { recursive: true });
  fs.writeFileSync(path.join(root, '.bdd', 'config.json'), JSON.stringify({ mask: { selectors: ['[data-pii]', '.avatar', ' .avatar '] } }));
  return { root, output };
}

test('CLI evidence capture applies locator masks and saves only the requested WebP', async t => {
  const { root, output } = screenshotFixture(t);
  const filename = '.bdd/run/evidence/IC-05_結帳.webp';
  const rendered = [];
  const checksAtCaptureCount = [];
  const page = {
    locator(selector) {
      return {
        selector,
        or(other) { assert.equal(other.selector, 'css=.avatar'); return this; },
        filter({ visible }) { assert.equal(visible, true); return this; },
        first() { return this; },
        /** 記錄核對時已完成的截圖數，區分截圖前後。 */
        async isVisible() {
          checksAtCaptureCount.push(rendered.length);
          return selector === 'css=[data-pii]';
        },
        screenshot: async options => {
          assert.equal(selector, 'css=#summary');
          assert.equal(options.type, 'webp');
          assert.equal(options.quality, 100);
          assert.equal(options.scale, 'css');
          assert.equal(options.maskColor, '#000000');
          assert.equal(Array.from(options.mask, loc => loc.selector).join(','), 'css=[data-pii],css=.avatar');
          fs.writeFileSync(options.path, 'RIFF\x00\x00\x00\x00WEBP', 'latin1');
          const topic = path.dirname(output);
          assert.equal((await archiveCommandJson(t, maskCommand, ['--dir', topic, '--status'])).total, 0);
          assert.deepEqual(await sourceFiles(topic), []);
          rendered.push(options.path);
        },
      };
    },
  };
  const session = { run: async (command, code) => {
    assert.equal(command, 'run-code');
    await vm.runInNewContext(`(${code})`)(page);
  } };
  assert.deepEqual(await captureEvidence(session, root, { filename, target: '#summary' }), { filename, type: 'webp' });
  assert.equal(rendered.length, 1);
  assert.deepEqual(checksAtCaptureCount, [0, 1]);
  assert.deepEqual(fs.readdirSync(output), ['IC-05_結帳.webp']);
  await assert.rejects(captureEvidence(session, root, { filename, target: '#summary' }), /already exists/);
  assert.equal(rendered.length, 1);
});

test('截圖後遮罩消失時拒絕發布、清除暫存且不重拍', async t => {
  const { root, output } = screenshotFixture(t);
  const filename = '.bdd/run/evidence/IC-06.png';
  let captures = 0;
  const mask = {
    or() { return this; }, filter() { return this; }, first() { return this; },
    isVisible: async () => captures === 0,
  };
  const page = {
    locator: () => mask,
    screenshot({ path: stagedPath }) {
      captures++;
      fs.writeFileSync(stagedPath, Buffer.from('89504e470d0a1a0a0000000d', 'hex'));
    },
  };
  const session = { run: (_, code) => vm.runInNewContext(`(${code})`)(page) };
  await assert.rejects(captureEvidence(session, root, { filename }), /No configured screenshot mask is visible/);
  assert.equal(captures, 1);
  assert.deepEqual(fs.readdirSync(output), []);
  assert.deepEqual(fs.readdirSync(path.join(root, '.bdd')).sort(), ['config.json', 'run']);
});

test('CLI evidence capture leaves no file when masks do not match or capture fails', async t => {
  const { root, output } = screenshotFixture(t);
  const filename = '.bdd/run/evidence/IC-06.png';
  const page = {
    locator: () => ({ or() { return this; }, filter() { return this; }, first() { return this; }, isVisible: async () => false }),
    screenshot: async () => assert.fail('screenshot taken without a visible mask'),
  };
  const session = { run: async (_, code) => vm.runInNewContext(`(${code})`)(page) };
  await assert.rejects(captureEvidence(session, root, { filename }), /No configured screenshot mask is visible/);
  page.locator = () => ({ or() { return this; }, filter() { return this; }, first() { return this; }, isVisible: async () => true });
  page.screenshot = async ({ path: stagedPath, type }) => {
    assert.equal(type, 'png');
    fs.writeFileSync(stagedPath, 'partial');
    throw new Error('capture failed');
  };
  await assert.rejects(captureEvidence(session, root, { filename }), /capture failed/);
  assert.deepEqual(fs.readdirSync(output), []);
  assert.deepEqual(fs.readdirSync(path.join(root, '.bdd')).sort(), ['config.json', 'run']);
  page.screenshot = async options => fs.writeFileSync(options.path, 'not a screenshot');
  await assert.rejects(captureEvidence(session, root, { filename }), /Unexpected screenshot format/);
  assert.deepEqual(fs.readdirSync(output), []);
  await assert.rejects(captureEvidence(session, root, { filename: '.bdd/run/evidence/CON.png' }), /evidence path/);
  await assert.rejects(captureEvidence(session, root, { filename: '.bdd/run/evidence/../outside.png' }), /evidence path/);
  const outside = path.join(root, 'external');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(output, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const unreachable = { run: () => assert.fail('started a capture through a linked directory') };
  await assert.rejects(captureEvidence(unreachable, root, { filename: '.bdd/run/evidence/linked/image.png' }), /link or junction/);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('full-page PNG capture preserves a competing file when publication falls back to copying', async t => {
  const { root, output } = screenshotFixture(t);
  const filename = '.bdd/run/evidence/full.png';
  const png = Buffer.from('89504e470d0a1a0a0000000d', 'hex');
  const visible = { or() { return this; }, filter() { return this; }, first() { return this; }, isVisible: () => true };
  const page = {
    locator: () => visible,
    screenshot(options) {
      assert.equal(options.fullPage, true);
      assert.equal(options.scale, 'device');
      assert.equal(options.type, 'png');
      assert.equal(Object.hasOwn(options, 'quality'), false);
      fs.writeFileSync(options.path, png);
    },
  };
  const session = { run: (_, code) => vm.runInNewContext(`(${code})`)(page) };
  const capture = () => captureEvidence(session, root, { filename, fullPage: true, scale: 'device' });
  let race = false;
  t.mock.method(fs.promises, 'link', async (_, destination) => {
    if (race) fs.writeFileSync(destination, 'other capture', { flag: 'wx' });
    throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
  });
  await capture();
  const outputFile = path.join(output, 'full.png');
  assert.deepEqual(fs.readFileSync(outputFile), png);
  fs.unlinkSync(outputFile);
  race = true;
  await assert.rejects(capture(), /already exists/);
  assert.equal(fs.readFileSync(outputFile, 'utf8'), 'other capture');
  assert.deepEqual(fs.readdirSync(path.join(root, '.bdd')).sort(), ['config.json', 'run']);
});

test('gitignore checks without writing, preserves bytes, and is idempotent', async t => {
  const { repo, run: cli } = fixture(t, 'bdd cli 測試-');
  const run = inProcessGitignore(t, repo);
  const ignore = path.join(repo, '.gitignore');
  const [invalid, error] = await run('--compact');
  assert.equal(invalid, 2);
  assert.match(error.error, /--check/);
  assert.equal(fs.existsSync(ignore), false);
  const [initialStatus, initial] = cli('--check', '--compact');
  assert.equal(initialStatus, 1, JSON.stringify(initial));
  assert.ok(initial.failureGroups.some(group => group.rulePrefix === null && group.paths.length > 1));
  assert.equal(fs.existsSync(ignore), false);
  const original = Buffer.from('\uFEFF# 原規則\r\n.bdd/');
  fs.writeFileSync(ignore, original);
  assert.ok(ensureGitignore(repo, true).failures.length);
  assert.deepEqual(fs.readFileSync(ignore), original);
  const [status, applied] = cli();
  assert.equal(status, 0);
  assert.equal(applied.updated, true);
  assert.deepEqual(fs.readFileSync(ignore).subarray(0, original.length), original);
  const installed = fs.readFileSync(ignore);
  assert.equal(ensureGitignore(repo, false).updated, false);
  assert.deepEqual(fs.readFileSync(ignore), installed);
  const [ok, clean] = await run('--check', '--compact');
  assert.equal(ok, 0);
  assert.equal(clean.failureCount, 0);
  assert.deepEqual(clean.failureGroups, []);
  assert.deepEqual(await run('--check', '--brief'), [0, { repo: clean.repo, updated: false, failureCount: 0,
    firstFailure: null, trackedOutputCount: 0, firstTrackedOutput: null }]);
});

test('gitignore preserves binary rules and accepts managed markers quoted in comments', t => {
  const { repo } = fixture(t);
  const ignore = path.join(repo, '.gitignore');
  for (const bytes of [Buffer.from('\uFEFF*.tmp\n', 'utf16le'), Buffer.from([0xff, 0xfe]), Buffer.from([0, 1, 2])]) {
    fs.writeFileSync(ignore, bytes);
    assert.throws(() => ensureGitignore(repo, false), /UTF-16 or binary/);
    assert.deepEqual(fs.readFileSync(ignore), bytes);
  }
  const comment = '# documentation mentions # BEGIN bdd-skills managed ignores\n';
  fs.writeFileSync(ignore, comment);
  assert.equal(ensureGitignore(repo, false).updated, true);
  assert.ok(fs.readFileSync(ignore, 'utf8').startsWith(comment));
});

test('gitignore counts one tracked output for all index stages and refreshes status after apply', t => {
  const { repo } = fixture(t);
  const file = '.bdd/run/REPORT.md';
  const oid = execFileSync('git', ['-C', repo, 'hash-object', '-w', '--stdin'], { input: 'report', encoding: 'utf8' }).trim();
  const original = childProcess.spawnSync;
  let inserted = false;
  const spy = t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
    if (!inserted && args.includes('ls-files') && fs.existsSync(path.join(repo, '.gitignore'))) {
      execFileSync('git', ['-C', repo, 'update-index', '--index-info'], { input: [1, 2].map(stage => '100644 ' + oid + ' ' + stage + '\t' + file + '\n').join('') });
      inserted = true;
    }
    return original(command, args, options);
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(ensureGitignore(repo, false).trackedOutputs, [file]);
    assert.ok(inserted);
    assert.equal(ensureGitignore(repo, true, 'brief').trackedOutputCount, 1);
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
});

test('gitignore preserves a same-size edit between reading and opening the file', t => {
  const { repo } = fixture(t);
  const file = path.join(repo, '.gitignore');
  const timestamp = new Date('2020-01-01T00:00:00Z');
  fs.writeFileSync(file, '# one\n');
  fs.utimesSync(file, timestamp, timestamp);
  const open = fs.openSync;
  let edited = false;
  t.mock.method(fs, 'openSync', (target, flags, ...args) => {
    // Git can return the physical path even when the temporary directory is reached through an alias.
    if (flags === 'r+') {
      fs.writeFileSync(target, '# two\n');
      fs.utimesSync(target, timestamp, timestamp);
      edited = true;
    }
    return open(target, flags, ...args);
  });
  assert.throws(() => ensureGitignore(repo, false), /changed during preflight/);
  assert.ok(edited, 'the edit must occur before the writable handle is opened');
  assert.equal(fs.statSync(file).mtimeMs, timestamp.getTime());
  assert.equal(fs.readFileSync(file, 'utf8'), '# two\n');
});

test('gitignore preserves a concurrent addition when verification fails after appending rules', t => {
  const { repo } = fixture(t);
  const file = path.join(repo, '.gitignore');
  fs.writeFileSync(file, '# original\n');
  const modules = path.join(repo, '.bdd', 'modules');
  fs.mkdirSync(modules, { recursive: true });
  fs.writeFileSync(path.join(modules, '.gitignore'), '*.feature\n');
  const write = fs.writeFileSync;
  let expected;
  t.mock.method(fs, 'writeFileSync', (target, bytes, ...args) => {
    write(target, bytes, ...args);
    if (typeof target === 'number') {
      fs.appendFileSync(file, '# concurrent\n');
      expected = fs.readFileSync(file);
    }
  });
  assert.throws(() => ensureGitignore(repo, false), /further edits have been preserved/);
  assert.ok(expected);
  assert.deepEqual(fs.readFileSync(file), expected);
});

test('gitignore rejects a successful check missing an entire result row', t => {
  const { repo } = fixture(t);
  const original = childProcess.spawnSync;
  const spy = t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
    const result = original(command, args, options);
    if (args.includes('--non-matching')) result.stdout = result.stdout.split('\0').slice(0, -5).join('\0') + '\0';
    return result;
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => ensureGitignore(repo, true, 'brief'), /Incomplete git check-ignore/);
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
});

test('gitignore reports tracked output and rolls back a conflicting nested rule', async t => {
  const { repo, git } = fixture(t);
  const run = inProcessGitignore(t, repo);
  const output = path.join(repo, '.bdd/run/REPORT.md');
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, '');
  git('add', '-f', '.bdd/run/REPORT.md');
  fs.mkdirSync(path.join(repo, '.bdd/modules'));
  fs.writeFileSync(path.join(repo, '.bdd/modules/.gitignore'), '*.feature\n');
  const [conflict, error] = await run();
  assert.equal(conflict, 2);
  assert.match(error.error, /Conflicting nested ignore rules/);
  assert.equal(fs.existsSync(path.join(repo, '.gitignore')), false);
  fs.writeFileSync(path.join(repo, '.gitignore'), '# preserved\n');
  assert.throws(() => ensureGitignore(repo, false), /Conflicting nested ignore rules; automatic changes rolled back/);
  assert.equal(fs.readFileSync(path.join(repo, '.gitignore'), 'utf8'), '# preserved\n');
  fs.unlinkSync(path.join(repo, '.bdd/modules/.gitignore'));
  const [status, result] = await run();
  assert.equal(status, 1);
  assert.deepEqual(result.trackedOutputs, ['.bdd/run/REPORT.md']);
  assert.ok(fs.existsSync(output));
});

test('gitignore batches preserve Git negations, rule details, and index ordering across hundreds of paths', t => {
  const { repo } = fixture(t);
  const dir = path.join(repo, '.bdd', 'run');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '報告 迴歸.txt'), '');
  fs.writeFileSync(path.join(repo, '.gitignore'), '/.bdd/run/*\n!/.bdd/run/報告 迴歸.txt\n');
  // Fill the real index in one write. Only the negated, untracked path needs to exist on disk.
  const tracked = [9, 11, 20].map(i => '.bdd/run/' + i + '.txt');
  const sources = Array.from({ length: 277 }, (_, i) => '.bdd/modules/' + i + '.feature');
  const blob = execFileSync('git', ['-C', repo, 'hash-object', '-w', '--stdin'], { input: '', encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', repo, 'update-index', '--index-info'], {
    input: [...tracked, ...sources].map(file => '100644 ' + blob + '\t' + file + '\n').join(''),
  });
  const launches = t.mock.method(childProcess, 'spawnSync');
  syncBuiltinESMExports();
  t.after(() => { launches.mock.restore(); syncBuiltinESMExports(); });
  const result = ensureGitignore(repo, true);
  assert.deepEqual(result.trackedOutputs, ['.bdd/run/11.txt', '.bdd/run/20.txt', '.bdd/run/9.txt']);
  const failures = result.failures.filter(item => item.path.startsWith('.bdd/run/'));
  assert.deepEqual(failures, [{
    path: '.bdd/run/報告 迴歸.txt', expectedIgnored: true, rule: ['.gitignore:2:!/.bdd/run/報告 迴歸.txt\t.bdd/run/報告 迴歸.txt'],
  }]);
  const starts = launches.mock.calls.map(call => call.arguments[1]);
  const checks = launches.mock.calls.filter(call => call.arguments[1].includes('check-ignore'));
  assert.equal(checks.length, 1);
  assert.ok(checks[0].arguments[1].includes('--stdin'));
  const submitted = new Set(checks[0].arguments[2].input.split('\0'));
  for (const file of sources) assert.ok(submitted.has(file), file);
  assert.equal(starts.filter(args => args.includes('ls-files')).length, 1);
});

test('gitignore batches quoted failure details without changing Git display text', t => {
  const { repo, git } = fixture(t);
  fs.writeFileSync(path.join(repo, '.gitignore'), '*.feature\n');
  const files = ['tab\t', 'line\n', 'quote"', 'return\r', 'delete\x7f', 'unicode中文\t']
    .map(name => '.bdd/modules/' + name + '.feature').sort();
  const rules = git('-c', 'core.quotepath=false', 'check-ignore', '--no-index', '-v', '--', ...files)
    .toString().trimEnd().split(/\r?\n/);
  assert.equal(rules.length, files.length);
  const expected = files.map((file, i) => ({ path: file, expectedIgnored: false, rule: [rules[i]] }));
  const nativeSpawn = childProcess.spawnSync;
  let displayQueries = 0, simulateOverflow = false;
  const spy = t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
    // Git for Windows cannot add all these names to its index. Probe the real ignore rules for each.
    if (args.includes('ls-files')) return { status: 0, stdout: files.map(file => 'H ' + file + '\0').join('') };
    if (args.includes('check-ignore') && !args.includes('-z')) {
      displayQueries++;
      if (simulateOverflow && args.includes('--stdin') && options.input.trimEnd().split('\n').length > 3) {
        return { error: Object.assign(new Error(), { code: 'ENOBUFS' }) };
      }
    }
    return nativeSpawn(command, args, options);
  });
  syncBuiltinESMExports();
  try {
    const details = () => ensureGitignore(repo, true).failures.filter(row => files.includes(row.path));
    assert.deepEqual(details(), expected);
    assert.equal(displayQueries, 1);
    simulateOverflow = true;
    displayQueries = 0;
    assert.deepEqual(details(), expected);
    assert.equal(displayQueries, 3, 'one overflowing query and two successful batches');
    const brief = ensureGitignore(repo, true, 'brief');
    assert.ok(brief.failureCount >= expected.length);
    assert.equal(displayQueries, 3, 'the brief receipt requires no quoted display rules');
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
});

test('gitignore apply stops at the first mismatch and verifies every path after writing', t => {
  const { repo } = fixture(t);
  const files = Array.from({ length: 8300 }, (_, i) => '.bdd/run/' + i + '.txt');
  const inventory = files.map(file => '? ' + file + '\0').join('');
  const remaining = new Set(files);
  const queries = [0, 0];
  const original = childProcess.spawnSync;
  const spy = t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
    if (args.includes('ls-files')) {
      assert.ok(args.includes('-t'), 'expected the combined tracked/untracked inventory');
      return { status: 0, stdout: inventory };
    }
    if (args.includes('check-ignore')) {
      const applied = fs.existsSync(path.join(repo, '.gitignore'));
      queries[Number(applied)]++;
      if (applied) for (const file of options.input.split('\0')) remaining.delete(file);
    }
    return original(command, args, options);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(ensureGitignore(repo, false).updated, true);
    assert.deepEqual(queries, [1, 3]);
    assert.equal(remaining.size, 0, 'every indexed path must be rechecked after applying rules');
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
});

test('output preflight queries an aliased checkout once', t => {
  const { repo } = fixture(t);
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-output-alias-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const alias = path.join(parent, 'via-link');
  fs.symlinkSync(repo, alias, process.platform === 'win32' ? 'junction' : 'dir');
  fs.writeFileSync(path.join(repo, '.gitignore'), '*.json\n');
  const original = childProcess.spawnSync;
  let checked = 0;
  const spy = t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
    if (args.includes('check-ignore')) checked++;
    return original(command, args, options);
  });
  syncBuiltinESMExports();
  try {
    const out = resolveNewOutput([repo, alias, repo], path.join(repo, 'result.json'), '--output');
    assert.equal(path.dirname(out.staged), path.dirname(out.file));
    assert.equal(checked, 1);
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
});

function inProcessGitignore(t, repo) {
  const output = t.mock.method(console, 'log', () => {});
  return async (...options) => {
    const previous = process.exitCode;
    try {
      await runCli(['gitignore', '--repo', repo, ...options]);
      assert.equal(output.mock.callCount(), 1);
      return [process.exitCode, JSON.parse(output.mock.calls[0].arguments[0])];
    } finally {
      process.exitCode = previous;
      output.mock.resetCalls();
    }
  };
}

test('gitignore --check --compact preserves ordered diagnostics and Git display text', async t => {
  const { repo, git } = fixture(t);
  const run = inProcessGitignore(t, repo);
  ensureGitignore(repo, false);
  const prefix = '.bdd/modules/orders/';
  const files = ['a.feature', 'b.feature', 'c.feature', 'd.feature', 'e.feature', 'keep.txt'];
  fs.mkdirSync(path.join(repo, prefix), { recursive: true });
  for (const file of files) fs.writeFileSync(path.join(repo, prefix, file), '');
  const rules = ['*.feature', 'c.feature', '!keep.txt'];
  fs.writeFileSync(path.join(repo, prefix, '.gitignore'), rules.join('\n') + '\n');
  git('add', '-f', '--', prefix + 'keep.txt');
  const full = ensureGitignore(repo, true);
  const [briefCode, brief] = await run('--check', '--brief', '--compact', '--group-tracked');
  assert.equal(briefCode, 1);
  assert.deepEqual(brief, { repo: full.repo, updated: false, failureCount: full.failures.length,
    firstFailure: { path: full.failures[0].path, expectedIgnored: full.failures[0].expectedIgnored },
    trackedOutputCount: full.trackedOutputs.length, firstTrackedOutput: full.trackedOutputs[0] });
  const [compactStatus, compact] = await run('--check', '--compact');
  assert.equal(compactStatus, 1);
  assert.deepEqual(compact.trackedOutputs, [prefix + 'keep.txt']);
  const groups = compact.failureGroups;
  assert.deepEqual(groups.map(group => group.paths), [
    ['a.feature', 'b.feature'], ['c.feature'], ['d.feature', 'e.feature'], ['keep.txt'],
  ].map(group => group.map(file => prefix + file)));
  const failures = groups.flatMap(({ paths, expectedIgnored, rulePrefix }) =>
    paths.map(path => ({ path, expectedIgnored, rule: rulePrefix === null ? [] : [rulePrefix + '\t' + path] })));
  assert.deepEqual({ repo: compact.repo, updated: compact.updated, failures, trackedOutputs: compact.trackedOutputs }, full);
  assert.equal(compact.failureCount, full.failures.length);
  assert.ok(failures.at(-1).rule[0].includes(':!keep.txt\t'));
  const [groupedStatus, grouped] = await run('--check', '--compact', '--group-tracked');
  const { trackedOutputs, ...rest } = compact;
  assert.equal(groupedStatus, compactStatus);
  assert.deepEqual(grouped, { ...rest, trackedOutputCount: trackedOutputs.length,
    trackedOutputGroups: [{ directory: prefix, files: ['keep.txt'] }] });
  const [invalidStatus, error] = await run('--group-tracked');
  assert.equal(invalidStatus, 2);
  assert.match(error.error, /--check/);

  const quoted = { path: prefix + 'a\tb.feature', expectedIgnored: false,
    rule: ['.gitignore:1:*.feature\t"' + prefix + 'a\\tb.feature"'] };
  const { failureGroups } = compactGitignoreResult({ failures: [full.failures[0], quoted, full.failures[1]] });
  assert.deepEqual(failureGroups.map(entry => entry.paths ?? entry), [[full.failures[0].path], quoted, [full.failures[1].path]]);
});


test('D3 Git seeds leave existing files alone and never import the first case', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-empty-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  fs.writeFileSync(path.join(root, 'keep'), 'first');
  copyEmptyGitDir(root);
  fs.appendFileSync(path.join(root, '.git/config'), '# private\n');
  assert.throws(() => copyEmptyGitDir(root), /fresh Git fixture/);
  for (const name of ['copy', '測試']) {
    const dir = path.join(root, name);
    copyEmptyGitDir(dir);
    assert.deepEqual(fs.readdirSync(dir), ['.git']);
    assert.doesNotMatch(fs.readFileSync(path.join(dir, '.git/config'), 'utf8'), /# private/);
    assert.equal(execFileSync('git', ['-C', dir, 'status', '--porcelain']).length, 0);
  }
  assert.equal(fs.readFileSync(path.join(root, 'keep'), 'utf8'), 'first');
});

test('review result CLI separates validity from permission and binds the actual Git revision and subject', async t => {
  const { captureApprovedRevision } = await import('../scripts/lib/approved-revision.mjs');
  const { createHash } = await import('node:crypto');
  const { root } = reviewExample(t);
  copyEmptyGitDir(root);
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=BDD', '-c', 'user.email=bdd@example.invalid',
    '-c', 'commit.gpgsign=false', ...args]);
  git('add', '-f', 'src/refund.ts');
  git('commit', '-qm', 'seed');
  const subject = path.join(root, '.git', 'subject.json');
  fs.writeFileSync(subject, 'plan');
  const receipt = { contractVersion: 1, gate: 'result-report', runId: 'R1', attempt: 1, reviewer: 'independent',
    subjectSha256: createHash('sha256').update('plan').digest('hex'), revision: captureApprovedRevision(root),
    checks: [{ item: 'R2', status: 'PASS', findingIds: [] }], verdict: 'PASS', reviewFailures: [] };
  function check(status) {
    const out = spawnSync(process.execPath, [cli, 'review-check', '--repo', root, '--run-id', 'R1', '--gate',
      receipt.gate, '--attempt', '1', '--subject', subject], { encoding: 'utf8', input: JSON.stringify(receipt) });
    assert.equal(out.status, status, out.stderr + out.stdout);
    return JSON.parse(out.stdout);
  }
  assert.equal(check(0).eligibleToProceed, true);
  fs.appendFileSync(subject, 'changed');
  assert.deepEqual(check(1).errors, ['subjectSha256']);
  fs.writeFileSync(subject, 'plan');
  fs.appendFileSync(path.join(root, 'src/refund.ts'), 'changed');
  assert.deepEqual(check(1).errors, ['revision']);
  receipt.revision = captureApprovedRevision(root);
  assert.equal(check(0).eligibleToProceed, true);
  git('add', 'src/refund.ts');
  git('commit', '-qm', 'change');
  assert.deepEqual(check(1).errors, ['revision']);
});

test('draft checks stream a shared attachment once per pass and locate all invalid references', async t => {
  const { createHash } = await import('node:crypto');
  const { root } = reviewExample(t);
  const bytes = Buffer.alloc(3 * 1024 * 1024 + 1, 17);
  const file = path.join(root, 'proof.bin');
  fs.writeFileSync(file, bytes);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const refs = Array.from({ length: 8 }, (_, i) => ({ name: 'p' + i, path: 'proof.bin', sha256 }));
  const open = t.mock.method(fs, 'openSync');
  const read = t.mock.method(fs, 'readSync');
  assert.deepEqual(attachmentErrors(root, refs), []);
  assert.equal(open.mock.callCount(), 1);
  assert.ok(read.mock.calls.every(call => call.arguments[1].length <= 1024 * 1024));
  open.mock.restore();
  read.mock.restore();
  bytes[bytes.length - 1]++;
  fs.writeFileSync(file, bytes);
  fs.writeFileSync(path.join(root, 'empty.bin'), '');
  assert.deepEqual(attachmentErrors(root, [refs[0], { path: '../outside' }, { path: 'empty.bin' }, { path: 'missing' }]),
    ['attachments[0].sha256', 'attachments[1].unavailable', 'attachments[2].unavailable', 'attachments[3].unavailable']);
});

test('issue-reply-draft requires evidence, counts and version reviews before delivery', async t => {
  const { captureApprovedRevision } = await import('../scripts/lib/approved-revision.mjs');
  const { createHash } = await import('node:crypto');
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  const { root } = reviewExample(t);
  copyEmptyGitDir(root);
  execFileSync('git', ['-C', root, '-c', 'user.name=BDD', '-c', 'user.email=bdd@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'seed']);
  const subject = path.join(root, '.git', 'draft.json');
  const image = path.join(root, '.git', 'proof.png');
  fs.writeFileSync(image, 'masked');
  const draft = { issue: 'new/7384', scope: 'feedback', phase: 'stage', items: ['7.1'],
    body: '## 修正結果\n\n### 修正項目 7.1：報名人數限制\n\n結果：已修正。報名滿 100 人後，按鈕顯示「已額滿」。',
    attachments: [{ name: 'proof.png', path: 'proof.png', sha256: hash('masked') }] };
  fs.writeFileSync(subject, JSON.stringify(draft));
  const gate = 'issue-reply-draft';
  const receipt = { contractVersion: 1, gate, runId: 'R1', attempt: 1, reviewer: 'qa',
    subjectSha256: hash(JSON.stringify(draft)), revision: captureApprovedRevision(root),
    checks: ['claims', 'counts', 'versions', 'coverage', 'layout', 'item:7.1', 'attachment:proof.png']
      .map(item => ({ item, status: 'PASS', findingIds: [] })), verdict: 'PASS', reviewFailures: [] };
  function check(input, status) {
    const out = spawnSync(process.execPath, [cli, 'review-check', '--repo', root, '--run-id', 'R1',
      '--gate', gate, '--attempt', '1', '--subject', subject], { encoding: 'utf8', input: JSON.stringify(input) });
    assert.equal(out.status, status, out.stderr + out.stdout);
    return JSON.parse(out.stdout);
  }
  assert.equal(check(receipt, 0).eligibleToProceed, true);
  const summary = '受測版本：feature/7384（程式 a1b2c3d）';
  const chat = '\r\n\r\n### 其他資訊補充\r\n僅供對話';
  const compact = '- 修正項目 7.1：頁面顯示「受測版本」和「其他資訊補充」欄位。匯出未驗證。';
  for (const [phase, body, errors] of [
    ['stage', compact, ['body.layout']],
    ['final', '7.1 已修正。報名額滿時按鈕停用。', ['body.layout']],
    ['correction', '更正說明\n## 修正結果\n' + compact, ['body.layout']],
    ['stage', '## 修正結果\n7.1 已修正。報名額滿時按鈕停用。', ['body.layout']],
    ['final', '## 修正結果\n', ['body.layout']],
    ['stage', '## 修正結果\n' + summary + '\n' + compact, ['body.testSummary']],
    ['final', draft.body.replace('## 修正結果', '## 修正結果\r\n\r\n本機 BDD 實測 12 個情境，全數通過。'), ['body.testSummary']],
    ['correction', '### 受測版本及結果摘要\n' + draft.body, ['body.layout', 'body.testSummary']],
    ['stage', draft.body + chat, ['body.chatSection']],
    ['final', draft.body + '\n### 其他資訊補充  ', ['body.chatSection']],
    ['correction', draft.body + '\n## 其他資訊補充 ##', ['body.chatSection']],
    ['final', draft.body.replace('## 修正結果', '## 修正結果\n' + summary) + chat, ['body.testSummary', 'body.chatSection']],
  ]) {
    const bytes = JSON.stringify({ ...draft, phase, body });
    fs.writeFileSync(subject, bytes);
    const rejected = check({ ...receipt, subjectSha256: hash(bytes) }, 1);
    assert.equal(rejected.eligibleToProceed, false);
    assert.deepEqual(rejected.errors, errors);
    assert.equal(rejected.nextAction, 'fix-and-review');
    assert.doesNotMatch(JSON.stringify(rejected), /feature\/7384|a1b2c3d|僅供對話/);
  }
  const inline = JSON.stringify({ ...draft, body: '## 修正結果\r\n\r\n' + compact });
  fs.writeFileSync(subject, inline);
  assert.equal(check({ ...receipt, subjectSha256: hash(inline) }, 0).eligibleToProceed, true);
  fs.writeFileSync(subject, JSON.stringify(draft));
  for (const omitted of receipt.checks) {
    const result = check({ ...receipt, checks: receipt.checks.filter(c => c !== omitted) }, 1);
    assert.deepEqual(result.errors, ['checks.missing']);
    assert.deepEqual(result.missingItemIndexes, [receipt.checks.indexOf(omitted)]);
  }
  for (const [item, actual] of [['claims', 'Unrecorded full-suite failure'], ['counts', 'Unverified setup rows'],
    ['versions', 'Prior run counted as current']]) {
    const failed = structuredClone(receipt);
    failed.verdict = 'FAIL';
    Object.assign(failed.checks.find(c => c.item === item), { status: 'FAIL', findingIds: ['F'] });
    failed.reviewFailures.push({ gate, item, actual, status: 'FAIL', findingId: 'F', kind: 'artifact',
      basis: 'report', expected: 'recorded result', reason: 'unsupported', fix: 'correct draft',
      codeEvidence: null, artifactEvidence: 'draft.json', evidenceGap: 'no source output' });
    const rejected = check(failed, 0);
    assert.equal(rejected.eligibleToProceed, false);
    assert.deepEqual(rejected.findings, [{ checkIndex: failed.checks.findIndex(c => c.item === item),
      status: 'FAIL', failureIndexes: [0] }]);
    assert.ok(!JSON.stringify(rejected).includes(actual));
  }
  fs.writeFileSync(subject, JSON.stringify({ ...draft, body: 'All passed' }));
  assert.deepEqual(check(receipt, 1).errors, ['subjectSha256']);
  fs.writeFileSync(subject, JSON.stringify(draft));
  fs.writeFileSync(image, 'replacement');
  const changed = check(receipt, 2);
  assert.equal(changed.eligibleToProceed, false);
  assert.deepEqual(changed.errors, ['attachments[0].sha256']);
  assert.doesNotMatch(JSON.stringify(changed), /replacement|proof.png|703/);
  fs.unlinkSync(image);
  assert.deepEqual(check(receipt, 2).errors, ['attachments[0].unavailable']);
  fs.writeFileSync(subject, JSON.stringify({ ...draft, body: 'unreviewed' }));
  assert.deepEqual(check(receipt, 1).errors, ['subjectSha256']);
});

test('review result binds every finding to its gate, item and disposition', async t => {
  const { checkReviewResult } = await import('../scripts/lib/review-check.mjs');
  const { root, row } = reviewExample(t);
  const { version, ...failure } = row;
  const expected = { gate: row.gate, attempt: 2, runId: 'R', revision: { head: 'a'.repeat(40), dirtySha256: null },
    subjectSha256: 'b'.repeat(64) };
  const original = { ...expected, contractVersion: 1, reviewer: 'qa', verdict: 'FAIL',
    checks: [{ item: row.item, findingIds: ['F1'], status: 'FAIL' }], reviewFailures: [{ ...failure, findingId: 'F1' }] };
  const check = input => checkReviewResult(input, root, expected);
  assert.equal(check(original).valid, true);
  assert.equal(check(original).eligibleToProceed, false);
  assert.equal(check(original).counts.failed, 1);
  for (const mutate of [r => r.verdict = 'PASS', r => r.attempt++, r => r.runId = 'different',
    r => r.checks[0].findingIds.push('F1'), r => r.checks[0].findingIds = [],
    r => r.reviewFailures.push(r.reviewFailures[0]), r => r.reviewFailures[0].gate = 'another',
    r => r.reviewFailures[0].item = 'R3', r => r.reviewFailures[0].codeEvidence.line++,
    r => r.checks[0].status = 'PASS', r => r.reviewFailures = []]) {
    const copy = structuredClone(original);
    mutate(copy);
    assert.equal(check(copy).valid, false, mutate.toString());
  }
  const blocked = structuredClone(original);
  blocked.checks[0].status = blocked.verdict = blocked.reviewFailures[0].status = 'BLOCKED';
  Object.assign(blocked.reviewFailures[0], { codeEvidence: null, evidenceGap: 'need source' });
  assert.equal(check(blocked).valid, true);
  assert.equal(check(blocked).eligibleToProceed, false);
  const artifact = { ...row, gate: 'reply', kind: 'artifact', codeEvidence: null, evidenceGap: 'attachment only', artifactEvidence: 'note 1' };
  for (const extra of [{ verdict: 'PASS' }, { issues: [['必修', row.item, 'a', 'b', 'c']] },
    { audit: { verdict: 'FAIL', version, findings: ['R2'] } }]) {
    assert.equal(checkReviewFailures({ ...extra, reviewFailures: [artifact] }, root, version).valid, false);
  }
});

test('issue-reply-draft and published audit share one template source without embedding a second format', () => {
  const [audit, draft, criteria] = ['../../bdd-issue-reply-audit/SKILL.md',
    '../references/issue-reply-draft.md', '../references/issue-reply-criteria.md']
    .map(file => fs.readFileSync(new URL(file, import.meta.url), 'utf8'));
  for (const entry of [audit, draft]) assert.match(entry, /issue-reply-criteria\.md/);
  for (const source of ['agent-workflows:issue-writing', 'references/verification.md',
    'redmine:redmine-issue-writing', 'references/bdd-verification-note.md', 'BLOCKED']) {
    assert.ok(criteria.includes(source), source);
  }
  for (const entry of [audit, draft, criteria]) assert.doesNotMatch(entry, /## 修正結果|修正項目 N/);
  for (const check of ['claims', 'counts', 'versions', 'coverage', 'layout', 'item:原條號', 'attachment:檔名']) {
    assert.ok(draft.includes('| ' + check + ' |'), check);
  }
});
