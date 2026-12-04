import path from 'node:path';
import { engineeringChecks } from './engineering-validator.mjs';

export function hasEngineeringCoverage(round) {
  const { engineeringChecks: ids, engineeringSources: sources, files, fileModes } = round;
  if (ids === undefined && sources === undefined) return true;
  if (!Array.isArray(ids) || !ids.length ||
      !Array.isArray(sources) || sources.length !== ids.length || !files || typeof files !== 'object' || Array.isArray(files) ||
      !fileModes || typeof fileModes !== 'object' || Array.isArray(fileModes)) return false;
  const seen = new Set();
  let previousPath;
  for (let i = 0; i < sources.length; i++) {
    const source = sources[i];
    if (typeof source?.id !== 'string' || !source.id || source.id !== ids[i] || seen.has(source.id) ||
        typeof source.path !== 'string' || !source.path) {
      return false;
    }
    seen.add(source.id);
    if (source.path === previousPath) continue;
    if (!Object.hasOwn(files, source.path) || !Object.hasOwn(fileModes, source.path)) return false;
    const oid = files[source.path], mode = fileModes[source.path];
    if (oid === null ? mode !== null :
        typeof oid !== 'string' || !/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(oid) ||
        typeof mode !== 'string' || !/^(?:100644|100755|120000|160000|040000)$/.test(mode)) return false;
    previousPath = source.path;
  }
  return true;
}

export function validateEngineeringChecks(checks, paths) {
  if (!engineeringChecks(checks)) {
    const error = engineeringChecks.errors[0];
    throw new Error('Invalid engineering checks: ' + (error.instancePath || '/') + ' ' + error.message);
  }
  if (!Array.isArray(paths)) throw new Error('Engineering checks require explicit batch paths');
  const missing = new Set();
  for (const check of checks) missing.add(check.path);
  for (const file of paths) {
    missing.delete(file);
    if (!missing.size) break;
  }
  const ids = new Set();
  let previousPath;
  for (const check of checks) {
    if (check.id !== check.id.trim() || /[\r\n]/.test(check.id) || ids.has(check.id)) {
      throw new Error('Invalid or duplicate engineering check ID: ' + check.id);
    }
    ids.add(check.id);
    if (check.path === previousPath) continue;
    if (missing.has(check.path) || path.win32.isAbsolute(check.path) || check.path.includes('\\') ||
        check.path.split('/').some(part => !part || part === '.' || part === '..') || /\.feature$/i.test(check.path)) {
      throw new Error('Engineering check must reference a changed non-Feature path in this batch: ' + check.path);
    }
    previousPath = check.path;
  }
  return checks;
}
