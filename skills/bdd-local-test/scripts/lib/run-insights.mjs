export function timestamp(value) {
  if (typeof value !== 'string' ||
      !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return NaN;
  // Registry timestamps are already canonical UTC. Round-trip once to reject
  // normalized calendar overflows without parsing midnight separately.
  if (value.length === 24 && value.endsWith('Z')) {
    const time = Date.parse(value);
    return Number.isFinite(time) && new Date(time).toISOString() === value ? time : NaN;
  }
  const date = value.slice(0, 10);
  const midnight = Date.parse(date);
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== date) return NaN;
  return Date.parse(value);
}

const iso = ms => new Date(ms).toISOString();

export class TimingError extends Error {}

// Freeze the actual prerequisites for this attempt before observations rotate.
export function claimTiming(snapshot, assignment) {
  if (!assignment.scenarios.length) return {};
  const scenarioId = assignment.scenarios[0].id;
  const { approvedAt, observed, groups } = snapshot;
  const { prerequisites } = groups.get(assignment.groupId);
  const timing = { scenarioId };
  const approved = timestamp(approvedAt);
  if (approvedAt !== undefined) {
    if (!(approved <= observed)) throw new TimingError('Invalid approval time');
    timing.approvedAt = iso(approved);
  }
  if (prerequisites !== undefined) {
    if (!Array.isArray(prerequisites) || !prerequisites.length) throw new TimingError('Expected necessary prerequisites');
    const seen = new Set();
    let latest = -Infinity;
    let last;
    for (const p of prerequisites) {
      const id = typeof p?.id === 'string' && p.id.trim();
      const time = timestamp(p?.at);
      if (!id || seen.has(id) ||
          !(time <= observed) || time < approved) throw new TimingError('Invalid prerequisite');
      seen.add(id);
      if (time > latest) {
        latest = time;
        last = id;
      }
    }
    timing.readyAt = iso(latest);
    timing.lastPrerequisite = last;
  }
  return timing;
}

export function readyReceipt({ groupId, attempt, assignmentSha256, item }) {
  return { groupId, attempt, assignmentSha256, item: { type: item.type, id: item.id } };
}

export function priorityWindow(limit) {
  const buckets = [[], [], []];
  let size = 0;
  return {
    push(row) {
      const rank = row.pendingOperation ? 0 : row.status === 'interrupted' ? 1 : 2;
      if (size === limit) {
        let last = 2;
        while (last > rank && !buckets[last].length) last--;
        if (last <= rank) return;
        buckets[last].pop();
      } else size++;
      buckets[rank].push(row);
    },
    rows() { return buckets[0].concat(buckets[1], buckets[2]); },
  };
}

export function dispatchOverview(groups, limit, gapLimit) {
  const gaps = gapLimit ? priorityWindow(gapLimit) : undefined;
  const reasons = gapLimit ? Object.create(null) : undefined;
  const ready = limit === undefined ? undefined : [];
  let firstReady, firstGap, running, gapCount = 0, priority = 0;
  for (const row of groups) {
    if (row.status === 'completed') continue;
    if (row.status === 'ready') {
      firstReady ??= row;
      if (ready && ready.length < limit) ready.push(readyReceipt(row));
      continue;
    }
    if (row.status === 'running') { running ??= row; continue; }
    gapCount++;
    const rank = row.pendingOperation ? 3 : row.status === 'interrupted' ? 2 : 1;
    if (gaps) {
      gaps.push(row);
      reasons[row.reason] = (reasons[row.reason] ?? 0) + 1;
    }
    if (rank > priority) {
      firstGap = row;
      priority = rank;
    }
  }
  return { firstReady, firstGap, running, gapCount, ...(ready && { ready }),
    ...(gaps && { gaps: gaps.rows(), reasons }) };
}

// Only summarize missing observations. Absence here never authorizes provisioning.
function resourceNeeds({ report, entries, snapshot, coordination }, { limit = 3, needsLimit = limit, needsOffset = 0, resource, affectedLimit, affectedOffset = 0, owner: assigned, resourceType, access: mode }) {
  const needs = [];
  const seen = new Map();
  if (report.issue || (coordination && !report.coordinationEnabled)) return { needs, needsOmitted: 0 };
  const target = resource?.toLowerCase();
  // Preserve the original focused lookup default. Broad queries opt in separately.
  const perResource = affectedLimit ?? (target ? limit : 0);
  let completed;
  for (const row of report.groups) {
    if (row.status !== 'waiting' || row.reason !== 'resource' || row.claimId) continue;
    const { assignment } = entries.get(row.groupId);
    if (assignment.dependsOn.length) {
      if (!completed) {
        completed = new Set();
        for (const g of report.groups) if (g.status === 'completed') completed.add(g.groupId);
      }
      if (assignment.dependsOn.some(id => !completed.has(id))) continue;
    }
    const observed = snapshot.groups.get(row.groupId).readyResources ?? [];
    // A focused lookup checks just one observation per group.
    const ready = target || !observed.length ? undefined : new Set(observed);
    for (const { id, type, owner, access } of assignment.resources) {
      if ((assigned && assigned !== owner) || (resourceType && type !== resourceType) ||
          (mode && access !== mode) || ready?.has(id)) continue;
      const key = id.toLowerCase();
      if (target && key !== target) continue;
      if (target && observed.includes(id)) break;
      let item = seen.get(key);
      if (item === undefined) {
        item = seen.size >= needsOffset && needs.length < needsLimit ? { id, type, owner, firstGroup: row.groupId, groups: 0 } : null;
        seen.set(key, item);
        if (item) {
          if (perResource) Object.assign(item, { affected: [], affectedOmitted: 0 });
          needs.push(item);
        }
      }
      if (!item) continue;
      item.groups++;
      if (perResource && item.groups > affectedOffset) {
        if (item.affected.length < perResource) item.affected.push({ groupId: row.groupId, attempt: row.attempt, access });
        else item.affectedOmitted++;
      }
      if (target) break;
    }
  }
  return { needs, needsOmitted: Math.max(0, seen.size - needsOffset - needs.length) };
}

export function summarize(context, recovery, options) {
  const { role, group, brief, limit, needs } = options;
  const { report, entries } = context;
  const { runId, approvedPlanSha256, issue, counts, groups } = report;
  const header = { runId, approvedPlanSha256, issue, role };
  const compact = ({ groupId, attempt, status, reason, owner, receiptIssue }) =>
    ({ groupId, attempt, status, reason, owner, ...(receiptIssue && { receiptIssue }) });
  if (role === 'coordinator' && group === undefined) {
    const { firstReady, firstGap, gapCount, ready, gaps, reasons } =
      dispatchOverview(groups, brief ? limit : undefined, brief ? options.gapLimit : undefined);
    const result = { ...header, counts, firstReady: firstReady?.groupId ?? null };
    if (brief) {
      const gap = row => ({ ...compact(row), action: recovery(row, report.coordinationEnabled).action });
      const projected = gaps?.map(gap);
      return { ...result, gapCount,
        ...(gaps && { gaps: projected, gapsOmitted: gapCount - gaps.length, reasons }),
        ...(needs && resourceNeeds(context, options)),
        ...(ready && { ready, omitted: (counts.ready ?? 0) - ready.length,
          coordinationEnabled: report.coordinationEnabled === true }),
        firstGap: projected?.[0] ?? (firstGap ? gap(firstGap) : null) };
    }
    return { ...result,
      gaps: groups.filter(g => !['completed', 'ready', 'running'].includes(g.status)).map(compact) };
  }
  const row = groups.find(g => g.groupId === group);
  if (role !== 'worker' || !row) throw Error('Expected coordinator without --group or worker with one known --group');
  const a = entries.get(group)?.assignment;
  return { ...header, ...compact(row), action: recovery(row, report.coordinationEnabled).action,
    assignmentSha256: row.assignmentSha256, item: row.item,
    items: issue || brief ? undefined : [...(a?.scenarios ?? []), ...(a?.engineeringChecks ?? [])].map(item => item.id),
    resources: brief || issue ? undefined : a?.resources.map(({ id, access }) => ({ id, access })) };
}

function measure({ groupId, attempt, scenarioId, approvedAt, readyAt, lastPrerequisite, firstAt, phase, startedAt }, clock) {
  const operation = timestamp(firstAt);
  const ready = timestamp(readyAt);
  const approved = timestamp(approvedAt);
  const start = timestamp(startedAt);
  clock.operation = operation;
  clock.start = start;
  clock.ready = ready;
  clock.approved = approved;
  const malformed = (approvedAt !== undefined && !Number.isFinite(approved)) ||
    (startedAt !== undefined && !Number.isFinite(start)) ||
    (readyAt !== undefined && !Number.isFinite(ready));
  const invalid = malformed || operation < approved || operation < ready || ready < approved ||
    operation < start || start < approved || start < ready;
  const badOperation = firstAt !== undefined && !Number.isFinite(operation);
  firstAt = !invalid && Number.isFinite(operation) ? iso(operation) : undefined;
  readyAt = Number.isFinite(ready) ? iso(ready) : undefined;
  approvedAt = Number.isFinite(approved) ? iso(approved) : undefined;
  const waitMs = firstAt && Number.isFinite(ready) ? operation - ready : null;
  const state = waitMs !== null ? 'measured' : !invalid && !badOperation && !firstAt && ['claim', 'start'].includes(phase) ? 'pending' : 'unmeasured';
  return { groupId, attempt, scenarioId, approvedAt, readyAt, lastPrerequisite, firstAt, waitMs, state };
}

// Keep only the slowest N attempts. For ties the later attempt is evicted first.
function slowest(limit) {
  const heap = [];
  let index = 0;
  const less = (a, b) => a.waitMs < b.waitMs || (a.waitMs === b.waitMs && a.index > b.index);
  return {
    add({ groupId, attempt, waitMs, scenarioId }) {
      if (heap.length === limit && waitMs <= heap[0].waitMs) return;
      const row = { groupId, attempt, scenarioId, waitMs, index: index++ };
      if (heap.length < limit) {
        let i = heap.length;
        while (i > 0) {
          const parent = Math.floor((i - 1) / 2);
          if (!less(row, heap[parent])) break;
          heap[i] = heap[parent];
          i = parent;
        }
        heap[i] = row;
        return;
      }
      let i = 0;
      while (2 * i + 1 < limit) {
        let child = 2 * i + 1;
        if (child + 1 < limit && less(heap[child + 1], heap[child])) child++;
        if (!less(heap[child], row)) break;
        heap[i] = heap[child];
        i = child;
      }
      heap[i] = row;
    },
    rows() {
      return heap.sort((a, b) => b.waitMs - a.waitMs || a.index - b.index)
        .map(({ index, ...row }) => row);
    },
  };
}

export function timings({ report, registry, entries, root, snapshot }, brief = false, groupId, stats = false, includePhases = false, slowLimit) {
  const slow = slowLimit ? slowest(slowLimit) : undefined;
  const waits = stats ? [] : undefined;
  const phases = includePhases ? { preparation: [], dispatch: [], execution: [] } : undefined;
  const { runId, approvedPlanSha256, groups, issue } = report;
  const attempts = brief ? undefined : [];
  const byGroup = new Map();
  for (const c of registry?.claims.values() ?? []) {
    if ((groupId !== undefined && c.groupId !== groupId) || c.root !== root || c.runId !== runId || c.planHash !== approvedPlanSha256) continue;
    const list = byGroup.get(c.groupId);
    if (list) list.push(c);
    else byGroup.set(c.groupId, [c]);
  }
  const clock = {};
  let firstTime = Infinity, approvalTime = NaN;
  let first = null, longest = null, measured = 0, missing = 0, pending = 0, earliestUnknown = Infinity;
  const reviewed = timestamp(snapshot.approvedAt);
  let approvedAt = reviewed <= snapshot.observed ? iso(reviewed) : null;
  let conflict = false;
  function add(record, claim) {
    const t = measure(record, clock);
    // A later start cannot outrank an earlier observed operation.
    if (!t.firstAt && (claim?.phase === 'start' || t.state === 'unmeasured')) {
      const neverStarted = ['interrupt', 'release'].includes(claim?.phase) && claim.startedAt === undefined;
      if (!neverStarted) {
        const start = clock.start;
        earliestUnknown = Math.min(earliestUnknown, Number.isFinite(start) ? start : -Infinity);
      }
    }
    attempts?.push(t);
    if (t.approvedAt && !conflict) {
      approvedAt ??= t.approvedAt;
      if (approvedAt !== t.approvedAt) {
        conflict = true;
        approvedAt = null;
      }
    }
    if (t.firstAt && clock.operation < firstTime) {
      firstTime = clock.operation;
      approvalTime = clock.approved;
      first = t;
    }
    if (t.state === 'measured') {
      measured++;
      slow?.add(t);
      waits?.push(t.waitMs);
      if (phases) {
        const { ready, approved, start, operation } = clock;
        if (t.approvedAt) phases.preparation.push(ready - approved);
        if (claim?.startedAt) {
          phases.dispatch.push(start - ready);
          phases.execution.push(operation - start);
        }
      }
      if (!longest || t.waitMs > longest.waitMs) longest = t;
    } else if (t.state === 'pending') pending++;
    else missing++;
  }
  for (const row of groups) {
    if (groupId !== undefined && row.groupId !== groupId) continue;
    const a = entries.get(row.groupId)?.assignment;
    if (a && !a.scenarios.length) continue;
    let current = false;
    const history = byGroup.get(row.groupId);
    if (history) for (const c of history) {
      if (row.attempt == null || c.attempt > row.attempt) continue;
      if (c.attempt === row.attempt) {
        if (c.assignmentHash !== row.assignmentSha256) continue;
        current = true;
      }
      add(c, c);
    }
    if (!current) {
      add({ groupId: row.groupId, attempt: row.attempt, scenarioId: a?.scenarios[0]?.id,
        phase: registry && ['ready', 'waiting'].includes(row.status) ? 'claim' : undefined });
    }
  }
  const unknownFirst = first ? earliestUnknown <= firstTime : earliestUnknown < Infinity;
  const firstGap = issue ? 'review-required' : conflict ? 'approval-conflict'
    : !measured && !missing && !pending ? 'engineering-only'
    : unknownFirst ? 'operation-missing' : !first ? 'not-started'
    : !approvedAt || !first.approvedAt ? 'approval-missing' : undefined;
  const firstMs = firstGap ? null : firstTime - approvalTime;
  return { runId, approvedPlanSha256, ...(groupId !== undefined && { groupId }), issue, approvedAt, firstMs, ...(firstGap && { firstGap }), first, longest,
    measured, missing, pending, ...(slow && { slow: slow.rows(), slowOmitted: Math.max(0, measured - slowLimit) }),
    ...(waits && { waitStats: waitStats(waits) }), ...(phases && {
      phaseStats: Object.fromEntries(Object.entries(phases).map(([name, samples]) =>
        [name, { count: samples.length, stats: waitStats(samples) }])) }), ...(attempts && { attempts }) };
}

// Nearest-rank percentiles always refer to an observed attempt.
function waitStats(waits) {
  if (!waits.length) return null;
  waits.sort((a, b) => a - b);
  const percentile = p => waits[Math.ceil(waits.length * p / 100) - 1];
  let sum = 0, zeroWait = 0;
  for (const ms of waits) {
    sum += ms;
    if (ms === 0) zeroWait++;
  }
  return {
    minMs: waits[0], p50Ms: percentile(50), p90Ms: percentile(90), p95Ms: percentile(95),
    maxMs: waits.at(-1), meanMs: Math.round(sum / waits.length), zeroWait,
  };
}

export function reportLine({ runId, issue, approvedAt, firstMs, firstGap, first, longest, measured, missing, pending }) {
  const safe = s => String(s ?? '未提供').replaceAll('&', '&amp;').replace(/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069|<>]/g, ' ').replace(/[/_*#[\]~`\\]/g, '\\$&');
  const prefix = '- 準備耗時（' + safe(runId) + '）';
  if (issue) return prefix + '未量測，需重審 ' + safe(issue);
  if (!measured && !missing && !pending) return prefix + '不適用（純工程）';
  const label = t => safe(t.groupId) + '/attempt-' + safe(t.attempt) + '/' + safe(t.scenarioId);
  const seconds = ms => (ms / 1000).toFixed(3) + ' 秒';
  const reason = { 'approval-conflict': '核准時刻不一致', 'operation-missing': '缺操作時刻',
    'approval-missing': '缺核准時刻' }[firstGap];
  const duration = firstMs !== null ? seconds(firstMs) : reason ? '未量測（' + reason + '）'
    : pending && !first && !missing ? '待定' : '未量測';
  const wait = longest ? label(longest) + ' ' + safe(longest.lastPrerequisite) + ' ' +
    longest.readyAt + ' → ' + longest.firstAt + ' ' + seconds(longest.waitMs) : '未量測';
  return prefix + '核准 ' + (approvedAt ?? '未量測') + ' → 首案 ' +
    (first ? label(first) + ' ' + first.firstAt : '尚無紀錄') + '，' + duration +
    '。最長已量測等待 ' + wait + '。按嘗試次數統計，已量測 ' + measured + '，未量測 ' + missing + '，待定 ' + pending + '。';
}
