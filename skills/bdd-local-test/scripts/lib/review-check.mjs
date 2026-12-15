import { createHash } from 'node:crypto';
import { captureApprovedRevision } from './approved-revision.mjs';
import { review } from './receipt-validators.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { text } from 'node:stream/consumers';
import { parseArgs } from 'node:util';
import { requireUniqueReceiptOptions } from './receipt-options.mjs';

const filled = value => typeof value === 'string' && Boolean(value.trim());
const statuses = new Set(['FAIL', 'BLOCKED', 'UNVERIFIED', 'UNAVAILABLE']);

// Resolve only reviewer-provided relative paths within a trusted checkout.
function localFile(root, file) {
  const parts = file.split('/');
  if (parts.some(p => !p || p === '.' || p === '..' || /[\\:\x00-\x1f]/.test(p))) return;
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    if (fs.lstatSync(current).isSymbolicLink()) return;
  }
  const relative = path.relative(root, fs.realpathSync.native(current));
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) ||
      !fs.statSync(current).isFile()) return;
  return current;
}

function sourceLines(root, file) {
  const source = localFile(root, file);
  if (source) return fs.readFileSync(source, 'utf8').split(/\r?\n/);
}

// The reviewer verifies meaning. Bind their checks to the exact outgoing text and files.
function draftItems(subject, bytes) {
  const draft = JSON.parse(bytes.toString('utf8'));
  if (![draft.issue, draft.body, draft.scope].every(filled) ||
      !['stage', 'final', 'correction'].includes(draft.phase) ||
      !Array.isArray(draft.items) || !draft.items.length || !draft.items.every(filled) ||
      new Set(draft.items).size !== draft.items.length || !Array.isArray(draft.attachments)) throw Error();
  const root = fs.realpathSync.native(path.dirname(subject));
  const items = ['claims', 'counts', 'versions', 'coverage', 'layout', ...draft.items.map(id => 'item:' + id)];
  const names = new Set();
  for (const file of draft.attachments) {
    if (!filled(file?.name) || !filled(file.path) || names.has(file.name)) throw Error();
    names.add(file.name);
    const source = localFile(root, file.path);
    if (!source || createHash('sha256').update(fs.readFileSync(source)).digest('hex') !== file.sha256) throw Error();
    items.push('attachment:' + file.name);
  }
  return items;
}

export function checkReviewFailures(receipt, root, version) {
  const rows = receipt?.reviewFailures;
  if (!Array.isArray(rows) || !rows.length) return { valid: false, errors: ['reviewFailures'] };
  const errors = [], files = new Map();
  if (receipt.verdict === 'PASS') errors.push('verdict');
  if (receipt.audit?.verdict === 'FAIL' && !rows.some(r => r?.gate === '文件合規' && r.status === 'FAIL')) errors.push('audit.verdict');
  if (receipt.audit?.verdict === 'PASS' && rows.some(r => r?.gate === '文件合規')) errors.push('audit.verdict');
  if (Array.isArray(receipt.audit?.findings)) {
    for (const [i, finding] of receipt.audit.findings.entries()) {
      const item = typeof finding === 'string' ? finding : finding?.item;
      if (finding?.severity !== '建議' && !rows.some(r => r?.gate === '文件合規' && r.item === item)) errors.push('audit.findings[' + i + ']');
    }
  }
  if (Array.isArray(receipt.issues)) {
    const items = new Map();
    for (const row of rows) if (['情境審核', '實測範圍審核', 'scenario', 'execution-scope'].includes(row?.gate)) items.set(row?.item, (items.get(row?.item) ?? 0) + 1);
    for (const [index, issue] of receipt.issues.entries()) {
      if (!Array.isArray(issue) || issue[0] !== '必修') continue;
      const remaining = items.get(issue[1]);
      if (!remaining) errors.push('issues[' + index + '].item');
      else items.set(issue[1], remaining - 1);
    }
  }
  if (receipt.audit?.version !== undefined && receipt.audit.version !== version) errors.push('audit.version');
  for (const [index, row] of rows.entries()) {
    const reject = field => errors.push('reviewFailures[' + index + '].' + field);
    for (const field of ['gate', 'item', 'basis', 'expected', 'actual', 'reason', 'fix']) {
      if (!filled(row?.[field])) reject(field);
    }
    if (!filled(row?.version) || row.version !== version) reject('version');
    if (!statuses.has(row?.status)) reject('status');
    if (!['code', 'artifact'].includes(row?.kind)) reject('kind');
    const evidence = row?.codeEvidence;
    if (evidence === null) {
      if (!filled(row.evidenceGap)) reject('evidenceGap');
      if (row.status === 'FAIL' && (row.kind !== 'artifact' || !filled(row.artifactEvidence))) reject('codeEvidence');
      continue;
    }
    if (row?.kind === 'artifact') reject('kind');
    if (!filled(evidence?.path) || !Number.isSafeInteger(evidence.line) || evidence.line < 1 ||
        !filled(evidence.snippet) || /[\r\n]/.test(evidence.snippet)) {
      reject('codeEvidence');
      continue;
    }
    const file = evidence.path;
    if (!files.has(file)) {
      try { files.set(file, sourceLines(root, file)); }
      catch { files.set(file, undefined); }
    }
    if (files.get(file)?.[evidence.line - 1]?.trim() !== evidence.snippet.trim()) reject('codeEvidence.snippet');
  }
  return { valid: !errors.length, count: rows.length, errors };
}

// A valid failure report is never a release decision. Expected bindings
// come from the caller or the independently loaded approved plan.
export function scopeItems(group) {
  return [...group.scenarios.map(s => s.feature + '#' + s.id), ...(group.engineeringChecks ?? []).map(c => c.id)];
}

export function checkReviewResult(receipt, root, expected) {
  if (!review(receipt)) return { valid: false, eligibleToProceed: false,
    errors: ['review-result' + review.errors[0].instancePath] };
  const errors = [];
  const { gate, runId, revision, subjectSha256, attempt } = expected;
  for (const [key, value] of Object.entries({ gate, runId, subjectSha256, attempt })) {
    if (receipt[key] !== value) errors.push(key);
  }
  if (receipt.revision.head !== revision.head || receipt.revision.dirtySha256 !== revision.dirtySha256) errors.push('revision');
  const ids = new Map(), items = new Set(), matched = new Set();
  const counts = { passed: 0, failed: 0, blocked: 0 };
  const failures = receipt.reviewFailures;
  for (const [i, row] of failures.entries()) {
    if (ids.has(row.findingId) || row.gate !== gate) errors.push('reviewFailures[' + i + '].identity');
    ids.set(row.findingId, row);
  }
  if (failures.length) {
    const rows = failures.map(row => ({ ...row, version: revision.head }));
    errors.push(...checkReviewFailures({ reviewFailures: rows }, root, revision.head).errors);
  }
  for (const [i, check] of receipt.checks.entries()) {
    const field = 'checks[' + i + ']';
    if (items.has(check.item)) errors.push(field + '.item');
    items.add(check.item);
    const passed = check.status === 'PASS';
    counts[passed ? 'passed' : check.status === 'FAIL' ? 'failed' : 'blocked']++;
    if (passed !== !check.findingIds.length) errors.push(field + '.status');
    for (const id of check.findingIds) {
      const row = ids.get(id);
      if (!row || row.item !== check.item || row.status !== check.status || matched.has(id)) errors.push(field + '.findingIds');
      matched.add(id);
    }
  }
  for (const id of ids.keys()) if (!matched.has(id)) errors.push('reviewFailures.unmatched');
  for (const id of expected.items ?? []) if (!items.has(id)) errors.push('checks.missing');
  const verdict = counts.failed ? 'FAIL' : counts.blocked ? 'BLOCKED' : 'PASS';
  if (receipt.verdict !== verdict && !(verdict === 'BLOCKED' &&
      ['UNAVAILABLE', 'UNVERIFIED'].includes(receipt.verdict) &&
      receipt.checks.some(c => c.status === receipt.verdict))) errors.push('verdict');
  const valid = errors.length === 0;
  return { valid, eligibleToProceed: valid && verdict === 'PASS', verdict: receipt.verdict, counts,
    nextAction: !valid ? 'correct-receipt' : counts.failed ? 'fix-and-review' : counts.blocked ? 'resolve-blocker' : 'proceed',
    errors };
}

export async function reviewCheck(args) {
  let result;
  try {
    const string = { type: 'string' };
    const options = { repo: string, version: string, subject: string, gate: string, 'run-id': string, attempt: string };
    const { values, tokens } = parseArgs({ args, tokens: true, options });
    requireUniqueReceiptOptions(tokens, Object.keys(options));
    if (!filled(values.repo) || process.stdin.isTTY) throw Error();
    const root = fs.realpathSync.native(values.repo);
    if (!fs.statSync(root).isDirectory()) throw Error();
    const receipt = JSON.parse(await text(process.stdin));
    if (values.version !== undefined) {
      if (!filled(values.version) || receipt?.contractVersion !== undefined || Object.keys(values).length !== 2) throw Error();
      result = checkReviewFailures(receipt, root, values.version);
    } else {
      const { subject, gate, attempt } = values;
      if (![subject, gate, values['run-id']].every(filled) || !/^[1-9]\d*$/.test(attempt ?? '') ||
          !Number.isSafeInteger(Number(attempt)) || !fs.lstatSync(subject).isFile()) throw Error();
      const runId = values['run-id'];
      const revision = captureApprovedRevision(root);
      let subjectSha256, items;
      if (gate === 'execution-scope') {
        const { loadApprovedPlan, approvedRepoKey } = await import('./parallel-plan.mjs');
        const plan = loadApprovedPlan(subject);
        const groups = plan.groups.filter(g => approvedRepoKey(g.repo) === root);
        if (plan.contractVersion !== 3 || plan.runId !== runId || !groups.length ||
            groups.some(g => g.revision.head !== revision.head || g.revision.dirtySha256 !== revision.dirtySha256)) {
          throw Error();
        }
        subjectSha256 = plan.reference.sha256;
        items = groups.flatMap(scopeItems);
      } else {
        const bytes = fs.readFileSync(subject);
        subjectSha256 = createHash('sha256').update(bytes).digest('hex');
        if (gate === 'issue-reply-draft') items = draftItems(subject, bytes);
      }
      result = checkReviewResult(receipt, root, { subjectSha256, runId, gate, attempt: Number(attempt), revision, items });
    }
  } catch {
    // Never echo untrusted source snippets or the JSON parser's input context.
    result = { valid: false, errors: ['Expected JSON on stdin, --repo DIR and --subject FILE --gate NAME --run-id ID --attempt N or legacy --version ID'] };
    console.log(JSON.stringify(result));
    return 2;
  }
  console.log(JSON.stringify(result));
  return result.valid ? 0 : 1;
}
