import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const valid = value => typeof value === 'string' && value.length && value.trim() === value && !/[\x00-\x1f]/.test(value);
const decisions = new Set(['keep', 'remove', 'asked']);
const origins = new Set(['created', 'existing', 'borrowed', 'unknown']);
const states = new Set(['ready', 'in-use', 'removed', 'rolled-back', 'unknown']);

export function summarizeFixtures(reports, brief = false) {
  const entries = [];
  const scopes = new Map();
  let scope;
  let runId;
  for (const report of reports) {
    if (!valid(report?.runId) || !Array.isArray(report.items)) throw new Error('Invalid fixture report');
    runId ??= report.runId;
    if (runId !== report.runId) throw new Error('Mixed fixture runs');
    for (const [index, row] of report.items.entries()) {
      const { target, tenant, type, id, origin, state, owner, proof, decision } = row ?? {};
      if (!valid(id) || !origins.has(origin) || !states.has(state)) {
        throw new Error('Invalid fixture item at index ' + index);
      }
      if (decision !== undefined && !decisions.has(decision)) throw new Error('Invalid decision at index ' + index);
      if (!scope || scope.target !== target || scope.tenant !== tenant || scope.type !== type) {
        if (!valid(target) || !valid(tenant) || !valid(type)) throw new Error('Invalid fixture item at index ' + index);
        const key = JSON.stringify([target, tenant, type]);
        scope = scopes.get(key);
        if (!scope) {
          scope = { target, tenant, type, items: new Map(), group: null };
          scopes.set(key, scope);
        }
      }
      let entry = scope.items.get(id);
      if (entry?.excluded) continue;
      const eligible = origin === 'created' && state === 'ready' && valid(owner) && valid(proof);
      if (entry) {
        if (!eligible || entry.owner !== owner || entry.proof !== proof) entry.excluded = true;
        if (decision) entry.handled = true;
      } else {
        entry = { scope, id, owner, proof, excluded: !eligible, handled: !!decision };
        scope.items.set(id, entry);
        entries.push(entry);
      }
    }
  }
  const pending = [];
  const groups = [];
  let excluded = 0, handled = 0;
  for (const item of entries) {
    if (item.excluded) { excluded++; continue; }
    if (item.handled) { handled++; continue; }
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
  return brief ? { ...common, pendingCount: count, groups } : { ...common, pending };
}

const decoder = new TextDecoder('utf-8', { fatal: true });

function* readReports(files) {
  const seen = new Set();
  for (const [index, input] of files.entries()) {
    if (!input.trim()) throw new Error('Empty fixture filename');
    const file = path.resolve(input);
    if (seen.has(file)) continue;
    seen.add(file);
    let report;
    try { report = JSON.parse(decoder.decode(fs.readFileSync(file))); }
    catch { throw new Error('Cannot read fixture report #' + (index + 1) + ' as UTF-8 JSON'); }
    yield report;
  }
}

export function fixtureSummary(args) {
  const { values } = parseArgs({ args, options: { brief: { type: 'boolean' }, file: { type: 'string', multiple: true } } });
  if (!values.file?.length) throw new Error('Specify --file for each fixture report');
  console.log(JSON.stringify(summarizeFixtures(readReports(values.file), values.brief)));
  return 0;
}
