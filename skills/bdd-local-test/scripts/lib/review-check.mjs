import fs from 'node:fs';
import path from 'node:path';
import { text } from 'node:stream/consumers';
import { parseArgs } from 'node:util';
import { requireUniqueReceiptOptions } from './receipt-options.mjs';

const filled = value => typeof value === 'string' && Boolean(value.trim());
const statuses = new Set(['FAIL', 'BLOCKED', 'UNVERIFIED', 'UNAVAILABLE']);

// Resolve only reviewer-provided relative paths within a trusted checkout.
function sourceLines(root, file) {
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
  return fs.readFileSync(current, 'utf8').split(/\r?\n/);
}

export function checkReviewFailures(receipt, root, version) {
  const rows = receipt?.reviewFailures;
  if (!Array.isArray(rows) || !rows.length) return { valid: false, errors: ['reviewFailures'] };
  const errors = [], files = new Map();
  if (Array.isArray(receipt.issues)) {
    const items = new Map();
    for (const row of rows) items.set(row?.item, (items.get(row?.item) ?? 0) + 1);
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

export async function reviewCheck(args) {
  let result;
  try {
    const string = { type: 'string' };
    const { values, tokens } = parseArgs({ args, tokens: true, options: { repo: string, version: string } });
    requireUniqueReceiptOptions(tokens, ['repo', 'version']);
    if (!filled(values.repo) || !filled(values.version) || process.stdin.isTTY) throw Error();
    const root = fs.realpathSync.native(values.repo);
    if (!fs.statSync(root).isDirectory()) throw Error();
    result = checkReviewFailures(JSON.parse(await text(process.stdin)), root, values.version);
  } catch {
    // Never echo untrusted source snippets or the JSON parser's input context.
    result = { valid: false, errors: ['Expected --repo DIR --version ID and JSON on stdin'] };
    console.log(JSON.stringify(result));
    return 2;
  }
  console.log(JSON.stringify(result));
  return result.valid ? 0 : 1;
}
