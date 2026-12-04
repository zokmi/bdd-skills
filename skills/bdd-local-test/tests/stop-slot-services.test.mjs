import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { stopSlotServices } from '../scripts/lib/stop-slot-services.mjs';
import { listProcessIdentities, listProcesses } from '../scripts/lib/windows-host.mjs';
import { worktreeFixture } from './worktree-fixture.mjs';

function checkoutPaths() {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-stop-')));
  const root = path.join(dir, 'test repo');
  const other = root + '-other';
  const profile = path.join(root, 'login profile');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(other);
  const file = path.join(root, 'app.js');
  fs.writeFileSync(file, 'fixture');
  const slot = path.join(dir, 'bdd-loopback-slot');
  fs.writeFileSync(slot, '5');
  return { dir, root, other, profile, file, slot };
}

let shared;
const clean = dir => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
after(() => { if (shared) clean(shared.dir); });

function fixture(t, { privateCheckout = false } = {}) {
  const { dir, root, other, profile, file, slot } = privateCheckout ? checkoutPaths() : (shared ??= checkoutPaths());
  if (privateCheckout) t.after(() => clean(dir));
  const checkout = { root, gitDir: dir, isWorktree: true };
  const proc = (pid, parentPid, name, commandLine) => ({
    pid, parentPid, name, executablePath: '', commandLine, created: String(100000 + pid),
  });
  let processes = [
    proc(100, 0, 'node.exe', 'node "' + file + '"'),
    proc(101, 100, 'node.exe', 'node "' + file + '"'),
    proc(102, 0, 'chrome.exe', 'chrome "--user-data-dir=' + profile + '"'),
    proc(103, 102, 'chrome.exe', 'chrome --type=renderer --user-data-dir="' + profile + '"'),
    proc(104, 0, 'chrome.exe', 'chrome --user-data-dir="' + other + '" "' + file + '"'),
    proc(105, 0, 'node.exe', 'node "' + other + '"'),
    proc(106, 0, 'chrome.exe', 'chrome --user-data-dir="' + profile + '" --user-data-dir="' + other + '"'),
  ];
  const ip = '127.0.0.5';
  let listeners = [
    { address: ip, port: 4200, pid: 101 },
    { address: '0.0.0.0', port: 4200, pid: 105 },
    { address: '127.0.0.1', port: 4200, pid: 105 },
    { address: ip, port: 7890, pid: 104 },
  ];
  const calls = [];
  const host = {
    async listProcesses() { return processes; },
    async listListeners() { return listeners; },
    async terminateTree(pid, identity) {
      calls.push([pid, identity]);
      const removed = processes.filter(p => p.pid === pid || p.parentPid === pid);
      processes = processes.filter(p => !removed.includes(p));
      listeners = listeners.filter(l => !removed.some(p => p.pid === l.pid));
    },
  };
  function stop(options = {}) {
    return stopSlotServices(checkout, { dryRun: false, isolate: false, ports: [4200], ...options }, host);
  }
  return { stop, checkout, calls, host, slot, processes, listeners };
}

test('the CLI previews and stops only the owned Windows listener', { skip: process.platform !== 'win32' }, async () => {
  const fixture = worktreeFixture();
  let child;
  let closed;
  try {
    const checkout = fixture.init('test checkout');
    const stop = (...args) => fixture.bdd(checkout, 'stop-slot-services', ...args);
    const main = await stop('--ports', '12345');
    assert.equal(main.isWorktree, false);
    assert.deepEqual(main.stopped, []);
    const marker = path.join(checkout, '.git', 'bdd-loopback-slot');
    fs.writeFileSync(marker, '1');
    await assert.rejects(stop('--isolate', '--dry-run'), /slot/);
    fs.writeFileSync(marker, '244');
    const script = path.join(checkout, 'fixture.mjs');
    fs.writeFileSync(script, "import net from 'node:net'; const server = net.createServer(); " +
      "server.listen(0, '127.0.0.244', () => process.send(server.address().port));\n");
    child = spawn(process.execPath, [script], { cwd: checkout, stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true });
    closed = once(child, 'close');
    const port = await Promise.race([
      once(child, 'message', { signal: AbortSignal.timeout(15000) }).then(([value]) => String(value)),
      closed.then(() => { throw new Error('Fixture listener exited before publishing its port'); }),
    ]);
    const preview = await stop('--isolate', '--ports', port, '--dry-run');
    assert.deepEqual(preview.stopped.map(s => s.killedRootPid), [child.pid]);
    assert.deepEqual(preview.browsers, []);
    assert.equal(child.exitCode, null);
    const actual = await stop('--isolate', '--ports', port);
    assert.deepEqual(actual.stopped.map(s => s.killedRootPid), [child.pid]);
    assert.deepEqual(actual.remaining, []);
    assert.deepEqual(actual.remainingPids, []);
    if (child.exitCode === null && child.signalCode === null) {
      await once(child, 'exit', { signal: AbortSignal.timeout(5000) });
    }
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
    if (closed) await closed;
    await fixture.clean();
  }
});

test('requires exact listener ownership and selects the worktree browser profile independently', async t => {
  const { stop, calls } = fixture(t);
  const preview = await stop({ dryRun: true, ports: [4200, 7890] });
  assert.deepEqual(preview.stopped.map(p => p.killedRootPid), [100]);
  assert.deepEqual(preview.browsers.map(p => p.pid), [102]);
  assert.deepEqual(preview.skipped.map(p => p.pid), [105, 104]);
  assert.deepEqual(calls, []);
  const report = await stop();
  assert.deepEqual(calls, [[102, '100102'], [100, '100100']]);
  assert.deepEqual(report.remaining, []);
  assert.deepEqual(report.remainingPids, []);
});

test('main checkout needs isolation and an invalid slot fails before process enumeration', async t => {
  const { stop, checkout, host, slot } = fixture(t, { privateCheckout: true });
  checkout.isWorktree = false;
  host.listProcesses = async () => { throw new Error('unexpected process access'); };
  const report = await stop();
  assert.equal(report.isWorktree, false);
  assert.deepEqual(report.stopped, []);
  fs.writeFileSync(slot, '1');
  await assert.rejects(stop({ isolate: true }), /slot/);
});

test('a recycled parent PID and inaccessible termination never produce a successful stop', async t => {
  const { stop, host, processes } = fixture(t);
  processes.find(p => p.pid === 100).created = '99999999';
  host.terminateTree = async () => { throw new Error('process identity changed'); };
  const report = await stop();
  assert.deepEqual(report.stopped.map(p => p.killedRootPid), [101]);
  assert.deepEqual(report.remainingPids.sort(), [101, 102]);
  assert.deepEqual(report.remaining, [4200]);
  assert.deepEqual(report.terminationErrors.map(e => e.pid).sort(), [101, 102]);
});

test('reports an owned browser with an unreadable creation time before attempting termination', async t => {
  const { stop, calls, processes } = fixture(t);
  processes.find(p => p.pid === 102).created = null;
  const report = await stop({ ports: [] });
  assert.deepEqual(calls, []);
  assert.deepEqual(report.skipped.map(p => p.pid), [102]);
  assert.deepEqual(report.terminationErrors.map(p => p.pid), [102]);
});

test('a service that also listens on a wildcard or another slot is preserved even if that port was not requested', async t => {
  const { stop, calls, listeners } = fixture(t);
  listeners.push({ address: '0.0.0.0', port: 5001, pid: 101 });
  const report = await stop({ dryRun: true });
  assert.deepEqual(report.stopped, []);
  assert.ok(report.skipped.some(p => p.pid === 101 && p.port === 4200));
  assert.deepEqual(calls, []);
});

test('stops an owned child without killing the shared launcher or its other-worktree listener', async t => {
  const { stop, calls, listeners, processes } = fixture(t);
  processes.find(p => p.pid === 105).parentPid = 100;
  listeners.push({ address: '127.0.0.8', port: 5432, pid: 105 });
  const report = await stop();
  assert.deepEqual(report.stopped.map(p => p.killedRootPid), [101]);
  assert.deepEqual(calls, [[102, '100102'], [101, '100101']]);
  assert.deepEqual(report.remaining, []);
});

test('a quoted empty browser profile does not consume the following positional path', async t => {
  const { stop, checkout, processes } = fixture(t);
  const proc = processes.find(p => p.pid === 102);
  proc.commandLine = 'chrome --user-data-dir "" "' + path.join(checkout.root, 'login profile') + '"';
  assert.deepEqual((await stop({ dryRun: true })).browsers, []);
});

test('a browser profile must be an existing directory', async t => {
  const { stop, checkout, processes } = fixture(t);
  processes.find(p => p.pid === 102).commandLine = 'chrome --user-data-dir="' + path.join(checkout.root, 'app.js') + '"';
  assert.deepEqual((await stop({ dryRun: true })).browsers, []);
});

test('foreign listeners do not block a newer launcher that reused their parent PID', async t => {
  const { stop, processes } = fixture(t);
  const foreign = processes.find(p => p.pid === 105);
  foreign.parentPid = 100;
  // Adjacent Windows FILETIME ticks are indistinguishable as JavaScript Numbers.
  foreign.created = '133456789000000000';
  processes.find(p => p.pid === 100).created = '133456789000000001';
  processes.find(p => p.pid === 101).created = '133456789000000002';
  const preview = await stop({ dryRun: true });
  assert.deepEqual(preview.stopped.map(p => p.killedRootPid), [100]);
});

test('paths through a worktree directory link cannot establish ownership', async t => {
  const { stop, checkout, processes } = fixture(t, { privateCheckout: true });
  const outside = path.join(checkout.gitDir, 'external');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'app.js'), 'fixture');
  const linked = path.join(checkout.root, 'linked');
  fs.symlinkSync(outside, linked, process.platform === 'win32' ? 'junction' : 'dir');
  processes.find(p => p.pid === 101).commandLine = 'node "' + path.join(linked, 'app.js') + '"';
  processes.find(p => p.pid === 102).commandLine = 'chrome --user-data-dir="' + linked + '"';
  const preview = await stop({ dryRun: true });
  assert.deepEqual(preview.stopped, []);
  assert.deepEqual(preview.browsers, []);
});

test('an unterminated command-line quote cannot identify a listener as owned', async t => {
  const { stop, checkout, processes } = fixture(t);
  processes.find(p => p.pid === 101).commandLine = 'node "' + path.join(checkout.root, 'app.js');
  const preview = await stop({ dryRun: true });
  assert.deepEqual(preview.stopped, []);
  assert.ok(preview.skipped.some(row => row.pid === 101));
});

test('an owned browser may have an IPv6 debugging listener unless it also serves the slot', async t => {
  const { stop, listeners } = fixture(t);
  listeners.push({ address: '::1', port: 9222, pid: 102 });
  assert.deepEqual((await stop({ dryRun: true })).browsers.map(row => row.pid), [102]);
  listeners.push({ address: '127.0.0.5', port: 9333, pid: 102 });
  const shared = await stop({ dryRun: true });
  assert.deepEqual(shared.browsers, []);
  assert.ok(shared.skipped.some(row => row.pid === 102));
});

test('post-stop verification waits for the port even after the target PID has gone', async t => {
  const { stop, host, listeners } = fixture(t);
  let scans = 0;
  host.listProcessIdentities = async () => [];
  host.listListeners = async () => {
    if (++scans === 1) return listeners;
    return scans === 2 ? [{ address: '127.0.0.5', port: 4200, pid: 999 }] : [];
  };
  const result = await stop();
  assert.equal(scans, 3);
  assert.deepEqual(result.remaining, []);
});

test('a listener on multiple ports resolves ownership only once per process', async t => {
  const { stop, checkout, listeners } = fixture(t);
  listeners.push({ address: '127.0.0.5', port: 4201, pid: 101 });
  const script = path.join(checkout.root, 'app.js');
  const realpath = t.mock.method(fs.realpathSync, 'native');
  const report = await stop({ dryRun: true, ports: [4200, 4201] });
  assert.deepEqual(report.stopped.map(p => p.port), [4200, 4201]);
  assert.equal(realpath.mock.calls.filter(c => c.arguments[0] === script).length, 2); // launcher and listener
});

test('post-stop verification queries just the targets and retains an unreadable identity', async t => {
  const { stop, host } = fixture(t);
  const list = host.listProcesses;
  let scans = 0;
  host.listProcesses = async () => {
    assert.equal(++scans, 1);
    return list();
  };
  host.terminateTree = async () => { throw new Error('fixture termination failed'); };
  host.listProcessIdentities = async pids => {
    assert.deepEqual(pids.toSorted(), [100, 102]);
    return [{ pid: 100, created: null }, { pid: 102, created: '555555' }];
  };
  assert.deepEqual((await stop()).remainingPids, [100]);
});

test('native targeted identity matches the full Windows process snapshot', { skip: process.platform !== 'win32' }, async () => {
  const self = (await listProcesses()).find(p => p.pid === process.pid);
  assert.match(self.created, /^[1-9]\d*$/);
  assert.deepEqual(await listProcessIdentities([]), []);
  assert.deepEqual(await listProcessIdentities([process.pid]), [{ pid: process.pid, created: self.created }]);
});
