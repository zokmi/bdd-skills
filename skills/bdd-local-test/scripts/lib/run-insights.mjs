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

export function timings({ report, registry, entries, root, snapshot }) {
  const { runId, approvedPlanSha256, groups, issue } = report;
  const attempts = [];
  const claims = [...(registry?.claims.values() ?? [])].filter(c =>
    c.root === root && c.runId === runId && c.planHash === approvedPlanSha256);
  for (const row of groups) {
    const a = entries.get(row.groupId)?.assignment;
    if (a && !a.scenarios.length) continue;
    const history = claims.filter(c => c.groupId === row.groupId && c.attempt <= row.attempt);
    for (const c of history) {
      if (c.attempt === row.attempt && c.assignmentHash !== row.assignmentSha256) continue;
      attempts.push(measure(c));
    }
    if (!attempts.some(t => t.groupId === row.groupId && t.attempt === row.attempt)) {
      attempts.push(measure({ ...row, scenarioId: a?.scenarios[0]?.id,
        phase: registry && ['ready', 'waiting'].includes(row.status) ? 'claim' : undefined }));
    }
  }
  const measured = attempts.filter(t => t.waitMs !== null);
  const longest = measured.reduce((best, t) => !best || t.waitMs > best.waitMs ? t : best, null);
  const first = attempts.filter(t => t.firstAt).sort((a, b) => a.firstAt.localeCompare(b.firstAt))[0] ?? null;
  const approvals = new Set(attempts.map(t => t.approvedAt).filter(Boolean));
  if (timestamp(snapshot.approvedAt) <= snapshot.observed) approvals.add(iso(timestamp(snapshot.approvedAt)));
  const approvedAt = approvals.size === 1 ? [...approvals][0] : null;
  const missing = attempts.filter(t => t.state === 'unmeasured').length;
  const pending = attempts.length - measured.length - missing;
  const firstMs = !issue && approvedAt && first?.approvedAt === approvedAt &&
    !attempts.some(t => !t.firstAt && t.state === 'unmeasured') ? timestamp(first.firstAt) - timestamp(approvedAt) : null;
  return { runId, approvedPlanSha256, issue, approvedAt, firstMs, first, longest,
    measured: measured.length, missing, pending, attempts };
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
