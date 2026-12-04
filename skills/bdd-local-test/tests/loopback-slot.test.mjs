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
import { allocateSlot, parsePorts, worktreeInfo } from '../scripts/lib/loopback-slot.mjs';
import { listProcesses, withAllocationLocks } from '../scripts/lib/windows-host.mjs';
import { copyEmptyGitDir } from './empty-git-fixture.mjs';
import { worktreeFixture } from './worktree-fixture.mjs';

const cli = fileURLToPath(new URL('../scripts/bdd.mjs', import.meta.url));
const run = promisify(execFile);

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
  await assert.rejects(allocate('--isolate', '--ports', '65536'));
  assert.equal(fs.existsSync(registry), false);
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
  ]) {
    await assert.rejects(prepareWorktreeCli(['--ports', '4200', '--output-dir', output, ...args]), message);
    assert.equal(fs.existsSync(output), false);
  }
  assert.equal(fs.readFileSync(manifest, 'utf8'), original);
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
    fixture.bdd(checkout, 'prepare-worktree-cli', '--ports', ports, '--output-dir', output, ...rest);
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
  const fixed = await fixture.bdd(a, 'loopback-slot', '--ports', [port, port].join(','), '--keep-original-ports');
  assert.deepEqual(fixed.portMappings, [{ originalPort: port, effectivePort: port }]);
  assert.equal(fixed.occupied.filter(listener => listener.pid === process.pid && listener.port === port).length, 2);
  assert.equal(owner.address().port, port);

  const main = await prepare(repo, '4200');
  assert.deepEqual(JSON.parse(fs.readFileSync(main.configPath, 'utf8')).browser.launchOptions.args, []);
  function marker(checkout) {
    const pointer = fs.readFileSync(path.join(checkout, '.git'), 'utf8').trimEnd();
    assert.ok(pointer.startsWith('gitdir: '), 'expected a linked worktree');
    return path.resolve(checkout, pointer.slice('gitdir: '.length), 'bdd-loopback-slot');
  }
  const markerB = marker(b);
  fs.writeFileSync(markerB, String(configured.preflight.slot));
  await assert.rejects(fixture.bdd(a, 'loopback-slot'), /重複/);
  fs.writeFileSync(markerB, '254');
  fs.writeFileSync(marker(a), '1');
  await assert.rejects(fixture.bdd(a, 'loopback-slot'), /無效/);
});
