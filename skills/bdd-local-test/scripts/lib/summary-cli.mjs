import { requireUniqueReceiptOptions } from './receipt-options.mjs';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
export const statusFields = { passed: 'passed', failed: 'failed', blocked: 'blocked', 'not-run': 'notRun' };
export const counts = () => ({ passed: 0, failed: 0, blocked: 0, 'not-run': 0 });

function resultSource(group, source) {
  group.result = source.result;
  if (source.resultSha256) {
    group.resultSha256 = source.resultSha256;
    group.roundIndex = source.roundIndex;
    group.attempt = source.attempt;
  }
}

export function briefSummary(summary, dir, allNonPassing, { offset = 0, limit: size = 3, status: filter, selected, matches, sources } = {}) {
  const { runId, eligibleForReview, counts, issues } = summary;
  const brief = {
    runId, eligibleForReview, counts, issueCount: issues.length, firstIssue: issues[0], summaryPath: path.join(dir, 'summary.json'),
  };
  const total = matches ?? (filter ? counts[filter] : counts.failed + counts.blocked + counts['not-run']);
  if (filter) brief.status = filter;
  if (issues.length || !total) return brief;

  if (offset >= total) throw new Error('Offset outside non-passing results');
  const limit = allNonPassing ? total : Math.min(total - offset, size);
  if (offset) brief.offset = offset;
  const groups = new Map();
  brief.nonPassing = [];
  if (total > limit + offset) brief.omitted = total - limit - offset;
  let skip = selected ? 0 : offset;
  let shown = 0;
  for (const rows of selected ? [selected] : [summary.scenarios, summary.engineeringChecks ?? []]) {
    for (const row of rows) {
      if (row.status === 'passed' || (filter && row.status !== filter)) continue;
      if (skip) { skip--; continue; }
      const { groupId, kind, feature, path: sourcePath, id, status } = row;
      let group = groups.get(groupId);
      if (!group) {
        group = { groupId, result: undefined, items: [] };
        groups.set(groupId, group);
        brief.nonPassing.push(group);
      }
      const item = feature ? { kind, feature, id, status } : { kind: 'engineering', path: sourcePath, id, status };
      if (row.diagnostic) {
        const { resultPointer, evidenceCount, rootCauseStatus } = row.diagnostic;
        item.diagnostic = { resultPointer, evidenceCount, rootCauseStatus };
      }
      group.items.push(item);
      if (++shown === limit) break;
    }
    if (shown === limit) break;
  }
  if (sources) {
    for (const [id, group] of groups) {
      const source = sources.get(id);
      const file = source?.result;
      if (typeof file !== 'string' || !file.trim()) throw new Error('Missing result path for ' + id);
      resultSource(group, source);
    }
    return brief;
  }
  // Resolve paths only for displayed groups, stopping once every one has a result.
  for (const source of summary.groups) {
    const id = source.groupId;
    const group = groups.get(id);
    if (!group) continue;
    resultSource(group, source);
    groups.delete(id);
    if (!groups.size) break;
  }
  if (groups.size) throw new Error('Missing summary group for non-passing result: ' + groups.keys().next().value);
  return brief;
}

function pageNumber(values, name, minimum) {
  if (!values) return;
  const n = Number(values[0]);
  if (values.length !== 1 || !Number.isSafeInteger(n) || n < minimum || String(n) !== values[0]) {
    throw new Error('Invalid --' + name);
  }
  return n;
}

export function summaryCommand(args, publish) {
  try {
    const { values, tokens } = parseArgs({ args, tokens: true, options: {
      assignment: { type: 'string', multiple: true, default: [] }, plan: { type: 'string' }, 'output-dir': { type: 'string' },
      'read-summary': { type: 'string', multiple: true }, sha256: { type: 'string', multiple: true },
      'group-counts': { type: 'boolean' }, group: { type: 'string', multiple: true }, status: { type: 'string', multiple: true }, offset: { type: 'string', multiple: true },
      limit: { type: 'string', multiple: true }, brief: { type: 'boolean' }, 'all-non-passing': { type: 'boolean' },
    } });
    requireUniqueReceiptOptions(tokens, ["plan","output-dir"]);
    const limit = pageNumber(values.limit, 'limit', 1);
    if (limit && values['all-non-passing']) throw new Error('--limit conflicts with --all-non-passing');
    if (values['read-summary'] || values.sha256 || values.offset || values.status || values.group || values['group-counts']) {
      const byGroup = values['group-counts'];
      if (byGroup && (values.status || values.offset || values.limit)) throw new Error('--group-counts cannot page or filter by status');
      const requested = new Set(values.group);
      if (values.group?.some(id => !id.trim())) throw new Error('Invalid --group');
      const status = values.status?.[0];
      if (values.status && (values.status.length !== 1 || !['failed','blocked','not-run'].includes(status))) {
        throw new Error('--status requires failed, blocked or not-run');
      }
      const offset = pageNumber(values.offset, 'offset', 0);
      const files = values['read-summary'];
      if (files?.length !== 1 || !files[0].trim() || values.sha256?.length !== 1 ||
          !/^[a-f0-9]{64}$/i.test(values.sha256[0]) || values.assignment.length ||
          values.plan !== undefined || values['output-dir'] !== undefined || values['all-non-passing']) {
        throw new Error('Use --read-summary with --sha256 and optional --offset or --limit only');
      }
      const file = path.resolve(files[0]);
      const bytes = fs.readFileSync(file);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      if (sha256 !== values.sha256[0].toLowerCase()) throw new Error('Summary SHA-256 mismatch');
      const data = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes));
      if (!Array.isArray(data?.issues) || !Array.isArray(data.groups) || !Array.isArray(data.scenarios) ||
          typeof data.eligibleForReview !== 'boolean' || typeof data.runId !== 'string' ||
          !Object.keys(statusFields).every(k => Number.isSafeInteger(data.counts?.[k]) && data.counts[k] >= 0)) {
        throw new Error('Invalid summary');
      }
      if (data.contractVersion !== 1 || (data.engineeringChecks !== undefined && !Array.isArray(data.engineeringChecks)) ||
          data.issues.some(issue => typeof issue !== 'string')) throw new Error('Invalid summary version or rows');
      const totals = byGroup && new Map();
      if ((byGroup || requested.size) && data.issues.length) throw new Error('Resolve adoption issues before filtering by group');
      const sources = new Map();
      if (!data.issues.length) {
        const missing = new Set(requested);
        for (const group of data.groups) {
          const id = group?.groupId;
          if (typeof id !== 'string' || !id.trim()) throw new Error('Invalid summary group');
          if (sources.has(id)) throw new Error('Duplicate summary group');
          sources.set(id, group);
          missing.delete(id);
          if (byGroup && (!requested.size || requested.has(id))) {
            totals.set(id, counts());
          }
        }
        if (missing.size) throw new Error('Unknown summary group: ' + missing.values().next().value);
      }
      let matches = 0;
      const actual = counts();
      const selected = [];
      let skip = offset ?? 0;
      const capacity = data.issues.length ? 0 : (limit ?? 3);
      for (const rows of [data.scenarios, data.engineeringChecks ?? []]) {
        for (const row of rows) {
          if (typeof row?.status !== 'string' || !Object.hasOwn(actual, row.status)) throw new Error('Invalid summary status');
          if (!data.issues.length && !sources.has(row.groupId)) throw new Error('Unknown result group');
          actual[row.status]++;
          if (byGroup) {
            if (requested.size && !requested.has(row.groupId)) continue;
            const group = totals.get(row.groupId);
            group[row.status]++;
            continue;
          }
          if (row.status === 'passed' || (status && row.status !== status) ||
              (requested.size && !requested.has(row.groupId))) continue;
          matches++;
          if (selected.length === capacity) continue;
          if (skip) skip--;
          else selected.push(row);
        }
      }
      const total = data.scenarios.length + (data.engineeringChecks?.length ?? 0);
      if (!isDeepStrictEqual(data.counts, actual) ||
          data.eligibleForReview !== (total > 0 && !data.issues.length && actual.passed === total)) {
        throw new Error('Inconsistent summary counts or eligibility');
      }
      if (status && data.issues.length) throw new Error('Resolve adoption issues before filtering by status');
      if (byGroup) {
        const groupCounts = Array.from(totals, ([groupId, counts]) => ({ groupId, counts }));
        console.log(JSON.stringify({ runId: data.runId, eligibleForReview: data.eligibleForReview,
          counts: actual, groupCounts, summaryPath: file, sha256 }));
        return 0;
      }
      const start = offset ?? 0;
      if (start && start >= (data.issues.length || matches)) throw new Error('Offset outside summary');
      const page = briefSummary(data, path.dirname(file), false, { offset, limit, status, selected, matches, sources });
      if (requested.size) Object.assign(page, { groupIds: [...requested], matchedCount: matches });
      if (data.issues.length) {
        delete page.firstIssue;
        page.issues = data.issues.slice(start, start + (limit ?? 3));
        page.offset = start;
        page.omitted = data.issues.length - start - page.issues.length;
      }
      console.log(JSON.stringify({ ...page, summaryPath: file, sha256 }));
      return data.issues.length ? 1 : 0;
    }
    if (publish) return publish(values, limit);
    return import('./parallel-summary.mjs').then(module => module.publishSummary(values, limit))
      .catch(err => { console.error(err.message); return 2; });
  } catch (err) {
    console.error(err.message);
    return 2;
  }
}
