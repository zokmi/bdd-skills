import assert from 'node:assert/strict';
import { ChildProcess, execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { prepareWorktreeCli } from '../scripts/lib/prepare-worktree-cli.mjs';
import { allocateSlot, existingSlot, loopbackCommand, parsePorts, worktreeInfo } from '../scripts/lib/loopback-slot.mjs';
import { listProcesses, withAllocationLocks } from '../scripts/lib/windows-host.mjs';
import { copyEmptyGitDir } from './empty-git-fixture.mjs';
import { worktreeFixture } from './worktree-fixture.mjs';

const cli = fileURLToPath(new URL('../scripts/cli.mjs', import.meta.url));
const run = promisify(execFile);

// Only for sequential follow-up calls. Concurrency and cold startup use real CLI processes.
async function localCommand(t, cwd, registry, command, args) {
  const previousDir = process.cwd(), previousRegistry = process.env.BDD_LOOPBACK_REGISTRY_DIR;
  const output = t.mock.method(console, 'log', () => {});
  try {
    process.chdir(cwd);
    process.env.BDD_LOOPBACK_REGISTRY_DIR = registry;
    assert.equal(await command(args), 0);
    assert.equal(output.mock.callCount(), 1);
    return JSON.parse(output.mock.calls[0].arguments[0]);
  } finally {
    output.mock.restore();
    process.chdir(previousDir);
    if (previousRegistry === undefined) delete process.env.BDD_LOOPBACK_REGISTRY_DIR;
    else process.env.BDD_LOOPBACK_REGISTRY_DIR = previousRegistry;
  }
}

function fixture(t, { gitCheckout = true } = {}) {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-slot-migration-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const registry = path.join(tmp, 'registry');
  const repo = path.join(tmp, 'repo');
  const git = (...args) => execFileSync('git', args, { cwd: tmp, encoding: 'utf8' }).trim();
  if (gitCheckout) {
    fs.mkdirSync(repo);
    copyEmptyGitDir(repo);
  } else {
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  }
  const env = { ...process.env, BDD_LOOPBACK_REGISTRY_DIR: registry };
  const allocate = async (...args) => {
    const { stdout } = await run(process.execPath, [cli, 'loopback-slot', ...args], { cwd: repo, env });
    return JSON.parse(stdout);
  };
  return { tmp, repo, registry, git, allocate };
}

test('ordinary checkout keeps default localhost and port validation happens before allocation', async t => {
  const { repo, registry, allocate } = fixture(t);
  assert.deepEqual(parsePorts([80, , ' 00443,80', ['4200', ' 5000']]), [80, 443, 80, 4200, 5000]);
  for (const value of [0, 65536, 80.5, NaN, '1e3', [undefined]]) assert.throws(() => parsePorts(value), /Ports/);
  const cwd = process.cwd();
  const native = t.mock.method(fs.realpathSync, 'native');
  try {
    process.chdir(repo);
    const info = worktreeInfo();
    assert.equal(info.gitDir, info.commonDir);
    assert.equal(native.mock.callCount(), 1);
  } finally { process.chdir(cwd); native.mock.restore(); }
  const slot = await allocate();
  assert.equal(slot.slot, 1);
  assert.equal(slot.isolated, false);
  assert.equal(slot.isWorktree, false);
  assert.equal(slot.registryPath, null);
  assert.deepEqual(slot.portMappings, []);
  assert.equal(path.relative(fs.realpathSync.native(slot.root), fs.realpathSync.native(repo)), '');
  await assert.rejects(localCommand(t, repo, registry, loopbackCommand, ['--isolate', '--ports', '65536']), /1\.\.65535/);
  await assert.rejects(allocateSlot({ cwd: repo, isolate: true, ports: [5000], keepPorts: [5001] }), /--keep-port.*--ports/);
  await assert.rejects(allocateSlot({ cwd: repo, isolate: true, ports: [5000], keepPorts: [''] }), /--keep-port/);
  assert.equal(fs.existsSync(registry), false);
});

test('worktree paths retain Git path characters and invalid endpoint roots fail before Git', t => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-slot-path-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  assert.throws(() => existingSlot(parent, { root: 'relative' }), /different worktree/);
  const repo = path.join(parent, process.platform === 'win32' ? 'space in name' : 'multi\nline ');
  fs.mkdirSync(repo);
  copyEmptyGitDir(repo);
  const info = worktreeInfo(repo);
  assert.equal(path.relative(fs.realpathSync.native(repo), info.root), '');
  assert.equal(info.gitDir, fs.realpathSync.native(path.join(repo, '.git')));
  assert.equal(info.commonDir, info.gitDir);
});

test('a writer that lost its native lock cannot publish a stale reservation', { skip: process.platform !== 'win32' }, async t => {
  const { repo, registry } = fixture(t, { gitCheckout: false });
  const gitDir = path.join(repo, '.git');
  const ledger = path.join(registry, 'reservations.json');
  const marker = path.join(gitDir, 'bdd-loopback-slot');
  let interrupted = false;
  const replacement = JSON.stringify({ version: 1, leases: [{ gitDir, slot: 3 }] });
  await assert.rejects(withAllocationLocks(registry, gitDir, async publish => {
    // Only interrupt this test's own child holding the unique temporary registry.
    const holder = (await listProcesses()).filter(p => p.parentPid === process.pid &&
      p.name === 'windows-host.exe' && p.commandLine?.includes(registry) && p.commandLine.includes(gitDir));
    assert.equal(holder.length, 1);
    process.kill(holder[0].pid);
    await withAllocationLocks(registry, gitDir, commit => commit({ gitDir, registryJson: replacement, slot: 3 }));
    interrupted = true;
    await publish({ gitDir, registryJson: '{}', slot: 2 });
  }));
  assert.equal(interrupted, true);
  assert.equal(fs.readFileSync(ledger, 'utf8'), replacement);
  assert.equal(fs.readFileSync(marker, 'utf8').trim(), '3');
});

test('both legacy FileShare.None locks exclude old writers and allocation preserves v1 reservations', {
  skip: process.platform !== 'win32',
}, async t => {
  const { tmp, repo, registry } = fixture(t);
  async function allocate() {
    const previous = process.env.BDD_LOOPBACK_REGISTRY_DIR;
    const cwd = process.cwd();
    try {
      process.env.BDD_LOOPBACK_REGISTRY_DIR = registry;
      process.chdir(repo);
      return await allocateSlot({ isolate: true });
    } finally {
      process.chdir(cwd);
      if (previous === undefined) delete process.env.BDD_LOOPBACK_REGISTRY_DIR;
      else process.env.BDD_LOOPBACK_REGISTRY_DIR = previous;
    }
  }
  const legacy = path.join(tmp, 'another-repo.git');
  fs.mkdirSync(legacy);
  const marker = path.join(legacy, 'bdd-loopback-slot');
  fs.writeFileSync(marker, '2');
  fs.mkdirSync(registry);
  const file = path.join(registry, 'reservations.json');
  const original = '\uFEFF' + JSON.stringify({ version: 1, leases: [{ slot: 2, gitDir: legacy }] });
  fs.writeFileSync(file, original);
  await withAllocationLocks(registry, path.join(repo, '.git'), async () => {
    // FileShare.None rejects a second writable handle to either legacy lock, even in a Node process.
    for (const lock of [path.join(registry, 'allocation.lock'), path.join(repo, '.git', 'bdd-loopback-allocation.lock')]) {
      assert.throws(() => fs.closeSync(fs.openSync(lock, 'r+')), { code: 'EBUSY' });
    }
  });
  const hostCommands = [];
  const spawn = ChildProcess.prototype.spawn;
  t.mock.method(ChildProcess.prototype, 'spawn', function(options) {
    if (path.basename(options.file).toLowerCase() === 'windows-host.exe') hostCommands.push(options.args[1]);
    return spawn.call(this, options);
  });
  const selected = await allocate();
  assert.deepEqual(hostCommands, ['lock']);
  assert.ok(selected.slot > 2);
  const stable = fs.readFileSync(file, 'utf8');
  assert.equal((await allocate()).slot, selected.slot);
  assert.equal(fs.readFileSync(file, 'utf8'), stable);
  fs.writeFileSync(path.join(repo, '.git', 'bdd-loopback-slot'), '2');
  await assert.rejects(allocate(), /不一致/);
  assert.equal(fs.readFileSync(file, 'utf8'), stable);
  assert.equal(fs.readFileSync(marker, 'utf8'), '2');
  const corrupt = Buffer.concat([Buffer.from('{"version":1,"leases":[],"metadata":"'), Buffer.from([0xff]), Buffer.from('"}')]);
  fs.writeFileSync(file, corrupt);
  await assert.rejects(allocate(), /UTF-8/);
  assert.deepEqual(fs.readFileSync(file), corrupt);
});

test('concurrent worktrees in two repositories reserve and reuse distinct slots before listening', {
  skip: process.platform !== 'win32',
}, async t => {
  const fixture = worktreeFixture();
  t.after(fixture.clean);
  const repos = fixture.initProjects(['project-a', 'project-b']);
  const allocate = target => fixture.bdd(target, 'loopback-slot', '--ports', '4200,9453');
  async function allocateTogether(targets) {
    const results = await Promise.allSettled(targets.map(allocate));
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    return results.map(result => result.value);
  }
  const targets = repos.flatMap((repo, i) => ['one', 'two'].map(name => fixture.worktree(repo, i + '-' + name)));
  const first = await allocateTogether(targets);
  assert.equal(new Set(first.map(r => r.ip)).size, 4);
  const reused = await allocateTogether(targets);
  assert.deepEqual(reused.map(r => [r.root, r.ip]), first.map(r => [r.root, r.ip]));
  const fresh = repos.flatMap((repo, i) => ['three', 'four'].map(name => fixture.worktree(repo, i + '-' + name)));
  const next = await allocateTogether(fresh);
  assert.equal(new Set(first.concat(next).map(r => r.ip)).size, 8);

  const marker = path.join(repos[1], '.git', 'bdd-loopback-slot');
  fs.writeFileSync(marker, String(first[0].slot));
  await assert.rejects(fixture.bdd(repos[1], 'loopback-slot', '--isolate'), /已由其他工作區預約/);
});

test('worktree preparation rejects invalid inputs before creating output', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-prepare-inputs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const output = path.join(dir, 'output');
  const manifest = path.join(dir, 'existing.json');
  const empty = path.join(dir, 'empty.json');
  fs.writeFileSync(empty, '');
  const original = JSON.stringify({ isolationId: 'previous' });
  fs.writeFileSync(manifest, original);
  const trace = path.join(dir, 'git.log');
  const previousTrace = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = trace;
  t.after(() => {
    if (previousTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = previousTrace;
  });
  for (const [args, message] of [
    [['--storage-state', path.join(dir, 'missing.json')], /StorageState must be an existing, nonempty file/],
    [['--cli-path', path.join(dir, 'missing.js')], /CliPath must be an existing, nonempty file/],
    [['--storage-state', empty], /StorageState must be an existing, nonempty file/],
    [['--storage-state', dir], /StorageState must be an existing, nonempty file/],
    [['--cli-path', empty], /CliPath must be an existing, nonempty file/],
    [['--cli-path', dir], /CliPath must be an existing, nonempty file/],
    [['--ports', '0'], /1\.\.65535/],
    [['--brief'], /--brief requires --manifest/],
    [['--manifest', manifest], /Manifest already exists/],
    [['--manifest', output], /Manifest file would be an output directory/],
    [['--manifest', output, '--output-dir', path.join(output, 'nested')], /Manifest file would be an output directory/],
    [['--manifest', path.join(dir, 'absent', 'new.json')], /Manifest directory/],
    [['--output-dir', empty], /Output must be a directory/],
  ]) {
    await assert.rejects(prepareWorktreeCli(['--ports', '4200', '--output-dir', output, ...args]), message);
    assert.equal(fs.existsSync(output), false);
  }
  assert.equal(fs.readFileSync(manifest, 'utf8'), original);
  const source = { root: dir, isWorktree: false, isolated: true, slot: 9, ip: '127.0.0.9',
    chromiumArg: '--host-resolver-rules=MAP localhost 127.0.0.9', registryPath: path.join(dir, 'other-registry') };
  assert.throws(() => existingSlot(dir, { ...source, ip: '127.0.0.10' }), /isolation/);
  assert.throws(() => existingSlot(dir, { ...source, chromiumArg: '' }), /resolver/);
  assert.throws(() => existingSlot(dir, source), /different registry/);
  assert.equal(fs.existsSync(trace), false);
});

test('batch prepares each checkout and port with one private compiler launch and reports resumable failures', {
  skip: process.platform !== 'win32',
}, async t => {
  const fixture = worktreeFixture();
  t.after(fixture.clean);
  const root = fixture.root, repo = fixture.init('source');
  const a = fixture.worktree(repo, 'isolated-a'), b = fixture.worktree(repo, 'isolated-b');
  const owner = net.createServer();
  await new Promise((resolve, reject) => owner.once('error', reject).listen(0, '0.0.0.0', resolve));
  t.after(() => owner.listening && new Promise(resolve => owner.close(resolve)));
  const port = String(owner.address().port);
  const hooks = path.join(root, 'starts.cjs');
  fs.writeFileSync(hooks, [
    "const { ChildProcess } = require('node:child_process'), fs = require('node:fs');",
    "const spawn = ChildProcess.prototype.spawn;",
    "ChildProcess.prototype.spawn = function(options) {",
    "  fs.appendFileSync(process.env.BDD_TEST_STARTS, JSON.stringify([options.file, options.args[1]]) + '\\n');",
    "  return spawn.call(this, options);",
    "};",
  ].join('\n'));
  for (const cwd of [a, b]) fs.writeFileSync(path.join(cwd, 'state.json'), '{}');
  const opts = manifest => ['--ports', port, '--storage-state', 'state.json', '--output-dir', 'results',
    '--manifest', 'results/' + manifest + '.json', '--brief'];
  async function prepare(label, cwd, args, count, status = 0) {
    const starts = path.join(root, label + '.log'), trace = path.join(root, label + '.trace');
    const result = await run(process.execPath, ['--require', hooks, cli, 'prepare-worktree-cli', ...args], { cwd, windowsHide: true,
      env: { ...process.env, BDD_LOOPBACK_REGISTRY_DIR: '../registry',
        GIT_TRACE2_EVENT: trace, BDD_TEST_STARTS: starts } })
      .then(out => ({ ...out, code: 0 }), error => error);
    assert.equal(result.code, status, result.stderr);
    const calls = fs.readFileSync(starts, 'utf8').trimEnd().split('\n').map(s => JSON.parse(s));
    assert.equal(calls.filter(([file]) => path.basename(file).toLowerCase() === 'csc.exe').length, 1);
    const helpers = calls.filter(([file]) => path.basename(file).toLowerCase() === 'windows-host.exe');
    assert.deepEqual(helpers.map(([, command]) => command), Array(count).fill('lock'));
    assert.equal(new Set(helpers.map(([file]) => file)).size, 1);
    assert.equal(fs.existsSync(helpers[0][0]), false, 'each private helper is removed at process exit');
    assert.equal(fs.readFileSync(trace, 'utf8').split('\n').filter(s => s && JSON.parse(s).event === 'start').length, count);
    return JSON.parse(result.stdout);
  }
  const first = await prepare('first', a, opts('single'), 1);
  assert.ok(first.occupied.some(row => row.pid === process.pid && row.process));
  assert.notEqual(first.effectivePorts[0], Number(port));
  await new Promise(resolve => owner.close(resolve));
  const requests = [
    { cwd: 'isolated-a', args: opts('a1') }, { cwd: 'isolated-b', args: opts('b1') },
    { cwd: 'isolated-a', args: opts('a2') }, { cwd: 'isolated-b', args: opts('b1') },
    { cwd: 'isolated-a', args: opts('later') },
  ];
  const batch = path.join(root, 'batch.json');
  fs.writeFileSync(batch, JSON.stringify(requests));
  const partial = await prepare('batch', b, ['--batch', batch], 3, 2);
  assert.deepEqual(partial.completed.map(r => r.ip), [first.ip, partial.completed[1].ip, first.ip]);
  assert.notEqual(partial.completed[1].ip, first.ip);
  assert.equal(new Set(partial.completed.map(r => r.isolationId)).size, 3);
  for (const [i, receipt] of partial.completed.entries()) {
    const worktree = i === 1 ? b : a;
    assert.deepEqual(receipt.occupied, []);
    assert.deepEqual(receipt.effectivePorts, [Number(port)]);
    const manifest = JSON.parse(fs.readFileSync(receipt.manifest));
    assert.equal(path.relative(manifest.preflight.root, worktree), '');
    assert.equal(manifest.preflight.registryPath, path.join(root, 'registry', 'reservations.json'));
    assert.equal(path.dirname(receipt.manifest), path.join(worktree, 'results'));
    assert.equal(manifest.storageState, path.join(worktree, 'state.json'));
  }
  assert.equal(partial.failed.item, 4);
  assert.equal(partial.failed.cwd, b);
  assert.match(partial.failed.error, /Manifest already exists/);
  assert.equal(partial.remaining, 1);
  assert.equal(fs.existsSync(path.join(a, 'results', 'later.json')), false);
  fs.writeFileSync(batch, JSON.stringify(requests.slice(4)));
  const resumed = await prepare('resume', repo, ['--batch', batch], 1);
  assert.equal(resumed.completed[0].ip, first.ip);
  assert.ok(fs.existsSync(resumed.completed[0].manifest));
});

test('single and batch sessions reuse the owner service endpoint with private browser settings', {
  skip: process.platform !== 'win32',
}, async t => {
  const f = worktreeFixture();
  t.after(f.clean);
  const repo = f.init('project');
  const checkout = f.worktree(repo, 'feature');
  async function listen(host, port) {
    const server = net.createServer();
    await new Promise((resolve, reject) => server.once('error', reject).listen({ host, port, exclusive: true }, resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    return server.address().port;
  }
  const originalPort = await listen('0.0.0.0', 0);
  const ownerFile = path.join(checkout, 'owner', 'prepared.json');
  const ownerState = path.join(checkout, 'owner-state.json'), ownerCli = path.join(checkout, 'owner-cli.js');
  fs.writeFileSync(ownerState, '{}');
  fs.writeFileSync(ownerCli, '// fixture');
  const prepare = (cwd, ...args) => f.bdd(cwd, 'prepare-worktree-cli', ...args);
  const owner = await prepare(checkout, '--ports', [originalPort, originalPort].join(','), '--output-dir', 'owner', '--manifest', ownerFile,
    '--storage-state', ownerState, '--cli-path', ownerCli);
  const ownerBytes = fs.readFileSync(ownerFile);
  const [effectivePort] = owner.effectivePorts;
  assert.notEqual(effectivePort, originalPort);
  await listen(owner.preflight.ip, effectivePort);

  const reuse = ['--reuse-endpoints', path.relative(checkout, ownerFile)];
  const single = await localCommand(t, checkout, path.join(f.root, 'registry'), prepareWorktreeCli,
    [...reuse, '--output-dir', 'single']);
  const batchFile = path.join(f.root, 'sessions.json');
  const consumerState = path.join(checkout, 'consumer-state.json');
  fs.writeFileSync(consumerState, '{}');
  fs.writeFileSync(batchFile, JSON.stringify([{ cwd: 'feature', args: [...reuse, '--output-dir', 'batch',
    '--manifest', 'batch/prepared.json', '--brief', '--storage-state', consumerState] }]));
  const { completed: [receipt] } = await prepare(repo, '--batch', batchFile);
  const batch = JSON.parse(fs.readFileSync(receipt.manifest));
  assert.equal(receipt.endpointSource, ownerFile);
  assert.equal(receipt.occupied, null);
  assert.deepEqual(receipt.effectivePorts, [effectivePort]);
  assert.deepEqual(receipt.portMappings, batch.portMappings);
  assert.equal(single.storageState, undefined);
  assert.equal(batch.storageState, consumerState);
  assert.equal(new Set([owner, single, batch].map(session => session.isolationId)).size, 3);
  for (const [session, dir] of [[single, 'single'], [batch, 'batch']]) {
    assert.equal(session.status, 'configuration-only');
    assert.equal(session.endpointSource, ownerFile);
    assert.equal(session.preflight.occupied, null);
    assert.deepEqual(session.ports, owner.ports);
    assert.deepEqual(session.portMappings, owner.portMappings);
    assert.deepEqual(session.preflight.portMappings, owner.portMappings);
    assert.equal(session.preflight.ip, owner.preflight.ip);
    assert.equal(session.cliPath, undefined);
    assert.equal(path.dirname(session.configPath), path.join(checkout, dir));
    const config = JSON.parse(fs.readFileSync(session.configPath));
    assert.equal(config.outputDir, path.join(checkout, dir, session.isolationId));
    assert.deepEqual(config.browser.launchOptions.args, [owner.preflight.chromiumArg]);
  }

  const invalidOut = path.join(f.root, 'invalid-output');
  const rejectArgs = ['--reuse-endpoints', ownerFile, '--output-dir', invalidOut];
  const rejectPrepare = (cwd, ...args) => localCommand(t, cwd, path.join(f.root, 'registry'), prepareWorktreeCli, args);
  await assert.rejects(rejectPrepare(repo, ...rejectArgs), /different worktree/i);
  for (const args of [['--ports', String(originalPort)], ['--keep-original-ports'], ['--keep-port', String(originalPort)], ['--isolate']]) {
    await assert.rejects(prepareWorktreeCli([...rejectArgs, ...args]), /port allocation options/i);
  }
  const inconsistent = path.join(checkout, 'inconsistent.json');
  fs.writeFileSync(inconsistent, JSON.stringify({ ...owner, effectivePorts: [originalPort] }));
  await assert.rejects(prepareWorktreeCli(['--reuse-endpoints', inconsistent, '--output-dir', invalidOut]), /mapping/i);
  fs.writeFileSync(inconsistent, JSON.stringify({ ...owner, preflight: { ...owner.preflight, chromiumArg: '' } }));
  await assert.rejects(rejectPrepare(checkout, '--reuse-endpoints', inconsistent, '--output-dir', invalidOut), /resolver/i);
  await assert.rejects(prepareWorktreeCli([...rejectArgs, '--manifest', ownerFile]), /already exists/i);
  const marker = path.join(f.git('-C', checkout, 'rev-parse', '--absolute-git-dir'), 'bdd-loopback-slot');
  fs.writeFileSync(marker, String(owner.preflight.slot === 254 ? 253 : 254));
  await assert.rejects(rejectPrepare(checkout, ...rejectArgs), /slot/i);
  assert.equal(fs.existsSync(invalidOut), false);
  assert.deepEqual(fs.readFileSync(ownerFile), ownerBytes);
});

test('worktree preparation isolates sessions and uses a bindable port on collision', {
  skip: process.platform !== 'win32',
}, async t => {
  const fixture = worktreeFixture();
  t.after(fixture.clean);
  const repo = fixture.init('project');
  const a = fixture.worktree(repo, 'a');
  const b = fixture.worktree(repo, 'b');
  const state = path.join(fixture.root, 'private state.json');
  const installed = path.join(fixture.root, 'installed cli.js');
  fs.writeFileSync(state, '{"cookies":[],"origins":[]}');
  fs.writeFileSync(installed, '// fixture');
  const output = path.join(fixture.root, 'output');
  const prepare = (checkout, ports, ...rest) =>
    localCommand(t, checkout, path.join(fixture.root, 'registry'), prepareWorktreeCli,
      ['--ports', ports, '--output-dir', output, ...rest]);
  const local = (command, ...args) => localCommand(t, a, path.join(fixture.root, 'registry'), command, args);
  const manifest = path.join(output, 'prepared.json');
  const configured = await prepare(a, '4200,5000', '--storage-state', state, '--cli-path', installed, '--manifest', manifest);
  assert.deepEqual(JSON.parse(fs.readFileSync(manifest, 'utf8')), configured);
  const before = fs.readdirSync(output);
  await assert.rejects(prepare(a, '4200', '--manifest', path.join(output, 'absent', 'prepared.json')));
  assert.deepEqual(fs.readdirSync(output), before);
  assert.equal(configured.storageState, state);
  assert.equal(configured.cliPath, installed);
  assert.deepEqual(configured.ports, [4200, 5000]);
  const config = JSON.parse(fs.readFileSync(configured.configPath, 'utf8'));
  assert.equal(config.outputDir, path.join(output, configured.isolationId));
  assert.equal(config.browser.isolated, true);
  if (process.platform === 'win32') assert.equal(config.browser.launchOptions.headless, true);
  assert.deepEqual(config.browser.contextOptions.viewport, { width: 1920, height: 1080 });
  assert.equal(config.browser.contextOptions.deviceScaleFactor, 1);
  assert.deepEqual(config.browser.launchOptions.args, [configured.preflight.chromiumArg]);
  assert.match(configured.isolationId, /^bdd-cli-[a-f0-9]{32}$/);
  const fresh = await prepare(a, '4200,5000');
  const freshConfig = JSON.parse(fs.readFileSync(fresh.configPath, 'utf8'));
  assert.equal(freshConfig.outputDir, path.join(output, fresh.isolationId));
  assert.notEqual(freshConfig.outputDir, config.outputDir);
  assert.equal(fresh.storageState, undefined);
  assert.notEqual(fresh.isolationId, configured.isolationId);
  assert.equal(fresh.preflight.slot, configured.preflight.slot);

  async function listen(host, port) {
    const server = net.createServer();
    await new Promise((resolve, reject) => server.once('error', reject).listen({ host, port, exclusive: true }, resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    return server;
  }
  const owner = await listen('0.0.0.0', 0);
  const port = owner.address().port;
  const fallbackManifest = path.join(output, 'fallback.json');
  const receipt = await prepare(a, String(port), '--brief', '--manifest', path.relative(a, fallbackManifest),
    '--storage-state', state, '--cli-path', installed);
  const fallback = JSON.parse(fs.readFileSync(fallbackManifest, 'utf8'));
  assert.deepEqual(receipt, {
    manifest: fallbackManifest, isolationId: fallback.isolationId, configPath: fallback.configPath,
    status: 'configuration-only', isolated: true, ip: fallback.preflight.ip, occupied: fallback.preflight.occupied,
    portMappings: fallback.portMappings, effectivePorts: fallback.effectivePorts,
  });
  assert.equal(fallback.storageState, state);
  assert.equal(fallback.cliPath, installed);
  assert.ok(receipt.occupied.some(listener => listener.port === port && listener.pid === process.pid));
  const [mapping] = receipt.portMappings;
  assert.equal(mapping.originalPort, port);
  assert.notEqual(mapping.effectivePort, port);
  assert.deepEqual(receipt.effectivePorts, [mapping.effectivePort]);
  assert.ok(mapping.effectivePort > 0);
  await listen(receipt.ip, mapping.effectivePort);
  const fixed = await local(loopbackCommand, '--ports', [port, port].join(','), '--keep-original-ports');
  assert.deepEqual(fixed.portMappings, [{ originalPort: port, effectivePort: port }]);
  assert.equal(fixed.occupied.filter(listener => listener.pid === process.pid && listener.port === port).length, 2);
  assert.equal(owner.address().port, port);

  // The API is already in use by this batch. Only the conflicting UI listener needs a new port.
  const uiPort = mapping.effectivePort;
  const mixed = await local(prepareWorktreeCli, '--ports', [port, uiPort].join(','), '--output-dir', output, '--keep-port', String(port));
  assert.deepEqual(mixed.portMappings[0], { originalPort: port, effectivePort: port });
  assert.equal(mixed.portMappings[1].originalPort, uiPort);
  assert.notEqual(mixed.portMappings[1].effectivePort, uiPort);
  assert.notEqual(mixed.portMappings[1].effectivePort, port);
  await listen(mixed.preflight.ip, mixed.portMappings[1].effectivePort);
  const pinned = await local(loopbackCommand, '--ports', [uiPort, port].join(','),
    '--keep-port', String(port), '--keep-port', [port, uiPort].join(','));
  assert.deepEqual(pinned.effectivePorts, [uiPort, port]);
  await assert.rejects(local(prepareWorktreeCli, '--ports', String(port), '--output-dir', output, '--keep-port', String(uiPort)), /--keep-port.*--ports/);

  const mainManifest = path.join(output, 'main.json');
  const main = await prepare(repo, '4200', '--manifest', mainManifest);
  assert.deepEqual(JSON.parse(fs.readFileSync(main.configPath, 'utf8')).browser.launchOptions.args, []);
  const mainSession = await fixture.bdd(repo, 'prepare-worktree-cli', '--reuse-endpoints', mainManifest, '--output-dir', output);
  assert.equal(mainSession.preflight.registryPath, null);
  assert.equal(mainSession.preflight.isolated, false);
  assert.deepEqual(mainSession.portMappings, main.portMappings);
  assert.deepEqual(JSON.parse(fs.readFileSync(mainSession.configPath, 'utf8')).browser.launchOptions.args, []);
  function marker(checkout) {
    const pointer = fs.readFileSync(path.join(checkout, '.git'), 'utf8').trimEnd();
    assert.ok(pointer.startsWith('gitdir: '), 'expected a linked worktree');
    return path.resolve(checkout, pointer.slice('gitdir: '.length), 'bdd-loopback-slot');
  }
  const markerB = marker(b);
  fs.writeFileSync(markerB, String(configured.preflight.slot));
  await assert.rejects(local(loopbackCommand), /重複/);
  fs.writeFileSync(markerB, '254');
  fs.writeFileSync(marker(a), '1');
  await assert.rejects(local(loopbackCommand), /無效/);
});
