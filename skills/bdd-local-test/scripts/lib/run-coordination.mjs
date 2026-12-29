import { recordTransition } from './run-handoff.mjs';
import { timestamp } from './run-insights.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { requireUniqueReceiptOptions } from './receipt-options.mjs';
import { exclusiveResource, parseContractJson, parseContract } from './parallel-contracts.mjs';
import { artifact } from './summary-evidence.mjs';
import { active, checkTransition, appendEvent, hash, initRegistry, readRegistry } from './run-registry.mjs';

const digest = /^[0-9a-f]{64}$/;
const identity = (...parts) => hash(JSON.stringify(parts));
const lower = id => id.trim().toLowerCase();
function readStateBytes(file) {
  if (!fs.lstatSync(file).isFile()) throw Error('Expected a regular run-state.json');
  return fs.readFileSync(file);
}

function lockIdentityCache() {
  const caches = new Map();
  return (type, value, local) => {
    let cache = caches.get(type);
    if (!cache) caches.set(type, cache = new Map());
    if (!cache.has(value)) cache.set(value, type === 'version' ? identity(value) :
      type === 'local' ? identity(type, local, value) : identity(type, value));
    return cache.get(value);
  };
}

function sameLocks(a, b) {
  return Array.isArray(a) && a.length === b.length && a.every((lock, i) =>
    lock.id === b[i].id && lock.exclusive === b[i].exclusive && lock.version === b[i].version &&
    Object.keys(lock).length === 3);
}

function locksFor(a, config, cached = lockIdentityCache()) {
  const locks = new Map();
  let serviceVersion;
  function add(id, exclusive, version = null) {
    const prior = locks.get(id);
    if (prior && prior.version !== version) throw Error('Conflicting target versions');
    if (prior && (prior.exclusive || !exclusive)) return;
    locks.set(id, { id, exclusive: exclusive || Boolean(prior?.exclusive), version });
  }
  if (a.browser.isolationId) add(cached('browser', lower(a.browser.isolationId)), true);
  for (const r of a.resources) {
    if (!r.id.trim()) throw Error('Blank resource ID');
    const target = config.targets && !Array.isArray(config.targets) && typeof config.targets === 'object' && Object.hasOwn(config.targets, r.id) && config.targets[r.id];
    if (typeof target !== 'string' || !target.trim()) throw Error('Missing shared target: ' + r.id);
    const version = r.type === 'service' ? (serviceVersion ??= cached('version', a.target.serviceVersion)) : null;
    const exclusive = exclusiveResource(r);
    add(cached('target', lower(target)), exclusive, version);
    add(cached('local', lower(r.id), a.runId), exclusive, version);
  }
  return [...locks.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function reservationIndex(registry, runId) {
  const held = new Map(), latest = new Map(), targets = new Map();
  let order = 0;
  function reserve(claim) {
    for (const lock of claim.locks) {
      // A lookup skips at most one owner. Only the first two holders of
      // each access/version combination can therefore affect the answer.
      let variants = targets.get(lock.id);
      if (!variants) targets.set(lock.id, variants = new Map());
      const key = lock.exclusive ? 'exclusive' : lock.version;
      const pair = variants.get(key);
      if (!pair) variants.set(key, [{ claim, order }]);
      else if (pair.length === 1) pair.push({ claim, order });
    }
    order++;
  }
  for (const claim of registry.claims.values()) {
    const open = active(claim);
    if (open) reserve(claim);
    if (claim.runId !== runId) continue;
    const key = lower(claim.groupId);
    if (open) held.set(key, claim);
    if (!latest.has(key) || latest.get(key).attempt <= claim.attempt) latest.set(key, claim);
  }
  function conflict(locks, skip) {
    let first;
    for (const lock of locks) {
      const variants = targets.get(lock.id);
      if (!variants) continue;
      for (const [key, pair] of variants) {
        if (!lock.exclusive && key === lock.version) continue;
        const item = pair[0].claim === skip ? pair[1] : pair[0];
        if (item?.order === 0) return item.claim;
        if (item && (!first || item.order < first.order)) first = item;
      }
    }
    return first?.claim;
  }
  return { held, latest, reserve, conflict };
}

function mark(row, reason, status = 'waiting') {
  delete row.item;
  Object.assign(row, { status, reason });
}

export function overlay(context, registry = readRegistry(context.coordination.registryId, context.report.runId), candidate, candidateLocks) {
  const { report, entries, coordination } = context;
  const { runId, groups } = report;
  const { held, latest, reserve, conflict } = reservationIndex(registry, runId);
  const coordinated = coordination.version === 1 && coordination.allParticipants === true;
  const cached = lockIdentityCache();
  const groupKeys = new Set();
  const keys = new Map();
  for (const row of groups) {
    const id = lower(row.groupId);
    if (!id || groupKeys.has(id)) throw Error('Ambiguous coordination group ID');
    groupKeys.add(id);
    keys.set(row, id);
  }
  // A replacement plan can omit a group that is still active on the original plan.
  let mixed = !coordinated;
  for (const [id, claim] of held) {
    if (!groupKeys.has(id) || (context.root && claim.root !== context.root)) mixed = true;
  }
  for (const row of groups) {
    const key = keys.get(row);
    const current = held.get(key);
    const previous = latest.get(key);
    if (current && current === candidate) continue;
    if (current) {
      row.claimId = current.claimId;
      row.lastEventAt = current.lastEventAt;
      row.phase = current.phase;
      row.claimedAttempt = current.attempt;
      if (current.pending) row.pendingOperation = current.pending;
      if ((context.root && current.root !== context.root) || current.groupId !== row.groupId ||
          current.assignmentHash !== row.assignmentSha256 || current.planHash !== report.approvedPlanSha256 ||
          current.attempt !== row.attempt || report.issue || !coordinated ||
          !sameLocks(current.locks, locksFor(entries.get(row.groupId).assignment, coordination, cached))) {
        mixed = true;
        mark(row, 'claim-drift', 'unknown');
      } else if (current.pending || current.phase === 'interrupt') {
        mark(row, current.pending ? 'verify-write' : 'confirm-stop', 'interrupted');
      } else if (row.status === 'completed' || row.status === 'incomplete' || row.status === 'unverified') {
        mark(row, 'confirm-result', 'unverified');
      } else if (row.status === 'ready' || row.status === 'running') {
        mark(row, current.phase === 'claim' ? 'claimed' : 'active', 'running');
      }
    } else if (previous && previous.attempt >= row.attempt) {
      if ((context.root && previous.root !== context.root) || previous.groupId !== row.groupId ||
          previous.phase !== 'finish' || previous.attempt !== row.attempt ||
          (previous.stateVersion === 2 && !context.snapshot?.structured) ||
          previous.planHash !== report.approvedPlanSha256 || !row.released || !coordinated ||
          previous.assignmentHash !== row.assignmentSha256 ||
          previous.resultHash !== row.resultSha256 || row.status !== 'completed' ||
          !sameLocks(previous.locks, locksFor(entries.get(row.groupId).assignment, coordination, cached))) {
        mark(row, 'new-attempt-required', 'unverified');
      } else {
        entries.get(row.groupId).finishedClaim = previous;
      }
    } else if (row.status === 'running' || row.status === 'completed' || row.resultSha256) {
      mixed = true;
    } else if (row.status === 'unknown' && !report.issue && coordinated) {
      // M1 only reserves local IDs. An unobserved writer may hold a physical alias.
      const a = entries.get(row.groupId)?.assignment;
      if (a) reserve({ locks: locksFor(a, coordination, cached), groupId: row.groupId });
    }
  }
  report.coordinationEnabled = !mixed && !report.issue;
  const completed = new Set();
  for (const g of groups) if (g.status === 'completed') completed.add(g.groupId);
  for (const row of groups) {
    if (row.status !== 'ready') continue;
    if (mixed) { mark(row, 'mixed-participants', 'unknown'); continue; }
    const a = entries.get(row.groupId).assignment;
    const blocker = a.dependsOn.find(id => !completed.has(id));
    if (blocker !== undefined) {
      row.owner = blocker;
      mark(row, 'dependency');
      continue;
    }
    const locks = candidateLocks?.groupId === row.groupId ? candidateLocks.locks : locksFor(a, coordination, cached);
    const other = conflict(locks, candidate?.groupId === row.groupId ? candidate : undefined);
    if (other) {
      row.owner = other.groupId;
      mark(row, 'target-busy');
    } else {
      reserve({ locks, groupId: a.groupId });
    }
  }
}

export function recoveryAction({ status, reason, phase, claimId, pendingOperation }, enabled) {
  return pendingOperation ? 'verify-write'
    : phase === 'interrupt' ? 'confirm-stop'
    : reason === 'confirm-result' ? 'check-result-and-release'
    : claimId ? (status === 'running' ? 'contact-owner' : 'verify-owner-and-version')
    : reason === 'mixed-participants' ? 'verify-participants'
    : reason === 'new-attempt-required' ? 'review-before-retry'
    : ['review-required', 'plan-changed'].includes(reason) ? 'review-plan'
    : ({ completed: 'retain', ready: enabled ? 'check-and-claim' : 'manual-review', running: 'contact-owner',
      waiting: 'restore-prerequisite', incomplete: 'review-failure', unverified: 'check-evidence' })[status] ?? 'verify-observation';
}

export function recovery(row, enabled) {
  const { groupId, attempt, status, reason, phase, claimId, pendingOperation, claimedAttempt } = row;
  const action = recoveryAction(row, enabled);
  return { groupId, attempt, status, reason, action, claimId, phase, claimedAttempt, pendingOperation, lastEventAt: row.lastEventAt };
}

function savedProof(claim, filename) {
  const file = artifact(claim.root, path.join(claim.folder, filename), true);
  const bytes = fs.readFileSync(file);
  return { proof: parseContractJson(bytes, file), proofHash: hash(bytes) };
}

function originalAssignment(claim) {
  const file = artifact(claim.root, path.join(claim.folder, 'assignment.json'), true);
  const assignmentBytes = fs.readFileSync(file);
  if (hash(assignmentBytes) !== claim.assignmentHash) throw Error('Original assignment changed');
  return parseContract(assignmentBytes, file, 'assignment');
}

function confirmRelease(claim) {
  const { proof, proofHash } = savedProof(claim, 'resource-release.json');
  const a = originalAssignment(claim);
  const resultFile = artifact(claim.root, path.join(claim.folder, 'result.json'), true);
  const resultBytes = fs.readFileSync(resultFile);
  const result = parseContract(resultBytes, resultFile, 'result');
  if (proof?.contractVersion !== 1 || Object.keys(proof).length !== 9 || proof.requestId !== claim.claimId ||
      proof.testProcessesStopped !== true || typeof proof.reason !== 'string' || !proof.reason.trim() ||
      typeof proof.savedResult !== 'string' || !proof.savedResult.trim() ||
      fs.realpathSync.native(artifact(a.outputDir, proof.savedResult, true)) !== fs.realpathSync.native(resultFile) ||
      result.approvedPlanSha256 !== claim.planHash ||
      ['runId', 'groupId', 'attempt'].some(k => proof[k] !== claim[k] || result[k] !== claim[k])) {
    throw Error('Stop confirmation or saved result does not match claim');
  }
  for (const list of [proof.resources, result.resourceStates]) {
    const ids = new Set(a.resources.map(r => lower(r.id)));
    if (!Array.isArray(list) || list.length !== ids.size || list.some(r =>
      r?.released !== true || typeof r.id !== 'string' || r.id.trim() !== r.id ||
      (list === proof.resources && Object.keys(r).length !== 2) || !ids.delete(lower(r.id))) || ids.size) {
      throw Error('Missing resource release');
    }
  }
  const resultHash = hash(resultBytes);
  if (claim.stop && (claim.stop.proofHash !== proofHash || claim.stop.resultHash !== resultHash)) {
    throw Error('Stop evidence changed after reconciliation');
  }
  return { proofHash, resultHash };
}

function resolveWrite(claim) {
  if (!claim.pending) throw Error('No pending write');
  const { proof, proofHash } = savedProof(claim, 'write-' + claim.pending + '.json');
  if (proof?.claimId !== claim.claimId || proof.operation !== claim.pending ||
      proof.checked !== true || !['committed', 'absent'].includes(proof.outcome) ||
      typeof proof.evidence !== 'string' || !proof.evidence.trim() ||
      typeof proof.evidenceSha256 !== 'string' || !digest.test(proof.evidenceSha256) ||
      ['runId', 'groupId', 'attempt'].some(k => Object.hasOwn(proof, k) && proof[k] !== claim[k])) throw Error('Write outcome not verified');
  if (proof.outcome === 'absent' && claim.phase !== 'interrupt') throw Error('Confirm stop before accepting absence');
  if (proof.outcome === 'committed') originalAssignment(claim);
  const folder = path.join(claim.root, claim.folder);
  const evidence = artifact(folder, proof.evidence, true, true);
  if (path.dirname(evidence) === folder &&
      /^(?:assignment|result|resource-release|write-[0-9a-f]{64})\.json$/i.test(path.basename(evidence))) {
    throw Error('Expected independent lookup evidence');
  }
  if (hash(fs.readFileSync(evidence)) !== proof.evidenceSha256) throw Error('Write evidence changed');
  if (proof.outcome === 'absent') {
    return { operation: claim.pending, outcome: proof.outcome, proofHash, stop: confirmRelease(claim) };
  }
  return { operation: claim.pending, outcome: proof.outcome, proofHash };
}

/** 重查已結案組別的所有寫入回執和獨立業務回查證據，不重送寫入。 */
export function verifyFinishedWrites(claim) {
  if (claim?.phase !== 'finish') throw Error('缺少結案登記');
  for (const { operation, proofHash } of claim.committedWrites ?? []) {
    const proof = resolveWrite({ ...claim, pending: operation });
    if (proof.outcome !== 'committed' || proof.proofHash !== proofHash) throw Error('寫入查證原件已變更');
  }
}

/** 重查已持有執行權的工程組。套用其他組的觀察與實體資源占用時只排除自己的鎖。 */
export function checkRecordClaim(context, registry, row, claimId) {
  const { report, root, entries, coordination, snapshot } = context;
  const { groupId } = row;
  const claim = registry.claims.get(claimId);
  const locks = locksFor(entries.get(groupId).assignment, coordination);
  if (claim?.phase !== 'start' || claim.pending || claim.root !== root || claim.runId !== report.runId ||
      claim.groupId !== groupId || claim.attempt !== row.attempt || claim.assignmentHash !== row.assignmentSha256 ||
      claim.planHash !== report.approvedPlanSha256 || !sameLocks(claim.locks, locks) ||
      (claim.stateVersion === 2 && !snapshot.structured)) throw Error('存證登記不符');
  overlay(context, registry, claim, { groupId, locks });
  if (!report.coordinationEnabled || row.status !== 'ready') throw Error('存證隔離條件失效');
}

/** API 新增前比對未轉換的活動與租戶。v2 前置回執亦須對應同一租戶。 */
export function checkWriteObservation(observation, structured, tenant) {
  if (observation?.activity !== 'running' ||
      ((structured || Object.hasOwn(observation, 'tenant')) && observation.tenant !== tenant) ||
      (structured && observation.fixtureResult?.tenant !== tenant)) {
    throw Error('API 寫入需要仍在執行且租戶一致的觀察與前置回執');
  }
}

/** 單步和同輪調度共用同一份領取事件欄位，保存當下的核准版、鎖定與就緒時間。 */
function claimFields({ root, report, entries, snapshot }, row, locks) {
  const { groupId, attempt, assignmentSha256 } = row;
  const { file, timing } = entries.get(groupId);
  return { ...timing, stateVersion: snapshot.structured ? 2 : 1, runId: report.runId, groupId, attempt,
    planHash: report.approvedPlanSha256, assignmentHash: assignmentSha256, locks,
    root, folder: path.relative(root, path.dirname(file)) };
}

/** 每次發布都由原子登記檢查游標，只傳回本次成功的事件。 */
function publishTransition(registry, event, runId, group, attempt) {
  if (!appendEvent(registry, event)) throw Error('Registry changed. Recheck run status before continuing.');
  const { action, claimId, outcome } = event;
  if (['claim', 'start', 'first-operation'].includes(action)) recordTransition(registry.claims.get(claimId));
  return { action, runId, groupId: group, attempt, claimId, sequence: registry.sequence, outcome };
}

/** 僅重用套用時剛核驗且選中的就緒組。開始前依新登記重查所有原件、版本與資源。 */
export function dispatchSelected(context, selected, loadRun) {
  const { root, report, entries, registry, coordination, snapshotHash } = context;
  const { runId, approvedPlanSha256: planHash } = report;
  const row = report.groups.find(g => g.groupId === selected.groupId);
  if (!report.coordinationEnabled || row?.status !== 'ready' || row.attempt !== selected.attempt ||
      row.assignmentSha256 !== selected.assignmentSha256) throw Error('調度組別已變更');
  const locks = locksFor(entries.get(row.groupId).assignment, coordination);
  const event = { action: 'claim', claimId: randomUUID(), ...claimFields(context, row, locks) };
  const receipt = publishTransition(registry, event, runId, row.groupId, row.attempt);
  const start = transition('start', { dir: root, 'run-id': runId, group: row.groupId, 'claim-id': receipt.claimId },
    loadRun, { snapshotHash, planHash, sequence: receipt.sequence + 1, claim: registry.claims.get(receipt.claimId) });
  return { receipt, start };
}

/** 驗證並登記狀態轉移。批次領取及同輪開始僅接受同一份預覽及本次連續發布的事件。 */
export function transition(action, values, loadRun, expected) {
  const { dir, group, 'run-id': runId, 'claim-id': id } = values;
  if (action === 'claim' && !digest.test(values['assignment-sha256'])) throw Error('Invalid assignment SHA-256');
  if (action === 'begin-write' && !digest.test(values.operation)) throw Error('Invalid operation SHA-256');
  const at = action === 'first-operation' ? timestamp(values.at) : undefined;
  if (action === 'first-operation' && !Number.isFinite(at)) throw Error('Invalid operation timestamp');
  const root = fs.realpathSync.native(dir);
  const stateFile = path.join(root, 'run-state.json');
  const bytes = readStateBytes(stateFile);
  const snapshot = parseContractJson(bytes, stateFile);
  // API 批次每一筆都要先看原始觀察，避免就緒檢查暫時將自己的 running 轉為 idle 後失去區別。
  if (action === 'begin-write' && values.requireRunning) {
    checkWriteObservation(snapshot?.groups?.find(row => row.groupId === group), snapshot?.contractVersion === 2, values.tenant);
  }
  const fullCheck = ['claim', 'start', 'begin-write', 'finish'].includes(action);
  if (fullCheck && (snapshot?.coordination?.version !== 1 || snapshot.coordination.allParticipants !== true)) {
    throw Error('Recheck plan and M2 participation');
  }
  if (![1, 2].includes(snapshot?.contractVersion) || snapshot.runId !== runId ||
      typeof snapshot.coordination?.registryId !== 'string' || !snapshot.coordination.registryId.trim()) throw Error('M2 registry binding required');
  const registry = readRegistry(snapshot.coordination.registryId, runId);
  const claim = registry.claims.get(id);
  if (expected && (hash(bytes) !== expected.snapshotHash || registry.sequence !== expected.sequence ||
      (action === 'start' ? !isDeepStrictEqual(claim, expected.claim) : registry.previous !== expected.previous))) {
    throw Error('調度預覽已變更');
  }
  if (action !== 'claim' && (!claim || claim.root !== root || claim.runId !== runId || claim.groupId !== group)) {
    throw Error('Claim does not belong to this run and group');
  }

  if (fullCheck && claim?.stateVersion === 2 && snapshot.contractVersion !== 2) {
    throw Error('Structured claim requires run-state v2');
  }
  if (claim) checkTransition(claim, action, registry.writes, values.operation);
  const event = { action, claimId: id ?? randomUUID() };
  if (action === 'first-operation') {
    event.firstAt = new Date(at).toISOString();
  } else if (action === 'release') {
    Object.assign(event, confirmRelease(claim));
  } else if (action === 'resolve-write') {
    Object.assign(event, resolveWrite(claim));
  } else if (action !== 'interrupt') {
    const context = loadRun(root, runId, action === 'begin-write' ? group : undefined,
      { bytes, snapshot, expectedHash: values['assignment-sha256'] }, group);
    const { coordination, report, entries } = context;
    if ((expected && report.approvedPlanSha256 !== expected.planHash) ||
        coordination?.registryId !== snapshot.coordination.registryId || report.issue ||
        coordination.version !== 1 || coordination.allParticipants !== true) throw Error('Recheck plan and M2 participation');
    const row = report.groups.find(g => g.groupId === group);
    if (!row) throw Error('Unknown group');
    const { assignment } = entries.get(group);
    const locks = locksFor(assignment, coordination);
    if (claim && (claim.assignmentHash !== row.assignmentSha256 || claim.planHash !== report.approvedPlanSha256 ||
        JSON.stringify(claim.locks) !== JSON.stringify(locks))) throw Error('Claim binding changed');
    if (action === 'finish') {
      if (row.status !== 'completed' || !row.released) throw Error('Verified completion and release required');
      event.resultHash = row.resultSha256;
    } else {
      // Keep our reservation visible to other candidates while rechecking our own readiness.
      overlay(context, registry, claim, { groupId: group, locks });
      if (row.status !== 'ready') throw Error('Not ready: ' + row.reason);
      if (action === 'claim') {
        Object.assign(event, claimFields(context, row, locks));
      }
      if (action === 'begin-write') {
        const resource = assignment.resources.find(r => r.id === values.resource);
        if (resource?.type !== 'data' || resource.access !== 'exclusive-write' ||
            !assignment.environment.writeAuthorized || !assignment.dataScope.some(v => lower(v) === lower(resource.id))) {
          throw Error('Expected authorized exclusive data resource and SHA-256 operation key');
        }
        event.operation = values.operation;
      }
    }
    context.verify();
  }
  if (!fullCheck && !bytes.equals(readStateBytes(stateFile))) throw Error('Run changed during transition');
  return publishTransition(registry, event, runId, group, event.attempt ?? claim.attempt);
}

/** 由調度器沿用單組領取的授權、鎖定和發布檢查，回傳該次新建的領取回執。 */
export function claimScheduled(context, row, loadRun, cursor) {
  return transition('claim', {
    dir: context.root, 'run-id': context.report.runId,
    group: row.groupId, 'assignment-sha256': row.assignmentSha256,
  }, loadRun, { snapshotHash: context.snapshotHash, planHash: context.report.approvedPlanSha256, ...cursor });
}

/** 單步命令與同輪管線共用原有登記和狀態轉移，不快取執行權。 */
export function coordinate(action, args, loadRun, emit = row => console.log(JSON.stringify(row))) {
  if (action === 'init' && !args.length) {
    emit(initRegistry());
    return 0;
  }
  const actions = ['claim', 'start', 'first-operation', 'begin-write', 'resolve-write', 'interrupt', 'release', 'finish'];
  if (!actions.includes(action)) throw Error('Expected status, next, resume --preview, init or ' + actions.join(', '));
  const fields = ['dir', 'run-id', 'group', action === 'claim' ? 'assignment-sha256' : 'claim-id'];
  if (action === 'first-operation') fields.push('at');
  if (action === 'begin-write') fields.push('resource', 'operation');
  const { values, tokens } = parseArgs({ args, tokens: true,
    options: Object.fromEntries(fields.map(k => [k, { type: 'string' }])) });
  requireUniqueReceiptOptions(tokens, fields);
  for (const field of fields) if (!values[field]?.trim()) throw Error('Missing --' + field);
  emit(transition(action, values, loadRun));
  return 0;
}
