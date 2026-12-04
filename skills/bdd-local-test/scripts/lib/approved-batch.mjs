import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { validateEngineeringChecks } from './engineering-checks.mjs';
import { parseContractJson } from './parallel-contracts.mjs';

const commitId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const sha256 = /^[0-9a-f]{64}$/;
// The numeric prefix ends at the first space, so every possible ID stays distinct.
function featurePrefix(features, feature) {
  let prefix = features.get(feature);
  if (prefix === undefined) {
    prefix = features.size + ' ';
    features.set(feature, prefix);
  }
  return prefix;
}

function readSelection(reference, runId) {
  if (!path.isAbsolute(reference.path)) throw new Error('Expected an absolute batch selection path: ' + reference.path);
  const bytes = fs.readFileSync(reference.path);
  if (createHash('sha256').update(bytes).digest('hex') !== reference.sha256) {
    throw new Error('Batch selection SHA-256 mismatch: ' + reference.path);
  }
  const selection = parseContractJson(bytes, reference.path);
  if (selection?.issueScope !== 'batch' || selection.runId !== runId ||
      typeof selection.issue !== 'string' || !/^\d+$/.test(selection.issue)) {
    throw new Error('Expected a batch selection for this runId and issue: ' + reference.path);
  }
  const clear = rows => rows === undefined || (Array.isArray(rows) && rows.length === 0);
  if (selection.bddStatus !== 'PENDING' || !['TARGETED', 'FULL'].includes(selection.level) || selection.staticPassed !== true ||
      !clear(selection.blockers) || !clear(selection.lint) ||
      !Array.isArray(selection.selected) || (!selection.selected.length && selection.engineeringChecks === undefined)) {
    throw new Error('Batch selection is not ready for dispatch: ' + reference.path);
  }
  const { repo, base, head, revision } = selection;
  if (typeof repo !== 'string' || !path.isAbsolute(repo) || typeof base !== 'string' || !commitId.test(base) ||
      typeof head !== 'string' || !commitId.test(head) || revision?.head !== head ||
      (revision.dirtySha256 !== null && (typeof revision.dirtySha256 !== 'string' || !sha256.test(revision.dirtySha256)))) {
    throw new Error('Invalid batch selection repo, base or candidate revision: ' + reference.path);
  }
  const engineering = selection.engineeringChecks === undefined ? [] : validateEngineeringChecks(selection.engineeringChecks, selection.paths);
  return { repo, base, revision, issue: selection.issue, selected: selection.selected, engineering };
}

function compareSelected(selected, { features, ids: approvedIds }, file) {
  const missing = [];
  let remaining = approvedIds.size;
  for (const selectedFeature of selected) {
    const { feature, scenarios } = selectedFeature ?? {};
    if (typeof feature !== 'string' || !feature || !Array.isArray(scenarios) || !scenarios.length) {
      throw new Error('Expected selected scenarios in batch selection: ' + file);
    }
    const prefix = featurePrefix(features, feature);
    for (const scenario of scenarios) {
      const ids = scenario?.ids;
      if (!Array.isArray(ids) || !ids.length) throw new Error('Missing batch scenario ID in ' + feature);
      for (const id of ids) {
        if (typeof id !== 'string' || !id.trim()) throw new Error('Invalid batch scenario ID in ' + feature);
        const key = prefix + id;
        const matched = approvedIds.get(key);
        if (matched === true) throw new Error('Duplicate batch scenario: ' + feature + '::' + id);
        if (matched === undefined) missing.push('Missing selected scenario: ' + feature + '::' + id);
        else remaining--;
        approvedIds.set(key, true);
      }
    }
  }
  if (!remaining) return missing;
  for (const row of approvedIds.values()) {
    if (row !== true) missing.push('Unexpected approved scenario: ' + row.feature + '::' + row.id);
  }
  return missing;
}

// Match the union of every group's scenarios to the immutable output of quality-plan.
// Linked worktrees at the same candidate can share a selection, unrelated repositories cannot.
export function validateBatchScope(plan, commonDir) {
  // A selection naming the same checkout as every group needs no Git family lookup.
  // Keep resolving linked worktrees whenever another path participates.
  const repo = plan.groups[0].repo;
  const oneRepo = plan.groups.every(group => group.repo === repo);
  const candidate = (checkout, revision) => {
    const family = oneRepo ? (checkout === repo || commonDir(checkout) === commonDir(repo)) : commonDir(checkout);
    return JSON.stringify([family, revision.head, revision.dirtySha256]);
  };
  const approved = new Map();
  for (const group of plan.groups) {
    const key = candidate(group.repo, group.revision);
    if (!approved.has(key)) approved.set(key, { features: new Map(), ids: new Map(), checks: new Map() });
    const { features, ids, checks } = approved.get(key);
    let previousFeature, prefix;
    for (const s of group.scenarios) {
      if (s.feature !== previousFeature) {
        prefix = featurePrefix(features, s.feature);
        previousFeature = s.feature;
      }
      ids.set(prefix + s.id, s);
    }
    for (const check of group.engineeringChecks ?? []) checks.set(check.id, check);
  }
  let issue;
  const evidence = [];
  for (const reference of plan.selections) {
    const selection = readSelection(reference, plan.runId);
    issue ??= selection.issue;
    if (selection.issue !== issue) throw new Error('Batch selections refer to different issues');
    const key = candidate(selection.repo, selection.revision);
    const batch = approved.get(key);
    if (!batch) throw new Error('Unexpected or duplicate batch selection for this checkout and revision: ' + selection.repo);
    const { checks } = batch;
    if (checks.size !== selection.engineering.length || selection.engineering.some(c => !isDeepStrictEqual(c, checks.get(c.id)))) {
      throw new Error('Approved engineering checks differ from the batch selection for ' + selection.repo);
    }
    const differences = compareSelected(selection.selected, batch, reference.path);
    if (differences.length) {
      throw new Error('Approved plan differs from batch selection for ' + selection.repo + '\n' + differences.join('\n'));
    }
    approved.delete(key);
    evidence.push({ ...reference, issue, base: selection.base, repo: selection.repo });
  }
  if (approved.size) throw new Error('Missing batch selection for an approved checkout and candidate revision');
  return evidence;
}
