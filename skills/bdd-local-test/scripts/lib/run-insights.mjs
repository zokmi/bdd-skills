export function timestamp(value) {
  if (typeof value !== 'string' ||
      !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return NaN;
  const date = value.slice(0, 10);
  const midnight = Date.parse(date);
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== date) return NaN;
  return Date.parse(value);
}

const iso = ms => new Date(ms).toISOString();

// Freeze the actual prerequisites for this attempt before observations rotate.
export function claimTiming(snapshot, assignment) {
  if (!assignment.scenarios.length) return {};
  const scenarioId = assignment.scenarios[0].id;
  const { approvedAt, observed, groups } = snapshot;
  const { prerequisites } = groups.get(assignment.groupId);
  const timing = { scenarioId };
  if (approvedAt !== undefined) {
    if (!(timestamp(approvedAt) <= observed)) throw Error('Invalid approval time');
    timing.approvedAt = iso(timestamp(approvedAt));
  }
  if (prerequisites !== undefined) {
    if (!Array.isArray(prerequisites) || !prerequisites.length) throw Error('Expected necessary prerequisites');
    const seen = new Set();
    for (const p of prerequisites) {
      const time = timestamp(p?.at);
      if (typeof p?.id !== 'string' || !p.id.trim() || seen.has(p.id) ||
          !(time <= observed) || (approvedAt && time < timestamp(approvedAt))) throw Error('Invalid prerequisite');
      seen.add(p.id);
      if (!timing.readyAt || time > timestamp(timing.readyAt)) {
        timing.readyAt = iso(time);
        timing.lastPrerequisite = p.id;
      }
    }
  }
  return timing;
}

export function summarize({ report, entries }, role, group, recovery) {
  const { runId, approvedPlanSha256, issue, counts, groups } = report;
  const header = { runId, approvedPlanSha256, issue, role };
  const compact = ({ groupId, attempt, status, reason, owner }) => ({ groupId, attempt, status, reason, owner });
  if (role === 'coordinator' && group === undefined) {
    return { ...header, counts, firstReady: groups.find(g => g.status === 'ready')?.groupId ?? null,
      gaps: groups.filter(g => !['completed', 'ready', 'running'].includes(g.status)).map(compact) };
  }
  const row = groups.find(g => g.groupId === group);
  if (role !== 'worker' || !row) throw Error('Expected coordinator without --group or worker with one known --group');
  const a = entries.get(group)?.assignment;
  return { ...header, ...compact(row), action: recovery(row, report.coordinationEnabled).action,
    assignmentSha256: row.assignmentSha256, item: row.item,
    items: issue ? undefined : [...(a?.scenarios ?? []), ...(a?.engineeringChecks ?? [])].map(item => item.id),
    resources: a?.resources.map(({ id, access }) => ({ id, access })) };
}

function measure({ groupId, attempt, scenarioId, approvedAt, readyAt, lastPrerequisite, firstAt, phase }) {
  const waitMs = firstAt && readyAt ? timestamp(firstAt) - timestamp(readyAt) : null;
  const state = waitMs !== null ? 'measured' : !firstAt && ['claim', 'start'].includes(phase) ? 'pending' : 'unmeasured';
  return { groupId, attempt, scenarioId, approvedAt, readyAt, lastPrerequisite, firstAt, waitMs, state };
}

export function timings({ report, registry, entries, root, snapshot }, brief = false) {
  const { runId, approvedPlanSha256, groups, issue } = report;
  const attempts = brief ? undefined : [];
  const byGroup = new Map();
  for (const c of registry?.claims.values() ?? []) {
    if (c.root !== root || c.runId !== runId || c.planHash !== approvedPlanSha256) continue;
    if (!byGroup.has(c.groupId)) byGroup.set(c.groupId, []);
    byGroup.get(c.groupId).push(c);
  }
  let first = null, longest = null, measured = 0, missing = 0, pending = 0, unknownFirst = false;
  const approvals = new Set();
  function add(t) {
    attempts?.push(t);
    if (t.approvedAt) approvals.add(t.approvedAt);
    if (t.firstAt && (!first || t.firstAt < first.firstAt)) first = t;
    if (t.state === 'measured') {
      measured++;
      if (!longest || t.waitMs > longest.waitMs) longest = t;
    } else if (t.state === 'pending') pending++;
    else {
      missing++;
      if (!t.firstAt) unknownFirst = true;
    }
  }
  for (const row of groups) {
    const a = entries.get(row.groupId)?.assignment;
    if (a && !a.scenarios.length) continue;
    let current = false;
    for (const c of byGroup.get(row.groupId) ?? []) {
      if (c.attempt > row.attempt) continue;
      if (c.attempt === row.attempt) {
        if (c.assignmentHash !== row.assignmentSha256) continue;
        current = true;
      }
      add(measure(c));
    }
    if (!current) {
      add(measure({ ...row, scenarioId: a?.scenarios[0]?.id,
        phase: registry && ['ready', 'waiting'].includes(row.status) ? 'claim' : undefined }));
    }
  }
  const reviewed = timestamp(snapshot.approvedAt);
  if (reviewed <= snapshot.observed) approvals.add(iso(reviewed));
  const approvedAt = approvals.size === 1 ? approvals.values().next().value : null;
  const firstMs = !issue && approvedAt && first?.approvedAt === approvedAt && !unknownFirst
    ? timestamp(first.firstAt) - timestamp(approvedAt) : null;
  return { runId, approvedPlanSha256, issue, approvedAt, firstMs, first, longest,
    measured, missing, pending, ...(attempts && { attempts }) };
}

export function reportLine({ runId, issue, approvedAt, firstMs, first, longest, measured, missing, pending }) {
  const safe = s => String(s).replace(/[\r\n\t|<>]/g, ' ').replace(/[/_*#[\]~`\\]/g, '\\$&');
  const label = t => safe(t.groupId) + '/attempt-' + t.attempt + '/' + safe(t.scenarioId);
  const seconds = ms => (ms / 1000).toFixed(3) + ' 秒';
  const duration = firstMs !== null ? seconds(firstMs) : pending && !first && !missing ? '待定' : '未量測';
  const wait = longest ? label(longest) + ' ' + safe(longest.lastPrerequisite) + ' ' +
    longest.readyAt + ' → ' + longest.firstAt + ' ' + seconds(longest.waitMs) : '未量測';
  const prefix = '- 準備耗時（' + safe(runId) + '）';
  if (issue) return prefix + '未量測，需重審 ' + safe(issue);
  if (!measured && !missing && !pending) return prefix + '不適用（純工程）';
  return prefix + '核准 ' + (approvedAt ?? '未量測') + ' → 首案 ' +
    (first ? label(first) + ' ' + first.firstAt : '尚無紀錄') + '，' + duration +
    '。已量測組最長等待 ' + wait + '。已量測 ' + measured + '，未量測 ' + missing + '，待定 ' + pending + '。';
}
