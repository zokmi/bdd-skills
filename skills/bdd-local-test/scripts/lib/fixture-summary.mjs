import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const valid = value => typeof value === 'string' && value.length && value.trim() === value && !/[\x00-\x1f]/.test(value);
const decisions = new Map([['keep', 1], ['remove', 2], ['asked', 4]]);
const origins = new Set(['created', 'existing', 'borrowed', 'unknown']);
const states = new Set(['ready', 'in-use', 'removed', 'rolled-back', 'unknown']);

// An absent key has no source yet. Null retires the key after its first conflict.
function compareSource(conflicts, entry, kind, report, index, value, proof) {
  const first = entry[kind];
  if (first === undefined) {
    entry[kind] = { report, index, value, proof };
  } else if (first && (first.value !== value || first.proof !== proof)) {
    conflicts.push({ kind, first: { report: first.report, index: first.index }, other: { report, index } });
    entry[kind] = null;
  }
}

export function summarizeFixtures(reports, brief = false, expectedRun, explain = false, conflictsOnly = false) {
  return summarize(reports, { brief, expectedRun, explain, conflictsOnly });
}

function summarize(reports, { brief, expectedRun, explain, conflictsOnly, countsOnly }) {
  const conflicts = conflictsOnly ? [] : null;
  const tally = countsOnly && !explain;
  const entries = tally || conflictsOnly ? null : [];
  let counted = 0, decided = 0;
  const veto = { excluded: true };
  let borrowed = 0;
  let skipped = 0;
  const targets = new Map();
  let scope, lastTarget, tenants;
  let runId = expectedRun, source = 0;
  for (const report of reports) {
    source++;
    if (!valid(report?.runId) || !Array.isArray(report.items)) throw new Error('Invalid fixture report #' + source);
    runId ??= report.runId;
    if (runId !== report.runId) throw new Error('Mixed fixture runs at report #' + source);
    for (let index = 0; index < report.items.length; index++) {
      const row = report.items[index];
      const { target, tenant, type, id, origin, state, decision } = row ?? {};
      const createdHere = origin === 'created';
      if ((!createdHere && origin !== 'borrowed' && !origins.has(origin)) || (state !== 'ready' && !states.has(state))) {
        throw new Error('Invalid fixture item at index ' + index + ' in report #' + source);
      }
      const flag = decision === undefined ? 0 : decisions.get(decision);
      if (flag === undefined) throw new Error('Invalid decision at index ' + index + ' in report #' + source);
      if (!scope || scope.target !== target || scope.tenant !== tenant || scope.type !== type) {
        if (lastTarget !== target) {
          tenants = targets.get(target);
          lastTarget = target;
        }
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
      // Every stored key has passed exact string validation. Even vetoed rows
      // still validate their own origin, state and decision above.
      let entry = scope.items.get(id);
      if (!entry && !valid(id)) throw new Error('Invalid fixture item at index ' + index + ' in report #' + source);
      if (entry === veto || (entry?.excluded && !explain)) continue;
      if (!conflictsOnly && !createdHere && (!entry || explain)) {
        // This is the highest-priority veto. No later evidence can change it.
        scope.items.set(id, veto);
        if (!entry) {
          if (explain) borrowed++;
          skipped++;
        } else {
          entry.excluded = true;
          entry.reason = 5;
          entry.owner = entry.proof = undefined;
        }
        continue;
      }
      const created = createdHere && state === 'ready';
      const { owner, proof } = row;
      const sameProof = created && entry && !conflictsOnly && !entry.excluded &&
        entry.owner === owner && entry.proof === proof;
      const eligible = created && (sameProof || (valid(owner) && valid(proof)));
      if (!conflictsOnly && !explain && !eligible && !entry) {
        // An initial veto is final, but later occurrences must still be validated.
        scope.items.set(id, veto);
        skipped++;
        continue;
      }
      if (conflictsOnly) {
        if (!eligible && !flag) continue;
        if (!entry) scope.items.set(id, entry = {});
        if (eligible) compareSource(conflicts, entry, 'evidence', source, index, owner, proof);
        if (flag) compareSource(conflicts, entry, 'decision', source, index, flag);
        continue;
      }
      if (tally) {
        if (!entry) {
          counted++;
          if (flag) decided++;
          scope.items.set(id, { owner, proof, handled: flag });
        } else if (!sameProof) {
          if (entry.handled) decided--;
          counted--;
          skipped++;
          scope.items.set(id, veto);
        } else if (flag && !entry.handled) {
          decided++;
          entry.handled = flag;
        }
        continue;
      }
      if (entry) {
        if (!sameProof) {
          entry.excluded = true;
          entry.owner = entry.proof = undefined;
        }
        entry.handled |= flag;
      } else {
        entry = { scope, id, owner, proof, excluded: !eligible, handled: flag };
        scope.items.set(id, entry);
        entries.push(entry);
      }
      if (explain && entry.excluded) {
        // Prefer an explicit veto over a mismatch in proof, independent of group order.
        const reason = state === 'in-use' ? 4 :
          state === 'removed' || state === 'rolled-back' ? 3 : !eligible ? 2 : 1;
        entry.reason = Math.max(entry.reason ?? 0, reason);
      }
    }
  }
  if (!source) throw new Error('No fixture reports');
  if (conflictsOnly) return { runId, conflicts };
  if (tally) return { runId, total: counted + skipped, excluded: skipped, handled: decided,
    needsQuestion: counted > decided, pendingCount: counted - decided };
  const pending = brief || countsOnly ? null : [];
  const groups = brief ? [] : null;
  const reasons = ['unused', 'conflict', 'unverified', 'gone', 'inUse', 'notCreated'];
  const breakdown = explain ? { excluded: {}, handled: {} } : null;
  if (borrowed) breakdown.excluded.notCreated = borrowed;
  let excluded = skipped, handled = 0;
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
    if (countsOnly) continue;
    const { scope, id, owner, proof } = item;
    const { target, tenant, type } = scope;
    if (!brief) pending.push({ target, tenant, type, id, owner, proof });
    else if (scope.group) scope.group.count++;
    else {
      scope.group = { target, tenant, type, count: 1 };
      groups.push(scope.group);
    }
  }
  const total = entries.length + skipped;
  const count = total - excluded - handled;
  const common = { runId, total, excluded, handled, needsQuestion: count > 0 };
  if (breakdown) common.breakdown = breakdown;
  if (countsOnly) return { ...common, pendingCount: count };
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
      'counts-only': { type: 'boolean' }, 'conflicts-only': { type: 'boolean' }, explain: { type: 'boolean' }, brief: { type: 'boolean' }, file: { type: 'string', multiple: true },
      'run-id': { type: 'string', multiple: true },
    } }));
  } catch { throw new Error('Invalid fixture-summary arguments'); }
  const countsOnly = values['counts-only'];
  const conflictsOnly = values['conflicts-only'];
  if (countsOnly && (values.brief || conflictsOnly)) throw new Error('--counts-only cannot be combined with --brief or --conflicts-only');
  if (conflictsOnly && (values.brief || values.explain)) throw new Error('--conflicts-only is a separate diagnostic view');
  const expected = values['run-id'];
  if (expected && (expected.length !== 1 || !valid(expected[0]))) throw new Error('Expected a single --run-id');
  if (!values.file?.length) throw new Error('Specify --file for each fixture report');
  const files = new Set();
  for (const input of values.file) {
    if (!input.trim() || input.includes('\0')) throw new Error('Invalid fixture filename');
    files.add(path.resolve(input));
  }
  console.log(JSON.stringify(summarize(readReports([...files]), { brief: values.brief, expectedRun: expected?.[0], explain: values.explain, conflictsOnly, countsOnly })));
  return 0;
}
