import { readFileSync } from 'node:fs';
import { assignment, result } from './parallel-validators.mjs';

const validators = new Map([['assignment', assignment], ['result', result]]);
const utf8 = new TextDecoder('utf-8', { fatal: true });

export function parseContractJson(bytes, file) {
  try { return JSON.parse(utf8.decode(bytes)); }
  catch { throw new Error('Invalid JSON in ' + file); }
}

export function checkResourceIds(resources) {
  const ids = new Set();
  for (const { id } of resources) {
    if (!id.trim() || id !== id.trim()) throw new Error('Invalid assigned resource ID');
    const key = id.toLowerCase();
    if (ids.has(key)) throw new Error('Duplicate assigned resource ID: ' + id);
    ids.add(key);
  }
}

export function readContract(file, kind) {
  return parseContract(readFileSync(file), file, kind);
}

export function parseContract(bytes, file, kind) {
  const validate = validators.get(kind);
  if (!validate) throw new TypeError('Unknown parallel BDD contract: ' + kind);

  const record = parseContractJson(bytes, file);
  if (!validate(record)) {
    const error = validate.errors[0];
    throw new Error('Invalid ' + kind + ' schema: ' + file + ' (' + (error.instancePath || '/') + ' ' + error.message + ')');
  }
  if (kind === 'assignment') checkResourceIds(record.resources);
  return record;
}

export const exclusiveResource = resource => resource.access === 'exclusive-write' || resource.type === 'browser';
