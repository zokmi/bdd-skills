import fs from 'node:fs';
import { timestamp } from './run-insights.mjs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';

export const hash = value => createHash('sha256').update(value).digest('hex');
const filename = index => String(index).padStart(12, '0') + '.json';

function directory() {
  const dir = process.env.BDD_RUN_REGISTRY_DIR ?? path.join(os.homedir(), '.bdd-run-registry');
  if (!path.isAbsolute(dir)) throw Error('BDD_RUN_REGISTRY_DIR must be absolute');
  return dir;
}

// Publish one fully written inode. Two contenders for the same sequence number
// cannot both win. A crash before linking leaves only an ignored staging file.
export function publish(dir, sequence, event) {
  const temp = path.join(dir, '.' + randomUUID() + '.tmp');
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try {
      const json = JSON.stringify(event);
      fs.writeFileSync(fd, '{"event":' + json + ',"checksum":"' + hash(json) + '"}\n');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    try { fs.linkSync(temp, path.join(dir, filename(sequence))); }
    catch (error) {
      if (error.code === 'EEXIST') return false;
      throw error;
    }
    return true;
  } finally { fs.unlinkSync(temp); }
}

export function initRegistry() {
  const dir = directory();
  fs.mkdirSync(dir, { mode: 0o700 });
  const registryId = randomUUID();
  if (!publish(dir, 0, { version: 1, registryId })) throw Error('Registry already exists');
  return { registryId };
}

export function readRegistry(registryId, runId) {
  const dir = directory();
  if (!fs.lstatSync(dir).isDirectory()) throw Error('Invalid registry directory');
  // Validate a dense sequence before reading any events. Bound indexes by
  // directory size so even a forged twelve-digit name cannot grow the array.
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const names = new Array(entries.length);
  let count = 0, highest = -1;
  for (const entry of entries) {
    const { name } = entry;
    if (!entry.isFile()) throw Error('Invalid registry sequence');
    if (/^\.[a-f0-9-]+\.tmp$/.test(name)) continue;
    if (!/^\d{12}\.json$/.test(name)) throw Error('Invalid registry sequence');
    const index = Number(name.slice(0, 12));
    if (index >= entries.length || names[index]) throw Error('Invalid registry sequence');
    names[index] = name;
    highest = Math.max(highest, index);
    count++;
  }
  if (highest >= count) throw Error('Invalid registry sequence');
  names.length = count;
  if (!count) throw Error('Empty registry');
  const claims = new Map(), writes = new Map();
  const retired = new Set();
  let previous, headerHash;
  for (let sequence = 0; sequence < count; sequence++) {
    const bytes = fs.readFileSync(path.join(dir, names[sequence]));
    const { event, checksum } = JSON.parse(bytes) ?? {};
    if (!event || typeof event !== 'object' || Array.isArray(event) || checksum !== hash(JSON.stringify(event))) throw Error('Registry checksum mismatch');
    if (!sequence) {
      if (event.version !== 1 || typeof registryId !== 'string' || !registryId.trim() || registryId !== event.registryId) throw Error('Registry identity mismatch');
    } else {
      if (event.previous !== previous || event.sequence !== sequence || !event.claimId) throw Error('Registry history changed');
      if (retired.has(event.claimId)) throw Error('Duplicate or closed claim');
      replay(claims, writes, event);
      // 重播時保留回查原件摘要，整輪結案須逐筆驗證。其他輪次的已結案記錄仍依下方規則釋放。
      if (event.action === 'resolve-write' && event.outcome === 'committed') {
        const claim = claims.get(event.claimId);
        (claim.committedWrites ??= []).push({ operation: event.operation, proofHash: event.proofHash });
      }
      if (runId && (event.action === 'finish' || event.action === 'release') &&
          claims.get(event.claimId).runId !== runId) {
        // Retain the ID for replay checks and all operation keys across runs.
        retired.add(event.claimId);
        claims.delete(event.claimId);
      }
    }
    previous = hash(bytes);
    if (!sequence) headerHash = previous;
  }
  return { claims, writes, retired, headerHash, previous, sequence: names.length, dir };
}

export function active(claim) {
  return !['finish', 'release'].includes(claim.phase);
}

const allowed = { start: ['claim'], interrupt: ['claim', 'start'], finish: ['start'], release: ['interrupt'] };

export function checkTransition(claim, action, writes, operation) {
  if (!claim || !active(claim)) throw Error('Unknown or closed claim');
  if (Object.hasOwn(allowed, action) &&
      (!allowed[action].includes(claim.phase) || (claim.pending && action !== 'interrupt'))) {
    throw Error('Invalid transition or unresolved write');
  }
  if (action === 'begin-write' &&
      (claim.phase !== 'start' || claim.pending || writes.has(operation) || claim.operations?.has(operation))) {
    throw Error('Operation already recorded or not started');
  }
}

function replay(claims, writes, event) {
  const { claimId, action, operation, outcome } = event;
  if (typeof claimId !== 'string' || !claimId.trim()) throw Error('Invalid claim identity');
  if (action === 'begin-write' && (typeof operation !== 'string' || !/^[0-9a-f]{64}$/.test(operation))) {
    throw Error('Invalid operation SHA-256');
  }
  if (action === 'claim') {
    if (claims.has(claimId)) throw Error('Duplicate claim');
    claims.set(claimId, { ...event, lastEventAt: event.at, phase: action, pending: null, operations: null });
    return;
  }
  const claim = claims.get(claimId);
  checkTransition(claim, action, writes, operation);
  claim.lastEventAt = event.at;
  switch (action) {
    case 'first-operation': {
      const first = timestamp(event.firstAt);
      if (claim.phase !== 'start' || claim.firstAt || !claim.scenarioId ||
          !(timestamp(claim.startedAt) <= first && first <= timestamp(event.at))) {
        throw Error('Expected a unique first operation after start and before recording');
      }
      claim.firstAt = event.firstAt;
      break;
    }
    case 'begin-write':
      claim.pending = operation;
      (claim.operations ??= new Set()).add(operation);
      writes.set(operation, 'pending');
      break;
    case 'resolve-write':
      if (!operation || claim.pending !== operation || !['committed', 'absent'].includes(outcome)) throw Error('No matching pending write');
      claim.pending = null;
      if (outcome === 'committed') writes.set(operation, outcome);
      else {
        writes.delete(operation);
        if (event.stop) claim.stop = event.stop;
      }
      break;
    case 'start':
    case 'interrupt':
    case 'finish':
    case 'release': {
      if (action === 'start') claim.startedAt = event.at;
      claim.phase = action;
      if (!active(claim)) claim.operations = null;
      claim.resultHash = event.resultHash;
      break;
    }
    default: throw Error('Invalid registry action');
  }
}

// A competing append invalidates the whole decision, including its resource set.
// Never retry a stale decision at a new sequence number.
export function appendEvent(registry, change) {
  const { dir, sequence, previous, claims, writes } = registry;
  if (registry.retired?.has(change.claimId)) throw Error('Duplicate or closed claim');
  const event = { ...change, at: new Date().toISOString(), sequence, previous };
  // Test the transition against only the affected state. Losing the link
  // race must not mark a write as pending in the caller's snapshot.
  const current = claims.get(change.claimId);
  const pending = new Map();
  const begin = change.action === 'begin-write';
  const writing = begin || change.action === 'resolve-write';
  if (current) {
    // Only begin-write adds a key. Check the original set without mutating
    // it, then stage just that key until the atomic publication succeeds.
    if (begin && current.operations?.has(change.operation)) throw Error('Operation already recorded or not started');
    pending.set(change.claimId, begin ? { ...current, operations: null } : { ...current });
  }
  const keys = writing ? new Map() : undefined;
  if (writing && writes.has(change.operation)) keys.set(change.operation, writes.get(change.operation));
  replay(pending, keys, event);
  checkRegistryCursor(registry);
  if (!publish(dir, sequence, event)) return false;
  const next = pending.get(change.claimId);
  if (begin && current.operations) {
    current.operations.add(change.operation);
    next.operations = current.operations;
  }
  claims.set(change.claimId, next);
  if (writing) {
    if (keys.has(change.operation)) writes.set(change.operation, keys.get(change.operation));
    else writes.delete(change.operation);
  }
  return true;
}

/** 管線在結案後固定該筆歷史。後續可追加，不能退回結案前或用其他有效分支取代。 */
export function pinFinish({ sequence, claimId }) {
  const file = path.join(directory(), filename(sequence));
  const bytes = fs.readFileSync(file);
  const { event, checksum } = JSON.parse(bytes);
  if (event?.action !== 'finish' || event.sequence !== sequence || event.claimId !== claimId ||
      checksum !== hash(JSON.stringify(event))) throw Error('本輪結案登記不符');
  const digest = hash(bytes);
  /** 與登記簿重播並用，核對上輪已確認的結案事件。 */
  return function verifyFinish() {
    if (!fs.lstatSync(file).isFile() || hash(fs.readFileSync(file)) !== digest) throw Error('已確認的歷史遭更動');
  };
}

export function checkRegistryCursor({ dir, sequence, headerHash, previous }) {
  // A writer may have appended while a read-only report was being assembled.
  function matches(index, expected) {
    const file = path.join(dir, filename(index));
    return fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() && hash(fs.readFileSync(file)) === expected;
  }
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() ||
      !matches(sequence - 1, previous) || (sequence > 1 && !matches(0, headerHash)) ||
      fs.lstatSync(path.join(dir, filename(sequence)), { throwIfNoEntry: false })) {
    throw Error('Registry changed during query. Read again.');
  }
}
