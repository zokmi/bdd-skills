import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { EOL } from 'node:os';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { hasEngineeringCoverage } from './engineering-checks.mjs';
import { commit, fullCommitId, repoRoot } from './git-changes.mjs';
import { readGitBlob, readGitBlobs } from './git-blobs.mjs';
import { checkScenarioIds, readDeclaredScenarioIds } from './module-index.mjs';
import { git, repoIdentity, sameRemoteUrl, treeEntriesAt } from './verification-git.mjs';
import { parseContractJson, readContract } from './parallel-contracts.mjs';
import {
  approvedRepoKey, approvedScenarioKey as scenarioKey, checkPlanBeforePublication, compareApprovedPlan,
  loadApprovedPlan, matchesApprovedTarget, matchesPlanReference, sameApprovedScenario,
} from './parallel-plan.mjs';
import { artifact, checkModifiedPaths, checkSeparateDirectories, groupEvidenceChecker, pathKey } from './summary-evidence.mjs';

const statusFields = { passed: 'passed', failed: 'failed', blocked: 'blocked', 'not-run': 'notRun' };
const counts = () => ({ passed: 0, failed: 0, blocked: 0, 'not-run': 0 });
const key = (...parts) => JSON.stringify(parts.map(s => s.toLowerCase()));
const label = s => s.feature + '|' + s.id;

function checkoutIdentity(target, { head, workDir }, seed) {
  const args = ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'];
  const probe = seed && fullCommitId.test(head);
  if (probe) args.push('--revs-only', head + '^{commit}', '--');
  const output = git(target, args, [0, 128, 129]);
  const paths = output?.split(process.platform === 'win32' ? /\r?\n/ : '\n');
  if (paths?.length === (probe ? 4 : 3) && paths.at(-1) === '' &&
      path.isAbsolute(paths[0]) && path.isAbsolute(paths[1]) && (!probe || paths[2] === head)) {
    const repo = path.resolve(paths[0]);
    if (probe) seed(workDir, repo, head);
    return { repo, repoId: approvedRepoKey(paths[1]) };
  }
  // rev-parse writes unquoted lines. Query separately for paths containing
  // newlines or Git versions that do not recognize --path-format.
  const repo = repoRoot(target);
  const metadata = git(repo, ['rev-parse', '--git-common-dir']).trimEnd();
  return { repo, repoId: approvedRepoKey(path.resolve(repo, metadata)) };
}

function summaryGitQueries() {
  const observations = new Map();
  // Share one Git response for adjacent root/commit reads. Their observations
  // stay independent when groups share just the directory or just the commit.
  let pair;
  const sameDirectory = (a, b) => a === b || fs.realpathSync.native(a) === fs.realpathSync.native(b);
  function matchesCheckout(dir, repo, sha) {
    if (!fullCommitId.test(sha)) return false;
    if (pair?.dir === dir && pair.repo === repo && pair.sha === sha) return pair.matches;
    let matches = false;
    try {
      if (!sameDirectory(dir, repo)) return false;
      const output = git(dir, ['rev-parse', '--revs-only', '--show-toplevel', sha + '^{commit}', '--']);
      const parts = output.split(process.platform === 'win32' ? /\r?\n/ : '\n');
      matches = parts.length === 3 && parts[2] === '' && parts[1] === sha &&
        path.isAbsolute(parts[0]) && sameDirectory(path.resolve(parts[0]), repo);
    } catch { /* Use the individual lookups for their original diagnostics. */ }
    pair = { dir, repo, sha, matches };
    return matches;
  }
  function lookup(parts, read) {
    const key = JSON.stringify(parts);
    const previous = observations.get(key);
    if (previous) {
      previous.reused = true;
      return previous.value;
    }
    const value = read();
    observations.set(key, { value, read, reused: false });
    return value;
  }
  return {
    seed(dir, repo, sha) {
      // Discovery already peeled this commit. A different workDir must still
      // prove its own checkout, and shared observations are re-read below.
      try {
        if (sameDirectory(dir, repo)) pair = { dir, repo, sha, matches: true };
      } catch { /* Retain the workDir diagnostic for a missing directory. */ }
    },
    workDir: (dir, repo, sha) => lookup(['workDir', dir], () => matchesCheckout(dir, repo, sha) ? repo : repoRoot(dir)),
    head: (repo, sha, dir) => lookup(['commit', repo, sha], () => matchesCheckout(dir, repo, sha) ? sha : commit(repo, sha)),
    identity: repo => lookup(['repo identity', repo], () => repoIdentity(repo)),
    recheck() {
      pair = undefined;
      const issues = [];
      // Bound the cost per shared query while catching a checkout moved, reconfigured
      // or removed during evidence processing. A later summary starts from scratch.
      for (const [key, { value, read, reused }] of observations) {
        if (!reused) continue;
        try {
          if (isDeepStrictEqual(value, read())) continue;
        } catch { /* A previously successful Git lookup can also become unavailable. */ }
        issues.push('Git repo changed during summary. Recheck ' + key);
      }
      return issues;
    },
  };
}

function verificationRound(root, a, r, repo, approvedRevision, queries) {
  if (!r.verification) throw new Error('Missing verification reference');
  const verificationFile = artifact(root, r.verification.path);
  const verification = parseContractJson(fs.readFileSync(verificationFile), verificationFile);
  if (!Array.isArray(verification?.rounds)) throw new Error('Invalid verification roundIndex');
  const round = verification.rounds[r.verification.roundIndex];
  if (!round) throw new Error('Invalid verification roundIndex');
  if (!round.repo || typeof round.head !== 'string' || !round.head) throw new Error('Incomplete verification version');
  if (!Array.isArray(round.dirtyPaths) || !Array.isArray(round.scenarios) ||
      !round.result || typeof round.result !== 'object' || Array.isArray(round.result)) {
    throw new Error('Incomplete verification round structure');
  }
  if (approvedRevision && (round.revision?.head !== approvedRevision.head ||
      round.revision?.dirtySha256 !== approvedRevision.dirtySha256)) {
    throw new Error('Recorded candidate revision is missing or differs from the approved plan. Record the tested checkout with --capture-revision.');
  }
  const localEngineeringCheck = approvedRevision && !a.scenarios.length && a.engineeringChecks?.length &&
    a.environment.uiUrl === null && a.environment.apiUrl === null && !a.resources.some(resource => resource.type === 'service');
  if (round.head !== a.target.head || (!localEngineeringCheck && !r.execution.serviceVersion) ||
      r.execution.serviceVersion !== a.target.serviceVersion) {
    throw new Error('Actual version differs from assignment or is unknown');
  }
  if (r.execution.uiUrl !== a.environment.uiUrl || r.execution.apiUrl !== a.environment.apiUrl) {
    throw new Error('Actual URLs differ from assignment');
  }
  if (a.target.dirtyPaths.length || round.dirtyPaths.length) {
    throw new Error('Dirty version needs manual snapshot review; cannot automatically accept');
  }
  if (!repo) throw new Error('Cannot verify assignment repo identity');
  let workDir;
  try { workDir = queries.workDir(a.target.workDir, repo, round.head); } catch { throw new Error('Assignment workDir differs from repo'); }
  if (repo !== workDir && approvedRepoKey(repo) !== approvedRepoKey(workDir)) throw new Error('Assignment workDir differs from repo');
  let head;
  try { head = queries.head(repo, round.head, a.target.workDir); } catch { throw new Error('Recorded HEAD is not an existing full commit SHA'); }
  if (head !== round.head) throw new Error('Recorded HEAD is not an existing full commit SHA');
  const identity = queries.identity(repo);
  if (identity.name !== round.repo.name || typeof round.repo.url !== 'string' ||
      Boolean(identity.url) !== Boolean(round.repo.url) || !sameRemoteUrl(identity.url, round.repo.url)) {
    throw new Error('Verification repo differs from assignment');
  }
  return round;
}

function engineeringResults(assigned, submitted, round, total) {
  const recorded = round.engineeringChecks ?? [];
  if (!hasEngineeringCoverage(round)) throw new Error('Incomplete engineering source coverage. Record with --engineering-assignment.');
  if (!assigned.length && !submitted.length && !recorded.length) return null;
  const planned = new Map(assigned.map(check => [check.id, check]));
  if (recorded.length !== planned.size ||
      recorded.some(id => !planned.has(id))) throw new Error('Engineering checks differ from verification round');
  if (round.engineeringSources?.some(source => source.path !== planned.get(source.id).path)) {
    throw new Error('Engineering source paths differ from the assignment');
  }
  const results = new Map();
  for (const check of submitted) {
    const item = planned.get(check.id);
    if (!item || results.has(check.id)) throw new Error('Unexpected or duplicate engineering result: ' + check.id);
    if (check.expected !== null && check.expected !== item.expected) {
      throw new Error('Engineering result differs from approved expectation: ' + check.id);
    }
    results.set(check.id, check);
    total[check.status]++;
  }
  if (results.size !== recorded.length) {
    throw new Error('Missing engineering results: ' + recorded.filter(id => !results.has(id)).join(', '));
  }
  return results;
}

function indexedFeature(oid, bytes) {
  try {
    return { oid, ids: readDeclaredScenarioIds(bytes) };
  } catch (error) {
    // This immutable blob stays invalid for every path that refers to it.
    return { oid, error };
  }
}

function historicalFeatureReader(submissions) {
  const revisions = new Map();
  function revision(repo, head) {
    let heads = revisions.get(repo);
    if (!heads) revisions.set(repo, heads = new Map());
    let state = heads.get(head);
    if (!state) heads.set(head, state = { paths: new Set(), features: new Map() });
    return state;
  }
  for (const { prepared, approved, bound } of submissions) {
    if (!bound || !approved.revision || !prepared || prepared.error ||
        !prepared.complete) continue;
    const { paths } = revision(prepared.repo, prepared.head);
    for (const [id, s] of prepared.index.scenarios) {
      if (approved.rows.has(id)) paths.add(s.feature);
    }
  }
  return (repo, head, feature, expectedBlob) => {
    const { paths, features } = revision(repo, head);
    if (paths.size > 1) {
      // An absent path in this commit cannot be recovered by a second Git query.
      // Retry individually when Git could not read the tree or an existing blob.
      try {
        const { blobs, sizes } = treeEntriesAt(repo, head, [...paths], { includeSizes: true });
        const entries = new Map();
        for (const file of paths) {
          if (blobs[file] === null && !file.endsWith('/') && path.posix.normalize(file) === file) features.set(file, null);
          else if (sizes[file] !== null) entries.set(blobs[file], { oid: blobs[file], size: sizes[file], file });
        }
        const byBlob = new Map();
        for (const { oid, bytes } of readGitBlobs(repo, entries.values())) {
          byBlob.set(oid, indexedFeature(oid, bytes));
        }
        for (const file of paths) if (byBlob.has(blobs[file])) features.set(file, byBlob.get(blobs[file]));
      } catch { /* Retry each requested path below if the shared Git read failed. */ }
      paths.clear();
    }
    if (!features.has(feature)) {
      const source = readGitBlob(repo, head + ':' + feature);
      const oid = createHash(head.length === 64 ? 'sha256' : 'sha1')
        .update('blob ' + source.length + '\0').update(source).digest('hex');
      features.set(feature, indexedFeature(oid, source));
    }
    const available = features.get(feature);
    if (available === null) throw new Error('Feature is absent from recorded commit ' + head + ': ' + feature);
    if (expectedBlob !== undefined && expectedBlob !== available.oid) {
      throw new Error('Recorded Feature blob differs from commit ' + head + ': ' + feature);
    }
    if (available.error) throw available.error;
    return available.ids;
  };
}

function recordedScenarios(round, submitted) {
  const recorded = new Map();
  if (!submitted.length) return recorded;
  const wanted = new Map();
  for (const s of submitted) {
    const feature = pathKey(s.feature);
    let roles = wanted.get(feature);
    if (!roles) wanted.set(feature, roles = new Map());
    let ids = roles.get(s.kind);
    if (!ids) roles.set(s.kind, ids = new Map());
    const id = s.id.toLowerCase();
    // Duplicate submissions are diagnosed in result order by checkResults.
    if (!ids.has(id)) ids.set(id, s);
  }
  for (const s of round.scenarios) {
    if (typeof s?.path !== 'string' || typeof s.role !== 'string' || !Array.isArray(s.ids) || s.blob === null) continue;
    const feature = pathKey(s.path);
    const roles = wanted.get(feature);
    const ids = roles?.get(s.role);
    if (!ids) continue;
    const blob = typeof s.blob === 'string' ? s.blob.toLowerCase() : s.blob;
    for (const value of s.ids) {
      if (typeof value !== 'string') continue;
      const id = value.toLowerCase();
      const row = ids.get(id);
      if (!row) continue;
      recorded.set(row, blob);
      ids.delete(id);
      if (!ids.size) {
        roles.delete(s.role);
        if (!roles.size) wanted.delete(feature);
        break;
      }
    }
    if (!wanted.size) break;
  }
  return recorded;
}

function indexResults(a, r, round, recorded) {
  const results = new Map();
  const total = counts();
  for (const s of r.scenarios) {
    const key = scenarioKey(s);
    if (results.has(key)) throw new Error('Duplicate result scenario: ' + label(s));
    results.set(key, s);
    if (!recorded.has(s)) throw new Error('Scenario absent from verification round: ' + label(s));
    total[s.status]++;
  }
  const engineering = engineeringResults(a.engineeringChecks ?? [], r.engineeringChecks ?? [], round, total);
  for (const [status, field] of Object.entries(statusFields)) {
    if (round.result[field] !== total[status]) throw new Error('Verification count mismatch: ' + status);
  }
  return { scenarios: results, engineering };
}

function checkResults({ root, result, repo, head, recorded, index }, historicalFeatures) {
  const { check, recheck } = groupEvidenceChecker(root);
  for (const s of result.scenarios) {
    if (historicalFeatures) {
      checkScenarioIds(historicalFeatures(repo, head, s.feature, recorded.get(s)), [s.id], s.feature);
    }
    for (const reference of s.evidence) check(reference, s.status === 'passed');
  }
  for (const item of result.engineeringChecks ?? []) {
    for (const reference of item.evidence) check(reference, item.status === 'passed');
  }
  recheck();
  return index;
}

function checkSubmissionState(assignment, result) {
  if (result.rerunScenarios.length) throw new Error('Pending rerun scenarios');
  const states = new Map();
  for (const { id } of result.resourceStates) {
    const key = id.toLowerCase();
    if (states.has(key)) throw new Error('Missing or duplicate resource state: ' + id);
    states.set(key, id);
  }
  for (const { id } of assignment.resources) {
    if (!states.delete(id.toLowerCase())) throw new Error('Missing or duplicate resource state: ' + id);
  }
  if (states.size) throw new Error('Unexpected resource state: ' + states.values().next().value);
}

function prepareGroupResults(root, a, group, issues, versions, { repo, repoId }, approvedRevision, queries) {
  const resultPath = path.join(path.dirname(group.assignment), 'result.json');
  let result;
  try {
    result = readContract(artifact(root, path.relative(root, resultPath), true), 'result');
    for (const field of ['runId', 'groupId', 'attempt']) {
      if (result[field] !== a[field]) throw new Error('Result identity mismatch: ' + field);
    }
    if (result.approvedPlanSha256 !== a.approvedPlan?.sha256) throw new Error('Result approved plan digest differs from assignment');
    group.result = resultPath;
  } catch (err) {
    issues.push(a.groupId + ': ' + err.message);
    return null;
  }
  const complete = result.taskStatus === 'completed' && !result.blockers.length;
  if (!complete) issues.push(a.groupId + ': Task incomplete or unresolved blockers');
  const { scenarios, engineeringChecks } = result;
  const prepared = { root, repo, complete, result: { scenarios, engineeringChecks } };
  try {
    const round = verificationRound(root, a, result, repo, approvedRevision, queries);
    group.version = { repo: round.repo, head: round.head, serviceVersion: result.execution.serviceVersion };
    const candidate = JSON.stringify([repoId, round.head]);
    if (!versions.has(candidate)) versions.set(candidate, new Set());
    if (result.execution.serviceVersion) versions.get(candidate).add(result.execution.serviceVersion);
    checkSubmissionState(a, result);
    // Reject inconsistent counts and coverage before adding paths to a shared
    // historical read or opening evidence. Keep only the validated row index.
    prepared.head = round.head;
    prepared.recorded = recordedScenarios(round, result.scenarios);
    prepared.index = indexResults(a, result, round, prepared.recorded);
    artifact(root, result.artifacts.report);
    if (result.artifacts.masking) artifact(root, result.artifacts.masking);
    checkModifiedPaths(result.modifiedPaths, a.permissions.editablePaths);
  } catch (err) {
    prepared.error = err;
  }
  return prepared;
}

function groupResults(a, prepared, historicalFeatures, issues) {
  if (!prepared) return { scenarios: new Map(), engineering: new Map() };
  const { result } = prepared;
  try {
    if (prepared.error) throw prepared.error;
    return checkResults(prepared, historicalFeatures);
  } catch (err) {
    issues.push(a.groupId + ': ' + err.message);
    const scenarios = new Map(), engineering = new Map();
    for (const s of result.scenarios) if (s.status === 'blocked' && s.reason) scenarios.set(scenarioKey(s), s);
    for (const s of result.engineeringChecks ?? []) if (s.status === 'blocked' && s.reason) engineering.set(s.id, s);
    return { scenarios, engineering };
  }
}

function collectSummary(assignments, destination, planFile, queries) {
  const records = assignments.map(file => readContract(file, 'assignment'));
  const selectedPlan = planFile ?? records.find(a => a.approvedPlan)?.approvedPlan.path;
  const plan = selectedPlan ? loadApprovedPlan(selectedPlan) : null;
  const issues = plan ? compareApprovedPlan(plan, records) : [];
  const groups = [];
  const scenarios = [];
  const engineeringChecks = [];
  const approvedGroups = new Map();
  for (const group of plan?.groups ?? []) {
    const rows = new Map();
    for (const s of group.scenarios) {
      const row = { groupId: group.groupId, repo: group.repo, ...s, status: 'not-run' };
      scenarios.push(row);
      rows.set(scenarioKey(s), row);
    }
    const checks = new Map();
    for (const check of group.engineeringChecks ?? []) {
      const row = { groupId: group.groupId, repo: group.repo, ...check, status: 'not-run' };
      engineeringChecks.push(row);
      checks.set(check.id, { check, row });
    }
    approvedGroups.set(group.groupId, { repo: approvedRepoKey(group.repo), revision: group.revision, rows, checks, submissions: 0 });
  }
  for (const a of records) {
    const group = approvedGroups.get(a.groupId);
    if (group) group.submissions++;
  }
  const seenByRepo = new Map();
  const versions = new Map();
  const identities = new Set();
  const repos = new Map();
  const total = counts();
  let runId = plan?.runId;
  const submissions = assignments.map((file, index) => {
    const groupIssues = [];
    const a = records[index];
    records[index] = null;
    const root = path.resolve(a.outputDir);
    checkSeparateDirectories(root, destination);
    runId ??= a.runId;
    if (a.runId !== runId) groupIssues.push('Mixed runId: ' + a.groupId);
    const identity = key(a.runId, a.groupId);
    if (identities.has(identity)) groupIssues.push('Duplicate group assignment: ' + a.runId + '|' + a.groupId);
    identities.add(identity);
    const group = { groupId: a.groupId, attempt: a.attempt, assignment: path.resolve(file), result: null, version: null };
    groups.push(group);
    const target = path.resolve(a.target.repo);
    if (!repos.has(target)) {
      let identity = { repo: null, repoId: target };
      try {
        identity = checkoutIdentity(target, a.target, queries.seed);
      } catch { /* Keep known blockers even when the checkout is missing. */ }
      repos.set(target, identity);
    }
    const checkout = repos.get(target);
    const approved = approvedGroups.get(a.groupId);
    const prepared = prepareGroupResults(root, a, group, groupIssues, versions, checkout, approved?.revision, queries);
    const bound = approved?.submissions === 1 && a.runId === runId && matchesPlanReference(plan, a) &&
      approved.repo === approvedRepoKey(a.target.repo) && matchesApprovedTarget(approved.revision, a.target);
    // Permissions, environment and version details are only needed during preparation.
    const { groupId, scenarios, engineeringChecks } = a;
    const assignment = { groupId, repo: a.target.repo, scenarios, engineeringChecks };
    return { a: assignment, checkout, approved, bound, prepared, groupIssues };
  });
  const historicalFeatures = historicalFeatureReader(submissions);
  for (const { a, checkout, approved, bound, prepared, groupIssues } of submissions) {
    const { scenarios: results, engineering } = groupResults(a, prepared, approved?.revision && historicalFeatures, groupIssues);
    for (const issue of groupIssues) issues.push(issue);
    const assigned = new Set();
    let seen = seenByRepo.get(checkout.repoId);
    if (!seen) {
      seen = new Set();
      seenByRepo.set(checkout.repoId, seen);
    }
    for (const check of a.engineeringChecks ?? []) {
      const planned = approved?.checks.get(check.id);
      if (bound && plan.scope === 'batch' && planned && isDeepStrictEqual(check, planned.check)) {
        planned.row.status = engineering.get(check.id)?.status ?? 'not-run';
      } else {
        issues.push('Engineering check differs from approved batch: ' + a.groupId + '/' + check.id);
      }
    }
    for (const s of a.scenarios) {
      const id = scenarioKey(s);
      if (assigned.has(id)) issues.push('Duplicate assigned scenario: ' + label(s));
      assigned.add(id);
      if (seen.has(id)) {
        issues.push('Repeated cross-group scenario requires manual review: ' + label(s));
        // A stray submission cannot reserve a scenario owned by an approved group.
        if (!plan) continue;
      }
      seen.add(id);
      let status = 'not-run';
      const actual = results.get(id);
      if (!actual) issues.push('Missing or unacceptable scenario result: ' + a.groupId + '/' + label(s));
      else if (plan?.scope === 'batch' && (actual.feature !== s.feature || actual.id !== s.id)) {
        issues.push('Result path or ID differs from the batch assignment: ' + label(actual));
      }
      else if (actual.kind !== s.kind) issues.push('Scenario kind mismatch: ' + label(s));
      else status = actual.status;
      if (!plan) {
        scenarios.push({ groupId: a.groupId, repo: a.repo, ...s, status });
      } else if (bound) {
        const row = approved.rows.get(id);
        if (row && sameApprovedScenario(row, s, plan.scope === 'batch')) row.status = status;
      }
    }
    for (const [id, s] of results) if (!assigned.has(id)) issues.push('Unexpected result scenario: ' + label(s));
  }
  if (versions.size > 1 || [...versions.values()].some(services => services.size > 1)) {
    issues.push('Multiple tested versions: keep separate; no combined pass eligibility.');
  }
  for (const rows of [scenarios, engineeringChecks]) {
    for (const row of rows) total[row.status]++;
  }
  const rowCount = scenarios.length + engineeringChecks.length;
  const summary = {
    contractVersion: 1, runId, eligibleForReview: rowCount > 0 && !issues.length && total.passed === rowCount,
    ...(plan && { approvedPlan: plan.reference }), counts: total, issues, groups, scenarios,
    ...(engineeringChecks.length && { engineeringChecks }),
    limitation: 'Structural acceptance only: main agent must review evidence content, environment, dependencies and final integration. Resource release is not inferred.' +
      (plan?.contractVersion === 1 ? ' The historical v1 plan did not record the reviewed candidate revision.' : '') +
      (plan?.contractVersion === 2 ? ' The historical v2 plan did not bind a batch selection.' : ''),
  };
  return { summary, plan };
}

export function summarize(assignments, destination, planFile) {
  const queries = summaryGitQueries();
  let { summary, plan } = collectSummary(assignments, destination, planFile, queries);
  const changes = queries.recheck();
  if (changes.length) {
    // Rebuild stale row counts, keeping the concurrent change visible even if it settles.
    ({ summary, plan } = collectSummary(assignments, destination, planFile, { workDir: repoRoot, head: commit, identity: repoIdentity }));
    summary.issues.push(...changes);
    summary.eligibleForReview = false;
  }
  if (plan) checkPlanBeforePublication(plan);
  return summary;
}

function writeSummary(dir, summary) {
  const { counts: c } = summary;
  const lines = [
    '# Parallel BDD summary', '', 'Run: ' + summary.runId, 'Eligible for evidence review: ' + (summary.eligibleForReview ? 'True' : 'False'),
    'Passed: ' + c.passed + '; failed: ' + c.failed + '; blocked: ' + c.blocked + '; not-run: ' + c['not-run'], '',
    summary.limitation, '', '## Adoption issues', '',
    ...summary.issues.map(issue => '- ' + issue),
  ];
  const json = JSON.stringify(summary, null, 2);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  fs.mkdirSync(dir); // Only the winner of a concurrent invocation can write these files.
  const created = [];
  try {
    for (const [name, data] of [['SUMMARY.md', lines.join(EOL)], ['summary.json', json]]) {
      const file = path.join(dir, name);
      const fd = fs.openSync(file, 'wx');
      created.push(file);
      try { fs.writeFileSync(fd, data + EOL); } finally { fs.closeSync(fd); }
    }
  } catch (err) {
    for (const file of created) fs.unlinkSync(file);
    fs.rmdirSync(dir);
    throw err;
  }
  return json;
}

export function briefSummary(summary, dir, allNonPassing, { offset = 0, limit: size = 3, status: filter } = {}) {
  const { runId, eligibleForReview, counts, issues } = summary;
  const brief = {
    runId, eligibleForReview, counts, issueCount: issues.length, firstIssue: issues[0], summaryPath: path.join(dir, 'summary.json'),
  };
  const total = filter ? counts[filter] : counts.failed + counts.blocked + counts['not-run'];
  if (filter) brief.status = filter;
  if (issues.length || !total) return brief;

  if (offset >= total) throw new Error('Offset outside non-passing results');
  const limit = allNonPassing ? total : Math.min(total - offset, size);
  if (offset) brief.offset = offset;
  const groups = new Map();
  brief.nonPassing = [];
  if (total > limit + offset) brief.omitted = total - limit - offset;
  let skip = offset;
  let shown = 0;
  for (const rows of [summary.scenarios, summary.engineeringChecks ?? []]) {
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
      group.items.push(feature ? { kind, feature, id, status } : { kind: 'engineering', path: sourcePath, id, status });
      if (++shown === limit) break;
    }
    if (shown === limit) break;
  }
  // Resolve paths only for displayed groups, stopping once every one has a result.
  for (const source of summary.groups) {
    const id = source.groupId;
    const group = groups.get(id);
    if (!group) continue;
    group.result = source.result;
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

export function parallelSummary(args) {
  try {
    const { values } = parseArgs({ args, options: {
      assignment: { type: 'string', multiple: true, default: [] }, plan: { type: 'string' }, 'output-dir': { type: 'string' },
      'read-summary': { type: 'string', multiple: true }, sha256: { type: 'string', multiple: true },
      status: { type: 'string', multiple: true }, offset: { type: 'string', multiple: true },
      limit: { type: 'string', multiple: true }, brief: { type: 'boolean' }, 'all-non-passing': { type: 'boolean' },
    } });
    const limit = pageNumber(values.limit, 'limit', 1);
    if (limit && values['all-non-passing']) throw new Error('--limit conflicts with --all-non-passing');
    if (values['read-summary'] || values.sha256 || values.offset || values.status) {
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
      const actual = counts();
      for (const rows of [data.scenarios, data.engineeringChecks ?? []]) {
        for (const row of rows) {
          if (typeof row?.status !== 'string' || !Object.hasOwn(actual, row.status)) throw new Error('Invalid summary status');
          actual[row.status]++;
        }
      }
      const total = data.scenarios.length + (data.engineeringChecks?.length ?? 0);
      if (!isDeepStrictEqual(data.counts, actual) ||
          data.eligibleForReview !== (total > 0 && !data.issues.length && actual.passed === total)) {
        throw new Error('Inconsistent summary counts or eligibility');
      }
      if (status && data.issues.length) throw new Error('Resolve adoption issues before filtering by status');
      const start = offset ?? 0;
      if (start && start >= (status ? actual[status] : data.issues.length || total - actual.passed)) throw new Error('Offset outside summary');
      const page = briefSummary(data, path.dirname(file), false, { offset, limit, status });
      if (data.issues.length) {
        delete page.firstIssue;
        page.issues = data.issues.slice(start, start + (limit ?? 3));
        page.offset = start;
        page.omitted = data.issues.length - start - page.issues.length;
      }
      console.log(JSON.stringify({ ...page, summaryPath: file, sha256 }));
      return data.issues.length ? 1 : 0;
    }
    if ((!values.assignment.length && !values.plan) || values.assignment.some(file => !file) || values.plan === '' || !values['output-dir']) {
      throw new Error('Expected --assignment or --plan, and --output-dir.');
    }
    const dir = path.resolve(values['output-dir']);
    if (fs.lstatSync(dir, { throwIfNoEntry: false })) throw new Error('OutputDir must be a new directory; existing summaries are never overwritten.');
    const summary = summarize(values.assignment, dir, values.plan);
    const json = writeSummary(dir, summary);
    const compact = limit || values.brief || values['all-non-passing'];
    if (compact) {
      const receipt = briefSummary(summary, dir, values['all-non-passing'], { limit });
      if (limit) receipt.sha256 = createHash('sha256').update(json).update(EOL).digest('hex');
      console.log(JSON.stringify(receipt));
    } else console.log(json);
    return summary.issues.length ? 1 : 0;
  } catch (err) {
    console.error(err.message);
    return 2;
  }
}
