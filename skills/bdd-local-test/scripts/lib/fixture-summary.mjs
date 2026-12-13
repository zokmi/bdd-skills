import fs from 'node:fs';
import { parseArgs } from 'node:util';

const valid = value => typeof value === 'string' && value.length && value.trim() === value && !/[\x00-\x1f]/.test(value);
const fields = ['target', 'tenant', 'type', 'id'];
const origins = new Set(['created', 'existing', 'borrowed', 'unknown']);
const states = new Set(['ready', 'in-use', 'removed', 'rolled-back', 'unknown']);

export function summarizeFixtures(reports) {
  const entries = new Map();
  const decided = new Set();
  let runId;
  for (const report of reports) {
    if (!valid(report?.runId) || !Array.isArray(report.items)) throw new Error('Invalid fixture report');
    runId ??= report.runId;
    if (runId !== report.runId) throw new Error('Mixed fixture runs');
    for (const [index, row] of report.items.entries()) {
      if (!fields.every(key => valid(row?.[key])) || !origins.has(row.origin) || !states.has(row.state)) {
        throw new Error('Invalid fixture item at index ' + index);
      }
      const key = JSON.stringify(fields.map(field => row[field]));
      if (row.decision !== undefined) {
        if (!['keep', 'remove', 'asked'].includes(row.decision)) throw new Error('Invalid decision at index ' + index);
        decided.add(key);
      }
      const { target, tenant, type, id, owner, proof } = row;
      const eligible = row.origin === 'created' && row.state === 'ready' && valid(owner) && valid(proof);
      // A contradictory observation in any group vetoes the item, in either order.
      if (entries.has(key)) {
        const previous = entries.get(key);
        if (!eligible || previous?.owner !== owner || previous?.proof !== proof) entries.set(key, null);
      } else entries.set(key, eligible ? { target, tenant, type, id, owner, proof } : null);
    }
  }
  const pending = [];
  let excluded = 0, handled = 0;
  for (const [key, item] of entries) {
    if (!item) excluded++;
    else if (decided.has(key)) handled++;
    else pending.push(item);
  }
  return { runId, total: entries.size, excluded, handled, needsQuestion: pending.length > 0, pending };
}

function readReport(file) {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file))); }
  catch { throw new Error('Cannot read fixture report as UTF-8 JSON'); }
}

export function fixtureSummary(args) {
  const { values } = parseArgs({ args, options: { file: { type: 'string', multiple: true } } });
  if (!values.file?.length) throw new Error('Specify --file for each fixture report');
  console.log(JSON.stringify(summarizeFixtures(values.file.map(readReport))));
  return 0;
}
