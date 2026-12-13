import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const valid = value => typeof value === 'string' && value.length && value.trim() === value && !/[\x00-\x1f]/.test(value);
const decisions = new Map([['keep', 1], ['remove', 2], ['asked', 4]]);
const origins = new Set(['created', 'existing', 'borrowed', 'unknown']);
const states = new Set(['ready', 'in-use', 'removed', 'rolled-back', 'unknown']);

export function summarizeFixtures(reports, brief = false, expectedRun, explain = false, conflictsOnly = false) {
  const conflicts = conflictsOnly ? [] : null;
  const entries = [];
  const targets = new Map();
  let scope;
  let runId = expectedRun, source = 0;
  for (const report of reports) {
    source++;
    if (!valid(report?.runId) || !Array.isArray(report.items)) throw new Error('Invalid fixture report #' + source);
    runId ??= report.runId;
    if (runId !== report.runId) throw new Error('Mixed fixture runs at report #' + source);
    for (let index = 0; index < report.items.length; index++) {
      const row = report.items[index];
      const { target, tenant, type, id, origin, state, owner, proof, decision } = row ?? {};
      if (!valid(id) || !origins.has(origin) || !states.has(state)) {
        throw new Error('Invalid fixture item at index ' + index + ' in report #' + source);
      }
      if (decision !== undefined && !decisions.has(decision)) throw new Error('Invalid decision at index ' + index + ' in report #' + source);
      if (!scope || scope.target !== target || scope.tenant !== tenant || scope.type !== type) {
        let tenants = targets.get(target);
        let types = tenants?.get(tenant);
        scope = types?.get(type);
        if (!scope) {
          if (!valid(target) || !valid(tenant) || !valid(type)) throw new Error('Invalid fixture item at index ' + index + ' in report #' + source);
          if (!tenants) targets.set(target, tenants = new Map());
          if (!types) tenants.set(tenant, types = new Map());
          scope = { target, tenant, type, items: new Map(), group: null };
          types.set(type, scope);
        }
      }
      let entry = scope.items.get(id);
      if (entry?.excluded && !explain) continue;
      const flag = decision === undefined ? 0 : decisions.get(decision);
      const eligible = origin === 'created' && state === 'ready' && valid(owner) && valid(proof);
      if (conflictsOnly) {
        const at = { report: source, index };
        const previous = entry?.origin;
        if (previous) {
          if (eligible && previous.created && !previous.evidenceConflict &&
              (previous.created.owner !== owner || previous.created.proof !== proof)) previous.evidenceConflict = at;
          if (flag && previous.decision && previous.decision.flag !== flag && !previous.decisionConflict) previous.decisionConflict = at;
        }
        const origin = previous ?? {};
        if (eligible) origin.created ??= { at, owner, proof };
        if (flag) origin.decision ??= { at, flag };
        if (!entry) scope.items.set(id, { origin });
        continue;
      }
      if (entry) {
        if (!eligible || entry.owner !== owner || entry.proof !== proof) entry.excluded = true;
        entry.handled |= flag;
      } else {
        entry = { scope, id, owner, proof, excluded: !eligible, handled: flag };
        scope.items.set(id, entry);
        entries.push(entry);
      }
      if (explain && entry.excluded) {
        // Prefer an explicit veto over a mismatch in proof, independent of group order.
        const reason = origin !== 'created' ? 5 : state === 'in-use' ? 4 :
          state === 'removed' || state === 'rolled-back' ? 3 : !eligible ? 2 : 1;
        entry.reason = Math.max(entry.reason ?? 0, reason);
      }
    }
  }
  if (!source) throw new Error('No fixture reports');
  if (conflictsOnly) {
    for (const tenants of targets.values()) for (const types of tenants.values()) for (const scope of types.values()) {
      for (const { origin } of scope.items.values()) {
        if (origin.evidenceConflict) conflicts.push({ kind: 'evidence', first: origin.created.at, other: origin.evidenceConflict });
        if (origin.decisionConflict) conflicts.push({ kind: 'decision', first: origin.decision.at, other: origin.decisionConflict });
      }
    }
    return { runId, conflicts };
  }
  const pending = brief ? null : [];
  const groups = brief ? [] : null;
  const reasons = ['unused', 'conflict', 'unverified', 'gone', 'inUse', 'notCreated'];
  const breakdown = explain ? { excluded: {}, handled: {} } : null;
  let excluded = 0, handled = 0;
  for (const item of entries) {
    if (item.excluded || item.handled) {
      if (item.excluded) excluded++;
      else handled++;
      if (breakdown) {
        const bucket = item.excluded ? breakdown.excluded : breakdown.handled;
        const key = item.excluded ? reasons[item.reason] :
          item.handled === 1 ? 'keep' : item.handled === 2 ? 'remove' : item.handled === 4 ? 'asked' : 'conflict';
        bucket[key] = (bucket[key] ?? 0) + 1;
      }
      continue;
    }
    const { scope, id, owner, proof } = item;
    const { target, tenant, type } = scope;
    if (!brief) pending.push({ target, tenant, type, id, owner, proof });
    else if (scope.group) scope.group.count++;
    else {
      scope.group = { target, tenant, type, count: 1 };
      groups.push(scope.group);
    }
  }
  const count = entries.length - excluded - handled;
  const common = { runId, total: entries.length, excluded, handled, needsQuestion: count > 0 };
  if (breakdown) common.breakdown = breakdown;
  return brief ? { ...common, pendingCount: count, groups } : { ...common, pending };
}

const decoder = new TextDecoder('utf-8', { fatal: true });

function* readReports(files) {
  for (const [index, file] of files.entries()) {
    let report;
    try { report = JSON.parse(decoder.decode(fs.readFileSync(file))); }
    catch { throw new Error('Cannot read fixture report #' + (index + 1) + ' as UTF-8 JSON'); }
    yield report;
  }
}

export function fixtureSummary(args) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: {
      'conflicts-only': { type: 'boolean' }, explain: { type: 'boolean' }, brief: { type: 'boolean' }, file: { type: 'string', multiple: true },
      'run-id': { type: 'string', multiple: true },
    } }));
  } catch { throw new Error('Invalid fixture-summary arguments'); }
  const conflictsOnly = values['conflicts-only'];
  if (conflictsOnly && (values.brief || values.explain)) throw new Error('--conflicts-only is a separate diagnostic view');
  const expected = values['run-id'];
  if (expected && (expected.length !== 1 || !valid(expected[0]))) throw new Error('Expected a single --run-id');
  if (!values.file?.length) throw new Error('Specify --file for each fixture report');
  const files = new Set();
  for (const input of values.file) {
    if (!input.trim() || input.includes('\0')) throw new Error('Invalid fixture filename');
    files.add(path.resolve(input));
  }
  console.log(JSON.stringify(summarizeFixtures(readReports([...files]), values.brief, expected?.[0], values.explain, conflictsOnly)));
  return 0;
}
