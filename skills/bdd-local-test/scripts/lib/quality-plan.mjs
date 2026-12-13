import { requireUniqueReceiptOptions } from './receipt-options.mjs';
import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { captureApprovedRevision } from './approved-revision.mjs';
import { validateEngineeringChecks } from './engineering-checks.mjs';
import { readGitBlobs } from './git-blobs.mjs';
import { groupUnmatched } from './group-unmatched.mjs';
import { addGitPaths, changedPaths, commit, hasCollationTies, repoRoot, worktreePaths } from './git-changes.mjs';
import { lint } from './module-lint.mjs';
import { moduleIndex, findImpact, findUnmatched, featureText, parseFeature, reviewableScenarios, hasMatchingScenarioTags, scenarioIdTag, sourcePath } from './module-index.mjs';
import { git, probeCheckoutMetadata, treeEntriesAt } from './verification-git.mjs';
import { previousWorktreeChanges } from './worktree-snapshot.mjs';
import { preflightNewOutput, resolveNewOutput, writeNewFile } from './write-new-file.mjs';

const string = { type: 'string' };
const boolean = { type: 'boolean' };
const sha256Of = content => createHash('sha256').update(content).digest('hex');

function savePlan({ file, staged }, plan) {
  const content = Buffer.from(JSON.stringify(plan, null, 2) + '\n', 'utf8');
  writeNewFile(file, content, 0o600, staged);
  return sha256Of(content);
}

function compactRow(row) {
  if (!row.tags || row.unattached) return row;
  const { ids, methods, ...rest } = row;
  return rest;
}

function compactStoredRow(row) {
  // Older or externally produced previews may carry fields that their tags cannot reconstruct.
  return row && !row.unattached && hasMatchingScenarioTags(row) ? compactRow(row) : row;
}

function compactFeature({ reason, scenarios, unindexedScenarios, ...feature }, reduceRow, inheritedReason) {
  const rows = list => Array.isArray(list) ? list.map(reduceRow) : list;
  return { ...feature, scenarios: rows(scenarios),
    ...(unindexedScenarios !== undefined && { unindexedScenarios: rows(unindexedScenarios) }),
    ...(reason !== inheritedReason && { reason }) };
}

function compactPlan(plan) {
  return { ...plan, selected: plan.selected.map(f => compactFeature(f, compactRow, plan.reason)) };
}

function previewFeaturePaths(selected, section = 'features') {
  const paths = section === 'features' ? { features: [], requiresFullFeature: [] } : { requiresFullFeature: [] };
  for (const row of selected) {
    if (typeof row?.feature !== 'string' || !row.feature.trim() ||
        (row.requiresFullFeature !== undefined && typeof row.requiresFullFeature !== 'boolean')) {
      throw new Error('無效的選測預覽檔：Feature 路徑或 requiresFullFeature 標記無效');
    }
    paths.features?.push(row.feature);
    if (row.requiresFullFeature) paths.requiresFullFeature.push(row.feature);
  }
  return paths;
}

function preview(plan, output, brief) {
  const sha256 = savePlan(output, plan);
  const { head, level, bddStatus, reason, staticPassed, selected } = plan;
  let indexedScenarios = 0, fullCount = 0;
  const paths = brief ? null : { features: [], requiresFullFeature: [] };
  for (const row of selected) {
    indexedScenarios += row.scenarios.length;
    paths?.features.push(row.feature);
    if (row.requiresFullFeature) {
      fullCount++;
      paths?.requiresFullFeature.push(row.feature);
    }
  }
  return {
    previewPath: output.file, sha256, head, level, bddStatus, reason, staticPassed,
    counts: {
      paths: plan.paths.length, features: selected.length,
      indexedScenarios,
      engineeringChecks: plan.engineeringChecks?.length ?? 0, lint: plan.lint.length,
      blockers: plan.blockers?.length ?? 0, unmatched: plan.unmatched.length,
      ...(brief && { requiresFullFeature: fullCount }),
    },
    ...paths,
  };
}

function previewScenarioFilters(v, tokens) {
  if (!v.scenario) return;
  const invalid = '--scenario <ID> 須搭配 --feature <路徑>，多檔時每個 --feature 後須指定至少一個 --scenario';
  if (!v.feature || v.scenario.some(id => !id.trim())) throw new Error(invalid);
  // A single path has always accepted options in either order.
  if (v.feature.length === 1) return [new Set(v.scenario)];
  const groups = [];
  for (const { name, value } of tokens) {
    if (name === 'feature') groups.push(new Set());
    if (name !== 'scenario') continue;
    if (!groups.length) throw new Error(invalid);
    groups.at(-1).add(value);
  }
  if (groups.some(ids => !ids.size)) throw new Error(invalid);
  return groups;
}

function selectPreviewScenarios(feature, queries, compact) {
  if (!Array.isArray(feature.scenarios) || (feature.unindexedScenarios !== undefined && !Array.isArray(feature.unindexedScenarios))) {
    throw new Error('無效的選測預覽檔：Feature 情境清單須為陣列');
  }
  // Route each row to all matching queries in one pass, even for repeated paths.
  const byId = new Map();
  for (const query of queries) {
    query.result = { ...feature, scenarios: [], ...(feature.unindexedScenarios && { unindexedScenarios: [] }) };
    for (const id of query.missing) {
      if (!byId.has(id)) byId.set(id, []);
      byId.get(id).push(query);
    }
  }
  const invalid = '無效的選測預覽檔：情境列須有字串陣列 ids 或可還原的 tags';
  const collect = (row, key) => {
    const rowIds = row?.ids;
    // Unattached markers reserve their explicitly recorded IDs; tags on them do not describe a heading.
    if (row?.unattached && rowIds === undefined) return;
    const values = rowIds ?? row?.tags;
    if (rowIds === null || !Array.isArray(values)) throw new Error(invalid);
    let projected;
    for (const value of values) {
      if (typeof value !== 'string') throw new Error(invalid);
      if (rowIds === undefined && !scenarioIdTag.test(value)) continue;
      const id = rowIds === undefined ? value.slice(1) : value;
      const targets = byId.get(id);
      if (!targets) continue;
      projected ??= compact ? compactStoredRow(row) : row;
      for (const query of targets) {
        query.missing.delete(id);
        const rows = query.result[key];
        // A row can carry multiple requested IDs or repeat the same tag.
        if (rows.at(-1) !== projected) rows.push(projected);
      }
    }
  };
  for (const row of feature.scenarios) collect(row, 'scenarios');
  for (const row of feature.unindexedScenarios ?? []) collect(row, 'unindexedScenarios');
  for (const { missing } of queries) {
    if (missing.size) throw new Error('預覽 Feature 找不到情境編號：' + feature.feature + '／' + [...missing].join('、'));
  }
}

function previewFeatures(selected, paths, compact, filters) {
  // Whole-feature reads share a single result per path without per-group lists.
  const pending = filters ? new Map() : new Set(paths);
  const found = filters ? null : new Map();
  const ordered = filters?.map((missing, i) => {
    const name = paths[i], query = { missing };
    if (!pending.has(name)) pending.set(name, []);
    pending.get(name).push(query);
    return query;
  });
  for (const row of selected) {
    if (typeof row?.feature !== 'string' || !row.feature.trim()) {
      throw new Error('無效的選測預覽檔：Feature 路徑無效');
    }
    const queries = filters && pending.get(row.feature);
    if (!pending.delete(row.feature)) continue;
    if (queries) selectPreviewScenarios(row, queries, compact);
    else found.set(row.feature, compact ? compactFeature(row, compactStoredRow) : row);
    if (!pending.size) break;
  }
  if (pending.size) throw new Error('計畫未選入指定 Feature：' + pending.keys().next().value);
  if (ordered) return ordered.length === 1 ? ordered[0].result : ordered.map(query => query.result);
  return paths.length === 1 ? found.get(paths[0]) : paths.map(name => found.get(name));
}

function readPreview(v, tokens) {
  const allowed = ['read-preview', 'sha256', 'feature', 'scenario', 'section', 'check', 'compact', 'group-unmatched'];
  const sections = new Set(v.section);
  const filters = previewScenarioFilters(v, tokens);
  if (v.check && (!sections.has('engineering-checks') || sections.has('engineering') || v.check.some(id => !id.trim()))) {
    throw new Error('--check <ID> 須搭配 --section engineering-checks');
  }
  const diagnosticSections = ['lint', 'blockers', 'unmatched'];
  if (v.compact && !v.feature) throw new Error('--read-preview 的 --compact 須搭配 --feature');
  if (!v['read-preview']?.trim() || !/^[a-f\d]{64}$/i.test(v.sha256 ?? '') ||
      v.feature?.some(name => !name.trim()) || (sections.size && v.feature && (sections.has('engineering') ||
        sections.has('features') || sections.has('requires-full-feature'))) ||
      [...sections].some(section => !['engineering', 'engineering-checks', 'features', 'requires-full-feature', 'paths', 'mappings', 'counts', ...diagnosticSections].includes(section)) ||
      Object.keys(v).some(key => !allowed.includes(key))) {
    throw new Error('請單獨使用 --read-preview <檔案> --sha256 <回執雜湊>，可重複指定 --feature <路徑> 或 --section engineering、engineering-checks、features、requires-full-feature、paths、mappings、counts、lint、blockers、unmatched');
  }
  const bytes = fs.readFileSync(v['read-preview']);
  if (sha256Of(bytes) !== v.sha256.toLowerCase()) throw new Error('預覽檔 SHA-256 與回執不同');
  const plan = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!Array.isArray(plan?.selected) || !Array.isArray(plan.lint) || !Array.isArray(plan.unmatched) || typeof plan.staticPassed !== 'boolean' ||
      (plan.blockers !== undefined && !Array.isArray(plan.blockers)) ||
      !['BLOCKED', 'SKIPPED', 'PENDING'].includes(plan.bddStatus)) throw new Error('無效的選測預覽檔');
  const details = {};
  if (sections.has('counts')) {
    let indexedScenarios = 0, unindexedScenarios = 0, requiresFullFeature = 0;
    for (const row of plan.selected) {
      if (!Array.isArray(row?.scenarios) ||
          (row.unindexedScenarios !== undefined && !Array.isArray(row.unindexedScenarios)) ||
          (row.requiresFullFeature !== undefined && typeof row.requiresFullFeature !== 'boolean')) {
        throw new Error('無效的選測預覽檔：情境計數來源');
      }
      indexedScenarios += row.scenarios.length;
      unindexedScenarios += row.unindexedScenarios?.length ?? 0;
      if (row.requiresFullFeature) requiresFullFeature++;
    }
    for (const key of ['paths', 'engineeringChecks']) {
      if (plan[key] !== undefined && !Array.isArray(plan[key])) throw new Error('預覽檔計數來源須為陣列：' + key);
    }
    details.counts = { features: plan.selected.length, indexedScenarios, unindexedScenarios, requiresFullFeature,
      engineeringChecks: plan.engineeringChecks?.length ?? 0, paths: plan.paths?.length,
      lint: plan.lint.length, blockers: plan.blockers?.length ?? 0, unmatched: plan.unmatched.length };
  }
  if (v.feature) {
    const selected = previewFeatures(plan.selected, v.feature, v.compact, filters);
    if (!sections.size) return selected;
    details.selected = v.feature.length === 1 ? [selected] : selected;
  }
  const { bddStatus, staticPassed, lint, unmatched, blockers = [] } = plan;
  if (sections.has('features') || sections.has('requires-full-feature')) {
    Object.assign(details, previewFeaturePaths(plan.selected, sections.has('features') ? 'features' : 'requires-full-feature'));
    sections.delete('features');
    sections.delete('requires-full-feature');
    if (!sections.size) return details;
  }
  Object.assign(details, { bddStatus, staticPassed });
  if (sections.has('paths')) {
    if (!Array.isArray(plan.paths) || !plan.paths.every(file => typeof file === 'string' && file.length > 0)) {
      throw new Error('無效的選測預覽檔：paths 須為檔案路徑陣列');
    }
    details.paths = plan.paths;
  }
  if (sections.has('mappings')) {
    const { batchMappings = [], scenarioImpact = [] } = plan;
    if (!Array.isArray(batchMappings) || !Array.isArray(scenarioImpact)) throw new Error('無效的選測預覽檔：來源映射須為陣列');
    Object.assign(details, { batchMappings, scenarioImpact });
  }
  if (sections.has('engineering') || sections.has('engineering-checks')) {
    let { engineeringChecks = [] } = plan;
    if (!Array.isArray(engineeringChecks)) throw new Error('無效的選測預覽檔：engineeringChecks 須為陣列');
    if (v.check) {
      const requested = new Set(v.check), missing = new Set(requested);
      engineeringChecks = engineeringChecks.filter(row => {
        if (!requested.has(row?.id)) return false;
        missing.delete(row.id);
        return true;
      });
      if (missing.size) throw new Error('預覽檔找不到工程檢查：' + missing.values().next().value);
    }
    details.engineeringChecks = engineeringChecks;
  }
  if (!details.counts && (sections.has('engineering-checks') || diagnosticSections.some(key => sections.has(key)))) {
    details.counts = { lint: lint.length, unmatched: unmatched.length, blockers: blockers.length };
  }
  const allDiagnostics = !sections.size || sections.has('engineering');
  if (allDiagnostics || sections.has('lint')) details.lint = lint;
  if (allDiagnostics || sections.has('blockers')) details.blockers = blockers;
  if (allDiagnostics || sections.has('unmatched')) Object.assign(details, v['group-unmatched'] ? groupUnmatched(unmatched) : { unmatched });
  return details;
}

export function qualityPlan(args) {
  const { values: v, tokens } = parseArgs({ args, tokens: true, options: {
    repo: string, base: string, 'previous-verification': string, 'review-risk': string, 'issue-scope': string,
    output: string, 'run-id': string, 'engineering-checks': string, compact: boolean, 'preview-output': string, brief: boolean,
    'read-preview': string, sha256: string, feature: { type: 'string', multiple: true }, section: { type: 'string', multiple: true }, check: { type: 'string', multiple: true }, 'group-unmatched': boolean,
    scenario: { type: 'string', multiple: true },
    'review-reason': string, 'static-passed': boolean, 'impact-complete': boolean, issue: string, full: boolean,
    'impact-scenario': { type: 'string', multiple: true }, 'batch-path': { type: 'string', multiple: true },
  } });
  requireUniqueReceiptOptions(tokens, ["read-preview","sha256"]);
  const previewFile = v['preview-output'];
  if (v['group-unmatched'] && (!v['read-preview'] || (v.feature && !v.section) || (v.section && !v.section.some(section => section === 'engineering' || section === 'unmatched')))) {
    throw new Error('--group-unmatched 須搭配 --read-preview 的診斷查詢或 --section engineering／unmatched');
  }
  if (v.brief && previewFile === undefined) throw new Error('--brief 須搭配 --preview-output');
  if (v['read-preview'] !== undefined || v.sha256 !== undefined || v.feature !== undefined || v.scenario !== undefined || v.section !== undefined || v.check !== undefined) {
    console.log(JSON.stringify(readPreview(v, tokens)));
    return 0;
  }
  v.repo ??= '.';
  const batchOutput = v.output !== undefined || v['run-id'] !== undefined;
  if ((v.compact && previewFile !== undefined) || (batchOutput && (v.compact || previewFile !== undefined))) {
    throw new Error('--compact、--preview-output 與批次 --output/--run-id 須分開使用');
  }
  if (!batchOutput) {
    const context = planContext(v);
    if (previewFile !== undefined) preflightNewOutput([context.repo], previewFile, '--preview-output');
    const plan = selectPlan(v, context);
    let result = plan;
    if (v.compact) result = compactPlan(plan);
    if (previewFile !== undefined) result = preview(plan, resolveNewOutput([context.repo], previewFile, '--preview-output'), v.brief);
    console.log(JSON.stringify(result));
    return 0;
  }
  if (!v.output?.trim() || !v['run-id']?.trim() || !v.issue || (v['issue-scope'] ?? 'batch') !== 'batch') {
    throw new Error('批次選測存檔須搭配 --issue、--run-id 與 --output');
  }
  const options = planOptions(v);
  // The approval captures HEAD itself. Only a separate base needs to be
  // resolved alongside the checkout root.
  const checkout = v.base && v.base !== 'HEAD' ? probeCheckoutMetadata(v.repo, undefined, v.base) : null;
  const repo = fs.realpathSync.native(checkout?.root ?? repoRoot(v.repo));
  preflightNewOutput([repo], v.output, '--output');
  const revision = captureApprovedRevision(repo);
  const pinnedBase = checkout?.head === revision.head ? checkout.base : undefined;
  const plan = selectPlan(v, { ...options, repo, head: revision.head, pinnedBase }, revision);
  if (plan.bddStatus !== 'PENDING') {
    throw new Error('無法建立派工選測檔：' + plan.bddStatus + ' ' + [...(plan.blockers ?? []), ...plan.lint.map(p => p.message)].join('；'));
  }
  for (const feature of plan.selected.filter(f => f.requiresFullFeature)) {
    if (feature.unterminatedDocString || !feature.unindexedScenarios?.length ||
        feature.unindexedScenarios.some(row => row.unattached || row.ids.length !== 1)) {
      throw new Error('請先確認可派工的完整情境編號：' + feature.feature);
    }
    feature.scenarios = reviewableScenarios(feature);
  }
  const after = captureApprovedRevision(repo);
  if (revision.head !== after.head || revision.dirtySha256 !== after.dirtySha256) {
    throw new Error('建立選測檔期間候選版本已變更，請重新選測');
  }
  const output = resolveNewOutput([repo], v.output, '--output');
  const sha256 = savePlan(output, { ...plan, repo, runId: v['run-id'], revision });
  console.log(JSON.stringify({ path: output.file, sha256 }));
  return 0;
}

function* impactRows(features) {
  for (const feature of features) {
    yield* feature.scenarios;
    for (const row of feature.unindexedScenarios ?? []) if (!row.unattached) yield row;
  }
}

// Git reports repo-relative paths with forward slashes. Deduplicate equivalent mappings
// before deciding which modules and scenario rows to examine.
function impactEntries(entries, changed) {
  return new Set(entries?.map(entry => {
    const separator = entry.lastIndexOf('=');
    return separator < 0 ? entry : sourcePath(entry.slice(0, separator), changed) + entry.slice(separator);
  }));
}

function mappingOwner(scopes, entries) {
  // Small requests can stop at the first matching scenario without building an index.
  if (entries.size < 16) return (file, id) => scopes.find(s => s.files.includes(file) &&
    s.features.some(f => f.scenarios.some(row => row.ids.includes(id)) || f.unindexedScenarios?.some(row => !row.unattached && row.ids.includes(id))));

  const byPath = new Map();
  const requestedIds = new Set();
  for (const entry of entries) {
    const separator = entry.lastIndexOf('=');
    const file = entry.slice(0, separator);
    requestedIds.add(entry.slice(separator + 1));
    if (!byPath.has(file)) byPath.set(file, []);
  }
  for (const scope of scopes) {
    for (const file of scope.files) byPath.get(file)?.push(scope);
  }
  return (file, id) => byPath.get(file)?.find(scope => {
    if (!scope.ids) {
      scope.ids = new Set();
      scope.rows = impactRows(scope.features);
    }
    // Resume where the last lookup stopped; a hit near the start need not index the tail.
    while (!scope.ids.has(id)) {
      const row = scope.rows.next();
      if (row.done) return false;
      for (const scenarioId of row.value.ids) {
        if (requestedIds.has(scenarioId)) scope.ids.add(scenarioId);
      }
    }
    return true;
  });
}

function scenarioImpact(entries, affectedModules, index, paths) {
  if (!entries?.length) return [];
  const byName = new Map(index.modules.map(m => [m.name, m]));
  const scopes = affectedModules.map(({ name, files }) => {
    const features = byName.get(name).features();
    return { module: name, files, features, mappings: [] };
  });
  const changed = new Set(paths);
  const unique = impactEntries(entries, changed);
  const ownerOf = mappingOwner(scopes, unique);
  for (const entry of unique) {
    const separator = entry.lastIndexOf('=');
    const file = entry.slice(0, separator);
    const id = entry.slice(separator + 1);
    const owner = ownerOf(file, id);
    if (separator < 1 || !owner) {
      throw new Error('--impact-scenario 需要實際異動路徑與該路徑對應模組內的情境編號：' + entry);
    }
    owner.mappings.push({ path: file, id });
  }
  return scopes.map(({ module, files, features, mappings }) => {
    mappings.sort((a, b) => a.path.localeCompare(b.path) || a.id.localeCompare(b.id));
    const mappedPaths = new Set(mappings.map(row => row.path));
    const unmappedPaths = files.filter(file => !mappedPaths.has(file));
    const changedFeatures = [], incompleteFeatures = [];
    for (const feature of features) {
      if (changed.has(feature.feature)) changedFeatures.push(feature.feature);
      if (feature.requiresFullFeature) incompleteFeatures.push(feature.feature);
    }
    let reason = '所有受影響來源已有情境映射，保留映射情境、@core、@P0 與本單情境';
    let selection = 'mapped';
    if (unmappedPaths.length || changedFeatures.length || incompleteFeatures.length) {
      selection = 'module';
      reason = '變更來源未完整映射、情境文件有異動或索引不完整，保留整個模組；不完整的 Feature 依全文派工';
    }
    return { module, selection, reason, mappings, unmappedPaths, changedFeatures, incompleteFeatures };
  });
}

const isDocumentation = p => /^(README\.md|docs\/[\p{L}\p{M}\p{N}\p{Pc}/.-]+\.md)$/u.test(p);

function batchChangedPaths(repo, base, head, revision) {
  const paths = (args, result = new Set()) => addGitPaths(result, git(repo, args));
  const diff = ['diff', '--no-renames', '--name-only', '-z'];
  if (revision?.dirtySha256 === null && revision.head === head) {
    // Compare the approved commits so a transient working edit cannot alter selection.
    if (base === head) return [];
    return [...paths([...diff, base, head, '--'])].sort((a, b) => a.localeCompare(b));
  }
  // At HEAD the staged intersection is just the full set of staged paths.
  if (base === head) return changedPaths(repo, base, head);
  const fromBase = git(repo, [...diff, base, '--']);
  const collect = status => {
    const changed = addGitPaths(new Set(), fromBase);
    const staged = status?.tracked ?? paths([...diff, '--cached', head, '--']);
    let differsFromBase;
    for (const p of staged) {
      if (changed.has(p)) continue;
      // A saved feedback snapshot can differ from HEAD even when the index is untouched.
      differsFromBase ??= paths([...diff, '--cached', base, '--']);
      if (differsFromBase.has(p)) changed.add(p);
    }
    if (status) for (const p of status.untracked) changed.add(p);
    else paths(['ls-files', '-z', '--others', '--exclude-standard'], changed);
    return [...changed].sort((a, b) => a.localeCompare(b));
  };
  const status = worktreePaths(repo, head, { stagedOnly: true });
  const result = collect(status);
  return status && hasCollationTies(result) ? collect(null) : result;
}

function hasSharedDeclaration(text) {
  let fence;
  for (const marker of text.matchAll(/^[^\S\r\n]*(?:("""|```)|(?:Rule|Background|Règle|Contexte|規則|规则|背景)[^\S\r\n]*[:：])/gmi)) {
    if (fence) {
      if (marker[1] === fence) fence = undefined;
    } else if (marker[1]) fence = marker[1];
    else return true;
  }
  return false;
}

// Include the tags preceding a heading and the steps/examples following it.
// Shared declarations and removed IDs need an explicit decision about coverage.
function scenarioSections(text, feature) {
  if (feature.requiresFullFeature) return null;
  const source = text.replace(/\r\n?/g, '\n');
  let line = 1, offset = 0;
  const starts = feature.scenarios.map(row => {
    while (line < row.line) {
      offset = source.indexOf('\n', offset) + 1;
      line++;
    }
    let start = offset;
    while (start) {
      const end = start - 1;
      const previous = end ? source.lastIndexOf('\n', end - 1) + 1 : 0;
      if (!/^(?:\s*$|\s*[@#])/.test(source.slice(previous, end))) break;
      start = previous;
    }
    return start;
  });
  const sections = new Map();
  if (hasSharedDeclaration(source.slice(starts[0]))) return null;
  for (const [i, row] of feature.scenarios.entries()) {
    if (row.ids.length !== 1 || sections.has(row.ids[0])) return null;
    const block = source.slice(starts[i], starts[i + 1]).trimEnd();
    sections.set(row.ids[0], block);
  }
  const header = source.slice(0, starts[0]).trimEnd();
  return { header, sections };
}

function changedScenarioIds(feature, originalBytes, currentBytes, baselineSections) {
  if (!originalBytes) return { ids: feature.scenarios.flatMap(s => s.ids), needsMapping: Boolean(feature.requiresFullFeature) };
  // A mode-only change keeps the Feature bytes. Preserve conservative mapping
  // for ambiguous headings or shared declarations without parsing both versions.
  if (originalBytes.equals(currentBytes)) {
    // Lint already established unique scenario IDs. Only shared declarations
    // can still make a completely indexed, byte-identical Feature ambiguous.
    const text = currentBytes.toString('utf8');
    return { ids: [], needsMapping: feature.requiresFullFeature === true ||
      (hasSharedDeclaration(text) && !scenarioSections(text, feature)) };
  }
  // The Git reader shares one Buffer for identical baseline blobs in a batch.
  let before = baselineSections.get(originalBytes);
  if (before === undefined) {
    const previousText = featureText(originalBytes, feature.feature);
    before = scenarioSections(previousText, parseFeature(previousText, feature.feature));
    baselineSections.set(originalBytes, before);
  }
  if (!before) return { ids: [], needsMapping: true };
  const after = scenarioSections(currentBytes.toString('utf8'), feature);
  if (!after) return { ids: [], needsMapping: true };
  const ids = [];
  let retained = 0;
  for (const [id, block] of after.sections) {
    const original = before.sections.get(id);
    if (original !== undefined) retained++;
    if (original !== block) ids.push(id);
  }
  return { ids, needsMapping: before.header !== after.header || retained !== before.sections.size };
}

function feedbackModules(modules, paths, entries) {
  const prefixes = new Set();
  for (const entry of entries ?? []) prefixes.add(entry.slice(entry.lastIndexOf('=') + 1).split('-')[0]);
  const directories = new Set(paths.filter(p => /\.feature$/i.test(p)).map(p => path.posix.dirname(p)));
  if (!prefixes.size && !directories.size) return new Set();
  return new Set(modules.filter(mod => prefixes.has(mod.prefix) ||
    (directories.size && directories.has(path.posix.join('.bdd/modules', mod.name)))));
}

function feedbackPlan(repo, opts, candidates, result, currentSources, { includeSelection = true } = {}) {
  const reason = '只選取本批新增、修改的情境，以及已核對的來源與相依回歸映射';
  if (result.lint.length) return { ...result, level: 'TARGETED', reason, selected: [], bddStatus: 'BLOCKED',
    blockers: ['修正 lint 所列的模組與情境問題後重新選測'], batchMappings: [] };
  const blockers = [];
  const selectedIds = new Set();
  const changed = new Set(result.paths);
  const checks = result.engineeringChecks ?? [];
  const mappedPaths = new Set(checks.map(check => check.path));
  const mappings = [];
  const features = new Map();
  const scenarioById = new Map();
  const entries = impactEntries(opts['impact-scenario'], changed);
  const requestedIds = new Set([...entries].map(entry => entry.slice(entry.lastIndexOf('=') + 1)));
  for (const mod of candidates) {
    for (const f of mod.features()) {
      if (!entries.size && !changed.has(f.feature)) continue;
      const scenarios = reviewableScenarios(f);
      const changedFeature = changed.has(f.feature);
      const rows = changedFeature ? scenarios : [];
      if (entries.size) {
        for (const scenario of scenarios) {
          let requested = false;
          for (const id of scenario.ids) {
            if (!requestedIds.has(id)) continue;
            requested = true;
            scenarioById.set(id, scenarioById.has(id) ? null : f);
          }
          if (includeSelection && requested && !changedFeature) rows.push(scenario);
        }
      }
      if (changedFeature || rows.length) features.set(f.feature, { module: mod.name, feature: f, rows });
    }
  }
  for (const entry of entries) {
    const separator = entry.lastIndexOf('=');
    const file = entry.slice(0, separator);
    const id = entry.slice(separator + 1);
    if (separator < 1 || !changed.has(file) || !scenarioById.get(id)) {
      throw new Error('--impact-scenario 需要本批的異動路徑與可辨識的現行情境編號：' + entry);
    }
    mappings.push({ path: file, id });
    mappedPaths.add(file);
    selectedIds.add(id);
  }
  const changedFeatures = result.paths.filter(p => features.has(p));
  const requiredMappings = new Set(result.paths.filter(p => !isDocumentation(p) && (result.batchPaths !== undefined || !features.has(p))));
  if (!result.batchPaths && changedFeatures.length) {
    const comparable = new Set(changedFeatures.filter(file => !features.get(file).feature.requiresFullFeature));
    const { blobs, modes, sizes } = treeEntriesAt(repo, result.base, changedFeatures, { includeSizes: comparable });
    const regular = new Set(['100644', '100755']);
    const oldFiles = changedFeatures.filter(file => regular.has(modes[file]) && comparable.has(file));
    const oldBlobs = readGitBlobs(repo, oldFiles.map(file => ({ oid: blobs[file], size: sizes[file] })), { shareDuplicateBytes: true });
    const baselineSections = new WeakMap();
    for (const file of changedFeatures) {
      const current = currentSources.get(file);
      currentSources.delete(file);
      if (modes[file] && (!regular.has(modes[file]) || features.get(file).feature.requiresFullFeature)) {
        requiredMappings.add(file);
        continue;
      }
      const originalBytes = blobs[file] ? oldBlobs.next().value.bytes : null;
      const delta = changedScenarioIds(features.get(file).feature, originalBytes, current, baselineSections);
      for (const id of delta.ids) selectedIds.add(id);
      if (delta.needsMapping) requiredMappings.add(file);
    }
  }
  const unmapped = [...requiredMappings].filter(p => !mappedPaths.has(p));
  if (unmapped.length) blockers.push('以 --impact-scenario "異動路徑=情境編號" 補上受影響情境與相依回歸，純工程異動可用 --engineering-checks：' + unmapped.join('、'));
  if (!opts['impact-complete']) blockers.push('核對本批差異與外溢依賴後加上 --impact-complete');
  if (!result.staticPassed) blockers.push('完成並通過本批靜態檢查後加上 --static-passed');
  if (!result.paths.length) blockers.push('本批沒有異動，請核對 --base 是否為本次回饋修改前的版本');
  else if (!selectedIds.size && !checks.length && !unmapped.length) blockers.push('本批尚無可執行項目，請提供適用的 --impact-scenario 或 --engineering-checks');
  const coverage = { bddStatus: blockers.length ? 'BLOCKED' : 'PENDING', blockers, batchMappings: mappings };
  if (!includeSelection) return coverage;
  const selected = [];
  for (const { module, feature, rows } of features.values()) {
    const scenarios = rows.filter(s => s.ids.some(id => selectedIds.has(id)));
    if (scenarios.length) selected.push({ module, feature: feature.feature, sha256: feature.sha256, scenarios, reason });
  }
  return { ...result, level: 'TARGETED', reason, selected, ...coverage };
}

function planOptions(v) {
  const issueScope = v['issue-scope'] ?? (v.issue !== undefined ? 'batch' : undefined);
  if (issueScope !== undefined && (v.issue === undefined || !['batch', 'issue'].includes(issueScope))) {
    throw new Error('--issue-scope batch 或 issue 須與 --issue 一起使用');
  }
  if (v['batch-path'] && issueScope !== 'batch') throw new Error('--batch-path 適用於 --issue 的本批選測');
  if (v['engineering-checks'] !== undefined && issueScope !== 'batch') throw new Error('--engineering-checks 適用於 --issue 的本批選測');
  const risk = (v['review-risk'] ?? (issueScope ? 'MEDIUM' : 'HIGH')).toUpperCase();
  const staticPassed = Boolean(v['static-passed']);
  const previous = v['previous-verification'];
  if (previous && issueScope !== 'batch') throw new Error('--previous-verification 適用於同單的本批選測');
  if ((v.base === undefined) === (previous === undefined) || v.base === '' || previous === '' || !v['review-reason']?.trim()) {
    throw new Error('請擇一提供 --base 或 --previous-verification，並提供 --review-reason');
  }
  if (!['HIGH', 'MEDIUM', 'LOW'].includes(risk)) throw new Error('無效的 --review-risk');
  if (v.issue !== undefined && !/^\d+$/.test(v.issue)) throw new Error('--issue 須為數字');
  return { issueScope, risk, staticPassed, previous };
}

function planContext(v) {
  const options = planOptions(v);
  const checkout = probeCheckoutMetadata(v.repo, undefined, v.base);
  const repo = checkout?.root ?? repoRoot(v.repo);
  const head = checkout?.head ?? commit(repo, 'HEAD');
  return { ...options, repo, head, pinnedBase: checkout?.base };
}

export function buildQualityPlan(v) {
  return selectPlan(v, planContext(v));
}

function selectPlan(v, { repo, head, pinnedBase, issueScope, risk, staticPassed, previous }, revision) {
  const snapshot = previous ? previousWorktreeChanges(repo, head, previous, v.issue, revision) : null;
  const base = snapshot?.base ?? pinnedBase ?? (v.base === 'HEAD' ? head : commit(repo, v.base));
  const allPaths = snapshot?.paths ?? (issueScope === 'batch' ? batchChangedPaths(repo, base, head, revision) : changedPaths(repo, base, head));
  let batchPaths;
  if (v['batch-path']) {
    const exact = v['batch-path'].some(file => file.includes('\\')) ? new Set(allPaths) : undefined;
    const requested = new Set(v['batch-path'].map(file => sourcePath(file, exact)));
    batchPaths = allPaths.filter(p => requested.has(p));
    if (!batchPaths.length || batchPaths.length !== requested.size) {
      const matched = new Set(batchPaths);
      throw new Error('--batch-path 須指定 Git 差異中實際變更的路徑：' + [...requested].filter(p => !matched.has(p)).join('、'));
    }
  }
  const paths = batchPaths && !v.full && risk !== 'HIGH' ? batchPaths : allPaths;
  const checks = v['engineering-checks'] === undefined ? undefined : validateEngineeringChecks(
    JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(v['engineering-checks']))), paths);
  const compareFeatures = issueScope === 'batch' && !batchPaths && ((!v.full && risk !== 'HIGH') || checks);
  const currentSources = compareFeatures ? new Map(paths.filter(p => /\.feature$/i.test(p)).map(p => [p, null])) : undefined;
  const index = moduleIndex(repo, { hashFeatures: true, retainedSources: currentSources });
  const batchOnly = issueScope === 'batch' && !v.full && risk !== 'HIGH';
  const candidates = (batchOnly || checks) && feedbackModules(index.modules, paths, v['impact-scenario']);
  // Every module is linted. A feedback batch needs cached rows and digests
  // only from modules that can supply changed Features or requested IDs.
  const docsOnly = paths.every(isDocumentation);
  const fast = risk === 'LOW' && staticPassed && docsOnly && !checks && !v['impact-scenario']?.length;
  const fastOnly = fast && !v.full && issueScope !== 'issue';
  const retainFeatures = !fastOnly && (batchOnly ? mod => candidates.has(mod) : true);
  const problems = lint(index, { retainFeatures });
  const feedback = batchOnly && !(fast && !problems.length && paths.length);
  const reviewMappings = !problems.length && issueScope !== 'batch' && v['impact-scenario']?.length;
  const coverageOnly = feedback || (!reviewMappings && (v.full || risk === 'HIGH' || problems.length || (fast && issueScope !== 'issue')));
  const impact = coverageOnly ? { modules: [], unmatched: findUnmatched(index.modules, paths, { fromGit: true }) } :
    findImpact(index.modules, paths, { brief: !reviewMappings, fromGit: true });
  const result = { head, base, ...(snapshot && { baseHead: snapshot.baseHead }), paths, risk: v['review-risk'] ?? risk, reviewReason: v['review-reason'],
    staticPassed, unmatched: impact.unmatched, lint: problems, ...(issueScope && { issue: v.issue, issueScope }),
    ...(batchPaths && { batchPaths, allChangedPaths: allPaths }), ...(checks && { engineeringChecks: checks }) };
  if (feedback) {
    return feedbackPlan(repo, v, candidates, result, currentSources);
  }
  const affected = new Set(impact.modules.map(m => m.name));
  const scope = reviewMappings ? scenarioImpact(v['impact-scenario'], impact.modules, index, paths) : [];
  const unreviewed = new Set(paths.filter(p => p.startsWith('.bdd/')));
  if (unreviewed.size) {
    for (const item of scope) {
      if (item.mappings.length) for (const file of item.changedFeatures) unreviewed.delete(file);
    }
    if (v.issue) {
      for (const m of index.modules) {
        if (!unreviewed.size) break;
        if (affected.has(m.name)) for (const f of m.features()) unreviewed.delete(f.feature);
      }
    }
  }
  const requiresFull = unreviewed.size > 0;
  let level = 'FULL';
  let reason = '高風險、要求完整驗證或無法可靠界定影響範圍';
  if (!v.full && risk !== 'HIGH' && !problems.length) {
    if (issueScope === 'issue' && docsOnly) {
      level = 'TARGETED';
      reason = '整單檢查，從所有模組選取本單情境';
    } else if (fast) {
      level = 'FAST';
      reason = '靜態檢查通過且 Review 確認文件異動不影響行為';
    } else if (v['impact-complete'] && affected.size && !impact.unmatched.length && !requiresFull) {
      level = 'TARGETED';
      reason = '所有異動已對應模組，Review 已核對外溢依賴';
    }
  }
  if (level !== 'TARGETED') {
    for (const s of scope) {
      s.selection = level;
      s.reason = reason;
    }
  }
  const selected = [];
  const issueTag = '@#' + v.issue;
  const reviewedModules = new Map(scope.map(item => [item.module, item]));
  for (const m of index.modules) {
    if (level === 'FAST') continue;
    if (level === 'TARGETED' && !affected.has(m.name)) {
      if (issueScope === 'issue') {
        for (const f of m.features()) {
          const scenarios = reviewableScenarios(f).filter(s => s.tags.includes(issueTag));
          if (scenarios.length) selected.push({ module: m.name, feature: f.feature, sha256: f.sha256, scenarios, reason: '整單檢查，選取 ' + issueTag });
        }
      }
      continue;
    }
    const features = m.features();
    const reviewed = reviewedModules.get(m.name);
    const mappedIds = reviewed?.selection === 'mapped' ? new Set(reviewed.mappings.map(row => row.id)) : null;
    const byIssue = !reviewed && level === 'TARGETED' && v.issue && features.every(f => !f.requiresFullFeature) &&
      features.some(f => f.scenarios.some(s => s.tags.includes(issueTag))) &&
      features.some(f => f.scenarios.some(s => s.tags.includes('@core')));
    for (const f of features) {
      let picked = f.scenarios;
      if (mappedIds || byIssue) {
        picked = picked.filter(s => s.tags.includes(issueTag) || s.tags.includes('@core') ||
          (mappedIds && (s.tags.includes('@P0') || s.ids.some(id => mappedIds.has(id)))));
        if (!picked.length) continue;
      }
      selected.push({ module: m.name, ...f, scenarios: picked,
        reason: reviewed?.reason ?? (byIssue ? '已核對影響範圍，選取 ' + issueTag + ' 與 @core' : reason) });
    }
  }
  let bddStatus = 'BLOCKED';
  if (staticPassed && !problems.length) {
    if (level === 'FAST') bddStatus = 'SKIPPED';
    else if (selected.length || checks?.length) bddStatus = 'PENDING';
  }
  if (checks) {
    // FULL adds regression scenarios and still needs coverage of the actual engineering batch.
    const batch = feedbackPlan(repo, v, candidates, result, currentSources, { includeSelection: false });
    return { ...result, level, reason, selected, bddStatus: batch.bddStatus,
      blockers: batch.blockers, batchMappings: batch.batchMappings };
  }
  return { ...result, level, reason, selected, bddStatus,
    ...(issueScope !== 'batch' && v['impact-scenario'] && { scenarioImpact: scope }) };
}
