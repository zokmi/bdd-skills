import { requireUniqueReceiptOptions } from './receipt-options.mjs';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { checkResourceIds, parseContractJson, readContract } from './parallel-contracts.mjs';
import { approvedPlan, assignment } from './parallel-validators.mjs';
import { captureApprovedRevision } from './approved-revision.mjs';
import { validateBatchScope } from './approved-batch.mjs';
import { repoRoot } from './git-changes.mjs';
import { checkScenarioIds, readDeclaredScenarioIds } from './module-index.mjs';
import { sha256File } from './mask-ledger.mjs';
import { pathKey } from './summary-evidence.mjs';
import { git } from './verification-git.mjs';
import { preflightNewOutput, reviewedIgnoreChecks, resolveNewOutput, writeNewFile } from './write-new-file.mjs';

export const approvedScenarioKey = s => JSON.stringify([pathKey(s.feature), s.id.toLowerCase()]);
const label = s => s.feature + '|' + s.id;

export function sameApprovedScenario(planned, actual, exact = false) {
  if (planned.kind !== actual.kind) return false;
  const samePath = planned.feature === actual.feature || (!exact && pathKey(planned.feature) === pathKey(actual.feature));
  const sameId = planned.id === actual.id || (!exact && planned.id.toLowerCase() === actual.id.toLowerCase());
  return samePath && sameId && isDeepStrictEqual(planned.assertions, actual.assertions);
}

// An assignment targets one checkout. Only duplicate scenario ownership spans linked worktrees.
export function approvedRepoKey(repo) {
  if (typeof repo !== 'string' || !path.isAbsolute(repo)) return null;
  // Native realpath resolves aliases while preserving distinct names in case-sensitive directories.
  try { return fs.realpathSync.native(repo); }
  catch (error) {
    // Inaccessible paths historically used their lexical key if the existence check also failed.
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || !fs.existsSync(repo)) return path.resolve(repo);
    throw error;
  }
}

export function matchesPlanReference(plan, actual, resolveKey = approvedRepoKey) {
  return actual.approvedPlan?.sha256 === plan.reference.sha256 &&
    resolveKey(actual.approvedPlan.path) === resolveKey(plan.reference.path);
}

export function matchesApprovedTarget(revision, target) {
  // Historical v1 plans only bound the scenario list and its assertions.
  return !revision || (target.head === revision.head && Array.isArray(target.dirtyPaths) &&
    Boolean(target.dirtyPaths.length) === (revision.dirtySha256 !== null));
}

function validate(validateSchema, value, description) {
  if (!validateSchema(value)) {
    const error = validateSchema.errors[0];
    throw new Error('Invalid ' + description + ': ' + (error.instancePath || '/') + ' ' + error.message);
  }
}

/** 依共用 Git 目錄辨識連結工作樹，單次核對只查每個工作樹一次。 */
export function checkoutFamilies() {
  const commonDirs = new Map();
  return repo => {
    if (!commonDirs.has(repo)) {
      const metadata = git(repo, ['rev-parse', '--git-common-dir'], [0, 128]);
      commonDirs.set(repo, metadata ? approvedRepoKey(path.resolve(repo, metadata.trimEnd())) : repo);
    }
    return commonDirs.get(repo);
  };
}

function validateScope(groups, commonDir) {
  const groupIds = new Set();
  const features = new Map(), checks = new Map();
  const resolved = new Map(), sharedPaths = new Set();
  function addOwner(owners, key, repo) {
    const previous = owners.get(key);
    if (previous === undefined) {
      owners.set(key, repo);
      return true;
    }
    if (previous === repo) return false;
    // Only shared scenario IDs need to resolve linked worktree families.
    const families = typeof previous === 'string' ? new Set([commonDir(previous)]) : previous;
    const family = commonDir(repo);
    if (families.has(family)) return false;
    families.add(family);
    owners.set(key, families);
    return true;
  }
  for (const group of groups) {
    const groupKey = group.groupId.toLowerCase();
    if (groupIds.has(groupKey)) throw new Error('Duplicate approved group: ' + group.groupId);
    groupIds.add(groupKey);
    let repo = resolved.get(group.repo);
    if (repo) sharedPaths.add(group.repo);
    else {
      repo = approvedRepoKey(group.repo);
      if (!repo) throw new Error('Expected absolute approved repo for group: ' + group.groupId);
      resolved.set(group.repo, repo);
    }
    let previousFeature, owners;
    for (const scenario of group.scenarios) {
      if (previousFeature !== scenario.feature) {
        if (path.win32.isAbsolute(scenario.feature) || /(^|[\\/])\.\.?([\\/]|$)|[\\:]/.test(scenario.feature) ||
            scenario.feature.includes('//')) {
          throw new Error('Expected a repo-relative feature path using forward slashes: ' + scenario.feature);
        }
        previousFeature = scenario.feature;
        const feature = pathKey(scenario.feature);
        owners = features.get(feature);
        if (!owners) features.set(feature, owners = new Map());
      }
      if (!addOwner(owners, scenario.id.toLowerCase(), repo)) {
        throw new Error('Duplicate approved scenario: ' + group.groupId + '/' + label(scenario));
      }
    }
    for (const check of group.engineeringChecks ?? []) {
      if (!addOwner(checks, check.id, repo)) {
        throw new Error('Duplicate approved engineering check: ' + group.groupId + '/' + check.id);
      }
    }
  }
  for (const name of sharedPaths) {
    if (approvedRepoKey(name) !== resolved.get(name)) throw new Error('Approved repo changed during validation: ' + name);
  }
}

/** 由已保存的原件讀取整輪計畫。 */
export function loadApprovedPlan(file) {
  return parseApprovedPlan(fs.readFileSync(file), file);
}

/** 讓尚未發布的選測候選與已保存的計畫共用相同的範圍、版本及雜湊核對。 */
export function parseApprovedPlan(bytes, file) {
  const plan = parseContractJson(bytes, file);
  validate(approvedPlan, plan, 'approved plan schema');
  const commonDir = checkoutFamilies();
  validateScope(plan.groups, commonDir);
  const batchEvidence = plan.scope === 'batch' ? validateBatchScope(plan, commonDir) : undefined;
  return { ...plan, batchEvidence, reference: { path: path.resolve(file), sha256: createHash('sha256').update(bytes).digest('hex') } };
}

function compareGroup(plan, group, actual, issues, resolveKey = approvedRepoKey) {
  if (actual.runId !== plan.runId) issues.push('Approved runId mismatch: ' + group.groupId);
  if (resolveKey(actual.target.repo) !== resolveKey(group.repo)) {
    issues.push('Approved repo mismatch: ' + group.groupId);
  }
  if (!matchesPlanReference(plan, actual, resolveKey)) issues.push('Approved plan reference mismatch: ' + group.groupId);
  if (!matchesApprovedTarget(group.revision, actual.target)) {
    issues.push('Assignment HEAD or dirty state differs from the approved revision for group ' + group.groupId);
  }
  if (!isDeepStrictEqual(group.engineeringChecks, actual.engineeringChecks)) {
    issues.push('Assigned engineering checks differ from the approved group: ' + group.groupId);
  }

  // Templates carry the approved rows directly. Serialized assignments normally
  // keep that order too, so allocate the keyed comparison only for a difference.
  const exact = plan.scope === 'batch';
  if (group.scenarios === actual.scenarios) return;
  let start = 0;
  while (start < group.scenarios.length && start < actual.scenarios.length &&
      sameApprovedScenario(group.scenarios[start], actual.scenarios[start], exact)) start++;
  if (start === group.scenarios.length && start === actual.scenarios.length) return;
  const remaining = new Map();
  for (let i = start; i < group.scenarios.length; i++) {
    const scenario = group.scenarios[i];
    remaining.set(approvedScenarioKey(scenario), scenario);
  }
  for (let i = start; i < actual.scenarios.length; i++) {
    const scenario = actual.scenarios[i];
    const key = approvedScenarioKey(scenario);
    const planned = remaining.get(key);
    if (!planned) issues.push('Unexpected or duplicate assigned scenario: ' + group.groupId + '/' + label(scenario));
    else if (!sameApprovedScenario(planned, scenario, exact)) {
      issues.push('Approved scenario path, ID, kind or assertions differ: ' + group.groupId + '/' + label(scenario));
    }
    remaining.delete(key);
  }
  for (const scenario of remaining.values()) issues.push('Missing approved scenario: ' + group.groupId + '/' + label(scenario));
}

export function compareApprovedPlan(plan, assignments, issues = []) {
  const resolvedPaths = new Map();
  function cachedPath(value) {
    if (!resolvedPaths.has(value)) resolvedPaths.set(value, approvedRepoKey(value));
    return resolvedPaths.get(value);
  }
  const resolveKey = assignments.length > 1 ? cachedPath : approvedRepoKey;
  let index = 0;
  while (index < assignments.length && index < plan.groups.length && assignments[index].groupId === plan.groups[index].groupId) {
    compareGroup(plan, plan.groups[index], assignments[index], issues, resolveKey);
    index++;
  }
  if (index < plan.groups.length || index < assignments.length) {
    const remaining = new Map();
    for (let i = index; i < plan.groups.length; i++) remaining.set(plan.groups[i].groupId, plan.groups[i]);
    for (; index < assignments.length; index++) {
      const actual = assignments[index];
      const group = remaining.get(actual.groupId);
      if (group) compareGroup(plan, group, actual, issues, resolveKey);
      else issues.push('Unexpected or duplicate assignment group: ' + actual.groupId);
      remaining.delete(actual.groupId);
    }
    for (const groupId of remaining.keys()) issues.push('Missing approved group: ' + groupId);
  }
  // A junction can move while other groups are checked. Revisit each original spelling.
  for (const [value, key] of resolvedPaths) {
    if (approvedRepoKey(value) !== key) issues.push('Approved path changed during comparison: ' + value);
  }
  return issues;
}

// Review and dispatch concern the live checkout. Historical summaries compare the recorded versions.
export function liveRevisionIssues(groups, assignments = [], checkFeatures = true, issues = []) {
  const snapshots = new Map();
  const featurePaths = new Map(), sources = new Map();
  for (const group of groups) {
    const repo = approvedRepoKey(group.repo);
    try {
      if (!snapshots.has(repo)) {
        try { snapshots.set(repo, captureApprovedRevision(group.repo)); }
        catch (error) { snapshots.set(repo, { error }); }
      }
      const current = snapshots.get(repo);
      if (current.error) throw current.error;
      if (current.head !== group.revision.head || current.dirtySha256 !== group.revision.dirtySha256) {
        issues.push('Candidate revision changed for group ' + group.groupId + ' (' + group.repo + '). Review the updated plan before dispatch.');
        continue;
      }
      if (!checkFeatures) continue;
      let previousFeature, available;
      for (const scenario of group.scenarios) {
        if (previousFeature !== scenario.feature) {
          const file = path.join(repo, scenario.feature);
          let physical = featurePaths.get(file);
          if (!physical) {
            physical = fs.realpathSync.native(file);
            const relative = path.relative(repo, physical);
            if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
              throw new Error('Approved Feature resolves outside its checkout: ' + scenario.feature);
            }
            featurePaths.set(file, physical);
          }
          let source = sources.get(physical);
          if (!source) {
            const stat = fs.statSync(physical, { bigint: true });
            if (!stat.isFile()) throw new Error('Approved Feature is not a regular file: ' + scenario.feature);
            const bytes = fs.readFileSync(physical);
            source = { stat, ids: readDeclaredScenarioIds(bytes),
              digest: (!stat.dev || !stat.ino) && createHash('sha256').update(bytes).digest('hex') };
            sources.set(physical, source);
          }
          available = source.ids;
          previousFeature = scenario.feature;
        }
        if (!available.has(scenario.id.toUpperCase())) checkScenarioIds(available, [scenario.id], scenario.feature);
      }
    } catch (error) {
      issues.push('Cannot confirm candidate revision for ' + group.groupId + ': ' + error.message);
    }
  }
  const worktreeRoots = new Map();
  const locations = assignments.map(({ groupId, target }) => {
    let workDir;
    try {
      if (path.isAbsolute(target.workDir)) workDir = fs.realpathSync.native(target.workDir);
    } catch { /* An inaccessible spelling cannot borrow another assignment's checkout. */ }
    const repo = target.repo === target.workDir ? workDir : approvedRepoKey(target.repo);
    if (workDir && workDir !== repo) worktreeRoots.set(workDir, null);
    return { groupId, repo, workDir };
  });
  // Sample ownership once per existing physical subdirectory in this stage.
  for (const dir of worktreeRoots.keys()) {
    try { worktreeRoots.set(dir, approvedRepoKey(repoRoot(dir))); } catch { /* No checkout here. */ }
  }
  for (const { groupId, repo, workDir } of locations) {
    if (!repo || !workDir || (repo !== workDir && repo !== worktreeRoots.get(workDir))) {
      issues.push('Assignment workDir differs from the approved checkout: ' + groupId);
    }
  }
  // A lexical name can move to another Feature while an earlier parsed source
  // still exists. Check each name and each distinct source before accepting it.
  for (const [file, physical] of featurePaths) {
    try { if (fs.realpathSync.native(file) === physical) continue; } catch { /* Removed during review. */ }
    issues.push('Approved Feature changed during review: ' + file);
  }
  for (const [physical, { stat, digest }] of sources) {
    try {
      const now = fs.statSync(physical, { bigint: true });
      if (stat.dev === now.dev && stat.ino === now.ino && stat.size === now.size && stat.mode === now.mode &&
          stat.mtimeNs === now.mtimeNs && stat.ctimeNs === now.ctimeNs &&
          (!digest || sha256File(physical).toLowerCase() === digest)) continue;
    } catch { /* Removed during review. */ }
    issues.push('Approved Feature changed during review: ' + physical);
  }
  return issues;
}

function readTemplate(plan, groups, file) {
  const template = parseContractJson(fs.readFileSync(file), file);
  if (!template || typeof template !== 'object' || Array.isArray(template)) throw new Error('Expected an assignment template object');
  if (['scenarios', 'approvedPlan', 'engineeringChecks'].some(key => Object.hasOwn(template, key))) {
    throw new Error('Omit scenarios, engineeringChecks and approvedPlan from the assignment template');
  }
  const group = groups.get(template.groupId);
  if (!group) throw new Error('Group absent from approved plan: ' + template.groupId);
  const result = { ...template, scenarios: group.scenarios,
    ...(group.engineeringChecks && { engineeringChecks: group.engineeringChecks }), approvedPlan: plan.reference };
  validate(assignment, result, 'assignment schema');
  checkResourceIds(result.resources);
  return result;
}

// A single template can depend on an approved group dispatched later. Check the
// available edges now; the complete preflight can see cycles across templates.
export function checkDependencies(groups, records, issues, order) {
  if (!records.some(record => record.dependsOn.length)) {
    if (order) order.push(records.map(record => record.groupId));
    return;
  }
  const remaining = new Map(records.map(record => [record.groupId, 0]));
  const dependents = new Map();
  for (const { groupId, dependsOn } of records) {
    for (const source of dependsOn.length > 1 ? new Set(dependsOn) : dependsOn) {
      if (!groups.has(source)) issues.push('Unknown dependency: ' + groupId + ' depends on ' + source);
      else if (remaining.has(source)) {
        remaining.set(groupId, remaining.get(groupId) + 1);
        if (!dependents.has(source)) dependents.set(source, []);
        dependents.get(source).push(groupId);
      }
    }
  }
  const ready = [];
  for (const [id, count] of remaining) if (count === 0) ready.push(id);
  let end = 0;
  for (let i = 0; i < ready.length; i++) {
    if (order && i === end) {
      end = ready.length;
      order.push(ready.slice(i, end));
    }
    const id = ready[i];
    remaining.delete(id);
    for (const child of dependents.get(id) ?? []) {
      const count = remaining.get(child) - 1;
      remaining.set(child, count);
      if (!count) ready.push(child);
    }
  }
  if (!remaining.size) return;
  // Follow unresolved prerequisites iteratively. A prefix may be blocked by,
  // but not itself part of, the loop.
  const next = new Map();
  for (const {groupId, dependsOn} of records) {
    if (!remaining.has(groupId)) continue;
    const dep = dependsOn.find(id => remaining.has(id));
    if (dep !== undefined) next.set(groupId, dep);
  }
  const seen = new Map();
  let id = remaining.keys().next().value;
  while (next.has(id) && !seen.has(id)) {
    seen.set(id, seen.size);
    id = next.get(id);
  }
  if (!seen.has(id)) {
    issues.push('Unresolved assignment dependencies: ' + remaining.size);
    return;
  }
  const loop = [...seen.keys()].slice(seen.get(id));
  const others = remaining.size - loop.length;
  issues.push('Assignment dependency cycle: ' + [...loop, id].join(' -> ') +
    (others ? ' (other blocked groups: ' + others + ')' : ''));
}

function generateAssignments(plan, files, complete, order) {
  const groups = new Map(plan.groups.map(group => [group.groupId, group]));
  const records = files.map(file => readTemplate(plan, groups, file));
  const issues = complete ? compareApprovedPlan(plan, records) : [];
  const group = !complete && groups.get(records[0].groupId);
  if (!complete) compareGroup(plan, group, records[0], issues);
  checkDependencies(groups, records, issues, order);
  if (!issues.length) {
    if (complete) liveRevisionIssues(plan.groups, [], false, issues);
    else liveRevisionIssues(plan.scope === 'batch' ? plan.groups : [group], records, true, issues);
  }
  if (issues.length) throw new Error(issues.join('\n'));
  return records;
}

export function checkPlanBeforePublication(plan) {
  for (const source of [plan.reference, ...(plan.selections ?? [])]) {
    if (sha256File(source.path).toLowerCase() !== source.sha256) {
      throw new Error('Approved plan or batch selection changed before publication: ' + source.path);
    }
  }
}


function publishAssignments(plan, manifest, outputDir, relativeAssignments, withOrder) {
  const templates = parseContractJson(fs.readFileSync(manifest), manifest);
  if (!Array.isArray(templates) || !templates.length || templates.some(file => typeof file !== 'string' || !file.trim())) {
    throw new Error('Expected a nonempty JSON array of template file paths');
  }
  const files = templates.map(file => path.resolve(path.dirname(manifest), file));
  if (new Set(files).size !== files.length) throw new Error('Unexpected or duplicate assignment group: repeated template file');
  const order = withOrder ? [] : null;
  const records = generateAssignments(plan, files, true, order);
  const destination = path.resolve(outputDir);
  const groupsDir = path.join(destination, 'groups');
  // Reserve a new parent first. POSIX rename alone may replace an existing empty directory.
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.mkdirSync(destination, { mode: 0o700 });
  let staged;
  try {
    const root = fs.realpathSync.native(destination);
    const checkedParents = new Set([groupsDir]);
    const paths = records.map(({ outputDir: groupDir, attempt }) => {
      const resolved = path.resolve(groupDir);
      const parent = path.dirname(resolved);
      if (!checkedParents.has(parent) && path.basename(parent) === 'groups' && approvedRepoKey(path.dirname(parent)) === root) {
        checkedParents.add(parent);
      }
      if (!path.isAbsolute(groupDir) || !checkedParents.has(parent)) {
        throw new Error('Each template outputDir must be a direct child of ' + groupsDir);
      }
      return path.join(path.basename(resolved), 'coordination', 'attempt-' + attempt, 'assignment.json');
    });
    const repos = new Set(plan.groups.map(group => approvedRepoKey(group.repo)));
    const finalNames = paths.map(file => path.join('groups', file));
    const checkVisibility = () => {
      for (const { repo, ignored } of reviewedIgnoreChecks(repos, root, finalNames)) {
        if (ignored.includes(false)) throw new Error('--output-dir would publish assignments visible in the reviewed checkout: ' + repo);
      }
    };
    checkVisibility();
    staged = fs.mkdtempSync(path.join(destination, '.bdd-staging-'));
    for (const [index, file] of paths.entries()) {
      // Exclusive mkdir also detects group directory aliases on the actual filesystem.
      fs.mkdirSync(path.join(staged, file.split(path.sep)[0]));
      const target = path.join(staged, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, JSON.stringify(records[index], null, 2) + '\n', { flag: 'wx' });
    }
    // Git may omit working-tree edits to assume-unchanged files. Read approved IDs after staging.
    const issues = liveRevisionIssues(plan.groups, records);
    if (issues.length) throw new Error(issues.join('\n'));
    checkVisibility();
    checkPlanBeforePublication(plan);
    fs.renameSync(staged, groupsDir);
    const receipt = { runId: plan.runId, approvedPlan: plan.reference };
    if (order) {
      receipt.dispatchOrder = order;
      receipt.groupIds = records.map(record => record.groupId);
    }
    if (relativeAssignments) return { ...receipt, groupsDir, assignmentPaths: paths };
    return { ...receipt, assignments: paths.map(file => path.join(groupsDir, file)) };
  } catch (error) {
    if (staged) fs.rmSync(staged, { recursive: true, force: true, maxRetries: 3 });
    fs.rmdirSync(destination);
    throw error;
  }
}

function markdownCell(value) {
  return value.replace(/[&<>|\\`*_\[\]~!]|\r\n?|\n/g, c =>
    c[0] === '\r' || c === '\n' ? '<br>' : '&#' + c.codePointAt(0) + ';');
}

function report(plan, output) {
  let scenarioCount = 0, assertionCount = 0, engineeringCheckCount = 0;
  const rows = [
    '核准清單 SHA-256 `' + plan.reference.sha256 + '`', '',
    '選測範圍：' + (plan.scope === 'batch' ? '回饋批次' : '非回饋批次'), '',
    ...(plan.batchEvidence ?? []).map(s => '- 本批 issue #' + s.issue + '，基準 `' + s.base +
      '`，選測結果 ' + markdownCell(s.path) + '，SHA-256 `' + s.sha256 + '`'),
    ...plan.groups.map(g => '- ' + markdownCell(g.groupId) + '（' + markdownCell(g.repo) + '） ' +
      '受審 commit `' + g.revision.head + '`，' +
      (g.revision.dirtySha256 === null ? '工作區乾淨' : '未提交內容 SHA-256 `' + g.revision.dirtySha256 + '`')),
    '',
    '| 組別 | 需求／驗收條件 | 情境編號與路徑 | 前置條件與實際觸發方式 | 預期結果 | 驗證手段與理由 | 預計證據 |',
    '|---|---|---|---|---|---|---|',
  ];
  for (const group of plan.groups) {
    const groupCell = markdownCell(group.groupId);
    let previousFeature, featureCell;
    scenarioCount += group.scenarios.length;
    for (const s of group.scenarios) {
      if (s.feature !== previousFeature) {
        previousFeature = s.feature;
        featureCell = markdownCell(s.feature);
      }
      const scenarioCell = markdownCell(s.id) + ' ' + featureCell;
      assertionCount += s.assertions.length;
      for (const a of s.assertions) {
        const details = [a.action, a.expected, a.method, a.evidence].map(markdownCell).join(' | ');
        rows.push('| ' + groupCell + ' | ' + markdownCell(a.requirement) + ' | ' + scenarioCell + ' | ' + details + ' |');
      }
    }
    for (const check of group.engineeringChecks ?? []) {
      engineeringCheckCount++;
      const cells = [check.id, '不適用（工程驗證） ' + check.path, check.action, check.expected, '工程檢查', check.evidence];
      rows.push('| ' + groupCell + ' | ' + cells.map(markdownCell).join(' | ') + ' |');
    }
  }
  const markdown = rows.join('\n');
  if (!output) {
    checkPlanBeforePublication(plan);
    console.log(markdown);
    return;
  }
  const { file: reportPath, staged } = resolveNewOutput(plan.groups.map(group => group.repo), output, '--output');
  checkPlanBeforePublication(plan);
  writeNewFile(reportPath, markdown + '\n', 0o600, staged);
  console.log(JSON.stringify({ runId: plan.runId, scope: plan.scope, approvedPlan: plan.reference, reportPath,
    groupCount: plan.groups.length, scenarioCount, assertionCount, engineeringCheckCount }));
}

function dispatchReady(records, values) {
  const completed = new Set(values['completed-group']);
  const active = new Set(values['active-group']);
  const ids = new Set(records.map(record => record.groupId));
  for (const id of completed) {
    if (!ids.has(id) || active.has(id)) throw new Error('Unknown or conflicting completed group');
  }
  for (const id of active) if (!ids.has(id)) throw new Error('Unknown active group');
  const readyGroups = [];
  const waiting = values['show-waiting'] ? [] : null;
  let waitingCount = 0;
  for (const { groupId, dependsOn } of records) {
    const ready = dependsOn.every(id => completed.has(id));
    if (completed.has(groupId) || active.has(groupId)) {
      if (!ready) throw new Error('Unmet dependency for ' + groupId);
    } else if (ready) readyGroups.push(groupId);
    else {
      waitingCount++;
      if (waiting) {
        const running = [], pending = [];
        for (const id of new Set(dependsOn)) {
          if (!completed.has(id)) (active.has(id) ? running : pending).push(id);
        }
        waiting.push({ groupId, running, pending });
      }
    }
  }
  return { readyGroups, waitingCount, ...(waiting && { waiting }) };
}

export function parallelPlan(args) {
  try {
    const { values, tokens } = parseArgs({ args, tokens: true, options: {
      plan: { type: 'string' }, revision: { type: 'string' }, template: { type: 'string' }, report: { type: 'boolean' },
      templates: { type: 'string' }, 'output-dir': { type: 'string' }, assignment: { type: 'string', multiple: true }, output: { type: 'string' },
      'show-waiting': { type: 'boolean' }, 'ready-only': { type: 'boolean' }, 'completed-group': { type: 'string', multiple: true },
      'active-group': { type: 'string', multiple: true },
      'dispatch-order': { type: 'boolean' }, brief: { type: 'boolean' }, 'relative-assignments': { type: 'boolean' },
    } });
    requireUniqueReceiptOptions(tokens, ["plan","revision","template","templates","output","output-dir"]);
    if (values.revision !== undefined) {
      if (!values.revision || Object.keys(values).length !== 1) throw new Error('Use --revision <checkout root> on its own.');
      console.log(JSON.stringify(captureApprovedRevision(path.resolve(values.revision))));
      return 0;
    }
    if (!values.plan || [values.template, values.templates, values.report, values.assignment].filter(Boolean).length !== 1) {
      throw new Error('Expected --plan and one of --template, --templates, --report, or --assignment.');
    }
    if (values['show-waiting'] && !values['ready-only']) throw new Error('--show-waiting requires --ready-only');
    if ((values['completed-group'] || values['active-group']) && !values['ready-only']) throw new Error('Group states require --ready-only');
    if (values['ready-only'] && (!values.assignment || values['dispatch-order'])) throw new Error('--ready-only requires --assignment without --dispatch-order');
    if (values['dispatch-order'] && !values.assignment && !values.templates) throw new Error('--dispatch-order requires --assignment or --templates');
    if (values.brief && !values.assignment) throw new Error('--brief requires --assignment.');
    if (values['relative-assignments'] && !values.templates) throw new Error('--relative-assignments requires --templates.');
    if (values.output !== undefined && (!values.output || !(values.template || values.report))) {
      throw new Error('--output requires --template or --report and a new file path');
    }
    if ((values['output-dir'] !== undefined || values.templates) && (!values.templates || !values['output-dir'])) {
      throw new Error('--templates requires --output-dir and a new directory path');
    }
    const plan = loadApprovedPlan(values.plan);
    if (plan.contractVersion === 1) {
      throw new Error('Historical plan v1 lacks a reviewed candidate revision. Capture --revision and submit a v3 plan for review.');
    }
    if (plan.contractVersion === 2) {
      throw new Error('Historical plan v2 does not bind the batch selection. Submit a v3 plan with an explicit scope before dispatch.');
    }
    if (values.template) {
      let repos;
      if (values.output) {
        // Publishing one group must not dirty another group's checkout. An offline
        // non-batch group can still be dispatched separately when it becomes available.
        repos = [...new Set(plan.groups.map(group => group.repo))].filter(repo => fs.existsSync(repo));
        preflightNewOutput(repos, values.output, '--output');
      }
      const [record] = generateAssignments(plan, [values.template], false);
      const json = JSON.stringify(record, null, 2);
      const destination = repos && resolveNewOutput(repos, values.output, '--output');
      checkPlanBeforePublication(plan);
      if (destination) writeNewFile(destination.file, json + '\n', 0o600, destination.staged);
      else console.log(json);
    } else if (values.templates) {
      console.log(JSON.stringify(publishAssignments(plan, values.templates, values['output-dir'], values['relative-assignments'], values['dispatch-order'])));
    } else if (values.report) {
      if (values.output) preflightNewOutput(plan.groups.map(group => group.repo), values.output, '--output');
      const issues = liveRevisionIssues(plan.groups);
      if (issues.length) throw new Error(issues.join('\n'));
      report(plan, values.output);
    } else {
      const records = values.assignment.map(file => readContract(file, 'assignment'));
      const issues = values.brief ? {
        length: 0,
        push(issue) { if (!this.length) this.firstIssue = issue; this.length++; },
      } : [];
      compareApprovedPlan(plan, records, issues);
      const order = values['dispatch-order'] ? [] : null;
      checkDependencies(new Set(plan.groups.map(group => group.groupId)), records, issues, order);
      liveRevisionIssues(plan.groups, records, true, issues);
      checkPlanBeforePublication(plan);
      const details = values.brief ? { issueCount: issues.length, firstIssue: issues.firstIssue } : { issues };
      if (values['ready-only'] && !issues.length) Object.assign(details, dispatchReady(records, values));
      if (order && !issues.length) details.dispatchOrder = order;
      console.log(JSON.stringify({ runId: plan.runId, approvedPlan: plan.reference, ...details }));
      if (issues.length) return 1;
    }
    return 0;
  } catch (error) {
    console.error(error.message);
    return 2;
  }
}
