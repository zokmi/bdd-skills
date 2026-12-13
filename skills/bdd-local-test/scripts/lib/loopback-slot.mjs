import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { git } from './verification-git.mjs';
import { listListeners, processNames, withAllocationLocks } from './windows-host.mjs';

export function parsePorts(values = []) {
  const invalid = () => new Error('Ports 必須是專案原有埠號（1..65535）');
  const ports = [];
  const input = Array.isArray(values) ? values : [values];
  input.forEach(value => {
    if (typeof value === 'number') {
      if (!Number.isInteger(value) || value < 1 || value > 65535) throw invalid();
      ports.push(value);
      return;
    }
    for (const token of String(value).split(/[,\s]+/)) {
      if (!token) continue;
      const port = Number(token);
      if (!/^\d+$/.test(token) || port < 1 || port > 65535) throw invalid();
      ports.push(port);
    }
  });
  return ports;
}

export function worktreeInfo(cwd = '.') {
  const fields = ['--show-toplevel', '--absolute-git-dir', '--git-common-dir'];
  const read = args => git(cwd, ['rev-parse', '--path-format=absolute', ...args]);
  const terminator = process.platform === 'win32' ? /\r?\n$/ : /\n$/;
  const lines = read(fields).replace(terminator, '').split(process.platform === 'win32' ? /\r?\n/ : '\n');
  // rev-parse does not quote pathnames. Embedded newlines need separate field reads.
  const [root, gitPath, commonPath] = lines.length === fields.length ? lines :
    fields.map(field => read([field]).replace(terminator, ''));
  const gitDir = fs.realpathSync.native(gitPath);
  const commonDir = commonPath === gitPath ? gitDir : fs.realpathSync.native(commonPath);
  return { root, gitDir, commonDir, isWorktree: Boolean(path.relative(gitDir, commonDir)) };
}

const marker = 'bdd-loopback-slot';
const validSlot = n => Number.isInteger(n) && n >= 2 && n <= 254;
const dirKey = dir => process.platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir);

function registryFile(cwd) {
  const directory = process.env.BDD_LOOPBACK_REGISTRY_DIR || path.join(os.homedir(), '.bdd-loopback', 'registry-v1');
  return path.resolve(cwd, directory, 'reservations.json');
}

function readOptional(file) {
  let bytes;
  try { bytes = fs.readFileSync(file); }
  catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new Error('無效的 UTF-8 slot 登記：' + file); }
}

function readSlot(dir) {
  const raw = readOptional(path.join(dir, marker));
  if (raw === null) return null;
  const n = Number(raw.trim());
  if (!/^\d+$/.test(raw.trim()) || !validSlot(n)) throw new Error('無效的 worktree slot：' + dir);
  return n;
}

function readRegistry(file) {
  const raw = readOptional(file);
  const data = raw === null ? { version: 1, leases: [] } : JSON.parse(raw);
  if (data?.version !== 1 || !Array.isArray(data.leases)) throw new Error('無效的跨 repo slot 登記，停止分配');
  const live = [];
  const owners = new Set();
  const slotOwners = new Map();
  const registered = new Map();
  for (const lease of data.leases) {
    if (!lease || !validSlot(lease.slot) || typeof lease.gitDir !== 'string' || !path.isAbsolute(lease.gitDir)) {
      throw new Error('無效的跨 repo slot 登記，停止分配');
    }
    const current = readSlot(lease.gitDir);
    if (current === null) continue;
    if (current !== lease.slot) throw new Error('既有 slot 與跨 repo 登記不一致，未重新分配');
    const owner = dirKey(lease.gitDir);
    if (slotOwners.has(lease.slot) || owners.has(owner)) throw new Error('跨 repo slot 登記重複，停止分配');
    owners.add(owner);
    slotOwners.set(lease.slot, owner);
    registered.set(lease.gitDir, lease.slot);
    live.push(lease);
  }
  return { data, live, owners, slotOwners, registered };
}

function registeredSiblings(commonDir, own, slotAt) {
  const trees = path.join(commonDir, 'worktrees');
  let entries = [];
  try { entries = fs.readdirSync(trees, { withFileTypes: true }); }
  catch (err) { if (err.code !== 'ENOENT') throw err; }
  const slots = new Set();
  function include(dir) {
    if (dirKey(dir) === own) return;
    const slot = slotAt(dir);
    if (slot !== null) slots.add(slot);
  }
  include(commonDir);
  for (const entry of entries) if (entry.isDirectory()) include(path.join(trees, entry.name));
  return slots;
}

async function reserve(info, registry, listeners, ports) {
  const { commonDir, gitDir } = info;
  const directory = path.dirname(registry);
  return withAllocationLocks(directory, commonDir, async (publish, readListeners, readNames) => {
    const { data, live, owners, slotOwners, registered } = readRegistry(registry);
    // Both allocation locks are held. Only reuse validated live markers at
    // their exact directory spelling; legacy or missing leases need a fresh read.
    const slotAt = dir => registered.get(dir) ?? readSlot(dir);
    const own = dirKey(gitDir);
    const siblings = registeredSiblings(commonDir, own, slotAt);
    const existing = slotAt(gitDir);
    let slot = existing;
    if (slot === null) {
      const addresses = new Set();
      for (const row of await listeners(readListeners)) addresses.add(row.address);
      for (let n = 2; n <= 254; n++) {
        if (!slotOwners.has(n) && !siblings.has(n) && !addresses.has('127.0.0.' + n)) { slot = n; break; }
      }
      if (slot === null) throw new Error('127.0.0.2 ~ 127.0.0.254 都已被分配，請清理不用的 worktree');
    }
    if (siblings.has(slot)) throw new Error('worktree slot ' + slot + ' 重複，停止測試並確認既有服務歸屬');
    if (slotOwners.has(slot) && slotOwners.get(slot) !== own) {
      throw new Error('跨 repo slot ' + slot + ' 已由其他工作區預約，停止並確認既有服務歸屬');
    }
    const count = data.leases.length;
    const alreadyReserved = owners.has(own);
    if (!alreadyReserved) live.push({ gitDir, slot });
    const registryJson = !alreadyReserved || live.length !== count
      ? JSON.stringify({ ...data, leases: live }, null, 2) : null;
    // Reusing a lease still needs today's socket table. Its lock holder already
    // has the native listener reader, so a second helper process is unnecessary.
    const occupied = ports.requested.size ? await occupiedPorts('127.0.0.' + slot, ports, await listeners(readListeners), readNames) : [];
    // Only the owner of both OS locks may publish the reservation and marker.
    if (registryJson !== null || existing === null) await publish({ gitDir, registryJson, slot: existing === null ? slot : null });
    return { slot, occupied };
  });
}

async function bind(host, port) {
  const server = net.createServer(socket => socket.destroy());
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host, port, exclusive: true }, () => {
      server.removeListener('error', reject);
      resolve(server);
    });
  });
}

const close = server => new Promise(resolve => server.close(resolve));

// A consumer can use an existing allocation, but must not acquire a new lease or remap an occupied port.
export function existingSlot(cwd, source) {
  if (!source || typeof source.root !== 'string' || !path.isAbsolute(source.root)) {
    throw new Error('Endpoint manifest belongs to a different worktree.');
  }
  const { slot, isolated } = source;
  if (typeof isolated !== 'boolean' || (isolated ? !validSlot(slot) : source.isWorktree || slot !== 1 || source.registryPath !== null) ||
      source.ip !== '127.0.0.' + slot) throw new Error('Endpoint manifest does not match the worktree isolation.');
  const registryPath = isolated ? registryFile(cwd) : null;
  if (source.chromiumArg !== resolverArg(isolated, source.ip)) throw new Error('Source resolver does not match the endpoint IP.');
  if (isolated && (typeof source.registryPath !== 'string' || !path.isAbsolute(source.registryPath) ||
      path.relative(registryPath, source.registryPath) !== '')) throw new Error('The source worktree slot uses a different registry.');
  const info = worktreeInfo(cwd);
  if (source.isWorktree !== info.isWorktree || (source.root !== info.root &&
      path.relative(fs.realpathSync.native(source.root), fs.realpathSync.native(info.root)) !== '')) {
    throw new Error('Endpoint manifest belongs to a different worktree.');
  }
  if (isolated) {
    const own = dirKey(info.gitDir);
    if (readRegistry(registryPath).slotOwners.get(slot) !== own ||
        registeredSiblings(info.commonDir, own, readSlot).has(slot)) {
      throw new Error('The source worktree slot is no longer registered to this checkout.');
    }
  }
  return slotDetails(info, isolated, registryPath, slot);
}

function resolverArg(isolated, ip) {
  return isolated ? '--host-resolver-rules=MAP localhost ' + ip : '';
}

function slotDetails(info, isolated, registryPath, slot) {
  const ip = '127.0.0.' + slot;
  const chromiumArg = resolverArg(isolated, ip);
  const profile = path.join(os.tmpdir(), 'bdd-chrome-slot' + slot);
  return {
    slot, ip, isWorktree: info.isWorktree, isolated, registryPath, root: info.root, chromiumArg,
    chromeCommand: isolated ? 'chrome.exe --user-data-dir="' + profile + '" "' + chromiumArg + '"' : '',
  };
}

async function mapPorts(ip, requested, occupied, fixedPorts) {
  if (fixedPorts.size === requested.size) return Array.from(requested, port => ({ originalPort: port, effectivePort: port }));
  const busy = new Set(occupied.map(l => l.port));
  const held = [];
  const mappings = [];
  try {
    for (const originalPort of requested) {
      if (fixedPorts.has(originalPort)) {
        mappings.push({ originalPort, effectivePort: originalPort });
        continue;
      }
      let effectivePort = originalPort;
      if (!busy.has(originalPort)) {
        try { held.push(await bind(ip, originalPort)); }
        catch (err) {
          if (!['EACCES', 'EADDRINUSE'].includes(err.code)) throw err;
          busy.add(originalPort);
        }
      }
      if (busy.has(originalPort)) {
        effectivePort = null;
        for (let attempt = 0; attempt < 10; attempt++) {
          const server = await bind(ip, 0);
          const candidate = server.address().port;
          if (!requested.has(candidate)) {
            held.push(server);
            effectivePort = candidate;
            break;
          }
          await close(server);
        }
        if (effectivePort === null) throw new Error('無法為 ' + ip + ':' + originalPort + ' 分配臨時埠');
      }
      mappings.push({ originalPort, effectivePort });
    }
  } finally { await Promise.all(held.map(close)); }
  return mappings;
}

export async function allocateSlot({ cwd = '.', ports = [], isolate = false, keepOriginalPorts = false, keepPorts } = {}) {
  const portList = parsePorts(ports);
  const requested = new Set(portList);
  const selection = { portList, requested };
  const fixedPorts = new Set(parsePorts(keepPorts));
  if (keepPorts !== undefined && !fixedPorts.size) throw new Error('Expected a port for --keep-port.');
  for (const port of fixedPorts) {
    if (!requested.has(port)) throw new Error('--keep-port ' + port + ' must be listed in --ports.');
  }
  const info = worktreeInfo(cwd);
  const isolated = info.isWorktree || isolate;
  let snapshot;
  const listeners = (read = listListeners) => snapshot ??= read();
  let registryPath = null;
  let slot = 1, occupied = [];
  if (isolated) {
    registryPath = registryFile(cwd);
    ({ slot, occupied } = await reserve(info, registryPath, listeners, selection));
  } else if (portList.length) {
    occupied = await occupiedPorts('127.0.0.1', selection, await listeners(), processNames);
  }
  const details = slotDetails(info, isolated, registryPath, slot);
  const portMappings = await mapPorts(details.ip, requested, occupied, isolated && !keepOriginalPorts ? fixedPorts : requested);
  return {
    ...details, occupied, portMappings, effectivePorts: portMappings.map(p => p.effectivePort),
  };
}

async function occupiedPorts(ip, { portList, requested }, listeners, namesFor) {
  const byPort = new Map(), pids = new Set();
  for (const listener of listeners) {
    if (!requested.has(listener.port) || (listener.address !== ip && listener.address !== '0.0.0.0' && listener.address !== '::')) continue;
    if (!byPort.has(listener.port)) byPort.set(listener.port, []);
    byPort.get(listener.port).push(listener);
    pids.add(listener.pid);
  }
  if (!pids.size) return [];
  const names = await namesFor([...pids]);
  const occupied = [];
  // Preserve duplicate requests in the receipt while resolving each listener only once.
  for (const port of portList) {
    const matches = byPort.get(port);
    if (matches) for (const listener of matches) occupied.push({ ...listener, process: names.get(listener.pid) ?? null });
  }
  return occupied;
}

export async function loopbackCommand(args) {
  const { values } = parseArgs({ args, options: {
    ports: { type: 'string', multiple: true }, isolate: { type: 'boolean' },
    'keep-original-ports': { type: 'boolean' }, 'keep-port': { type: 'string', multiple: true },
  } });
  const result = await allocateSlot({
    ports: values.ports, isolate: values.isolate, keepOriginalPorts: values['keep-original-ports'], keepPorts: values['keep-port'],
  });
  console.log(JSON.stringify(result));
  return 0;
}
