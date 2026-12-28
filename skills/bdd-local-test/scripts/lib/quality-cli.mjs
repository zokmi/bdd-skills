import { requireUniqueReceiptOptions } from './receipt-options.mjs';
import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { groupUnmatched } from './group-unmatched.mjs';
import { hasMatchingScenarioTags, scenarioIdTag } from './module-index.mjs';

const string = { type: 'string' };
const boolean = { type: 'boolean' };
export const sha256Of = content => createHash('sha256').update(content).digest('hex');

export function compactRow(row) {
  if (!row.tags || row.unattached) return row;
  const { ids, methods, ...rest } = row;
  return rest;
}

function compactStoredRow(row) {
  // Older or externally produced previews may carry fields that their tags cannot reconstruct.
  return row && !row.unattached && hasMatchingScenarioTags(row) ? compactRow(row) : row;
}

export function compactFeature({ reason, scenarios, unindexedScenarios, ...feature }, reduceRow, inheritedReason) {
  const rows = list => Array.isArray(list) ? list.map(reduceRow) : list;
  return { ...feature, scenarios: rows(scenarios),
    ...(unindexedScenarios !== undefined && { unindexedScenarios: rows(unindexedScenarios) }),
    ...(reason !== inheritedReason && { reason }) };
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

function featureSelector(paths, compact, filters) {
  // Whole-feature reads share a single result per path without per-group lists.
  const pending = filters ? new Map() : new Set(paths);
  const found = filters ? null : new Map();
  const ordered = filters?.map((missing, i) => {
    const name = paths[i], query = { missing };
    if (!pending.has(name)) pending.set(name, []);
    pending.get(name).push(query);
    return query;
  });
  return {
    accept(row) {
      if (!pending.size) return true;
      const queries = filters && pending.get(row.feature);
      if (!pending.delete(row.feature)) return false;
      if (queries) selectPreviewScenarios(row, queries, compact);
      else found.set(row.feature, compact ? compactFeature(row, compactStoredRow) : row);
      return !pending.size;
    },
    result() {
      if (pending.size) throw new Error('計畫未選入指定 Feature：' + pending.keys().next().value);
      if (ordered) return ordered.length === 1 ? ordered[0].result : ordered.map(query => query.result);
      return paths.length === 1 ? found.get(paths[0]) : paths.map(name => found.get(name));
    },
  };
}

function readPreview(v, tokens) {
  const allowed = ['expect-head', 'read-preview', 'sha256', 'feature', 'scenario', 'section', 'check', 'compact', 'group-unmatched'];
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
      [...sections].some(section => !['engineering', 'engineering-checks', 'features', 'requires-full-feature', 'paths', 'mappings', 'counts', 'feature-counts', ...diagnosticSections].includes(section)) ||
      Object.keys(v).some(key => !allowed.includes(key))) {
    throw new Error('請單獨使用 --read-preview <檔案> --sha256 <回執雜湊>，可重複指定 --feature <路徑> 或 --section engineering、engineering-checks、features、requires-full-feature、paths、mappings、counts、feature-counts、lint、blockers、unmatched');
  }
  const expected = v['expect-head'];
  if (expected !== undefined && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(expected)) {
    throw new Error('--expect-head 須為完整 Git SHA');
  }
  const bytes = fs.readFileSync(v['read-preview']);
  if (sha256Of(bytes) !== v.sha256.toLowerCase()) throw new Error('預覽檔 SHA-256 與回執不同');
  const plan = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!Array.isArray(plan?.selected) || !Array.isArray(plan.lint) || !Array.isArray(plan.unmatched) || typeof plan.staticPassed !== 'boolean' ||
      (plan.blockers !== undefined && !Array.isArray(plan.blockers)) ||
      !['BLOCKED', 'SKIPPED', 'PENDING'].includes(plan.bddStatus)) throw new Error('無效的選測預覽檔');
  if (expected && (typeof plan.head !== 'string' || plan.head.toLowerCase() !== expected.toLowerCase())) {
    throw new Error('預覽 HEAD 與指定受測版本不同');
  }
  const details = {};
  const byFeature = sections.has('feature-counts');
  if (byFeature) details.featureCounts = [];
  const withCounts = byFeature || sections.has('counts');
  const withPaths = sections.has('features') || sections.has('requires-full-feature');
  const selector = v.feature && featureSelector(v.feature, v.compact, filters);
  if (withCounts || withPaths || selector) {
    if (sections.has('features')) details.features = [];
    if (withPaths) details.requiresFullFeature = [];
    let indexedScenarios = 0, unindexedScenarios = 0, requiresFullFeature = 0;
    for (const row of plan.selected) {
      if (typeof row?.feature !== 'string' || !row.feature.trim() ||
          ((withCounts || withPaths) && row.requiresFullFeature !== undefined && typeof row.requiresFullFeature !== 'boolean')) {
        throw new Error('無效的選測預覽檔：Feature 路徑或 requiresFullFeature 標記無效');
      }
      const done = selector?.accept(row);
      if (!withCounts && !withPaths) {
        if (done) break;
        continue;
      }
      details.features?.push(row.feature);
      if (row.requiresFullFeature) {
        requiresFullFeature++;
        details.requiresFullFeature?.push(row.feature);
      }
      if (!withCounts) continue;
      if (!Array.isArray(row.scenarios) ||
          (row.unindexedScenarios !== undefined && !Array.isArray(row.unindexedScenarios))) {
        throw new Error('無效的選測預覽檔：情境計數來源');
      }
      if (byFeature) details.featureCounts.push({
        feature: row.feature, indexed: row.scenarios.length, unindexed: row.unindexedScenarios?.length ?? 0,
        ...(row.requiresFullFeature && { requiresFullFeature: true }),
      });
      indexedScenarios += row.scenarios.length;
      unindexedScenarios += row.unindexedScenarios?.length ?? 0;
    }
    if (withCounts) {
      for (const key of ['paths', 'engineeringChecks']) {
        if (plan[key] !== undefined && !Array.isArray(plan[key])) throw new Error('預覽檔計數來源須為陣列：' + key);
      }
      details.counts = { features: plan.selected.length, indexedScenarios, unindexedScenarios, requiresFullFeature,
        engineeringChecks: plan.engineeringChecks?.length ?? 0, paths: plan.paths?.length,
        lint: plan.lint.length, blockers: plan.blockers?.length ?? 0, unmatched: plan.unmatched.length };
    }
  }
  if (v.feature) {
    const selected = selector.result();
    if (!sections.size) return selected;
    details.selected = v.feature.length === 1 ? [selected] : selected;
  }
  const { bddStatus, staticPassed, lint, unmatched, blockers = [] } = plan;
  if (withPaths) {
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

export function qualityCommand(args, create) {
  const { values: v, tokens } = parseArgs({ args, tokens: true, options: {
    repo: string, base: string, 'previous-verification': string, 'review-risk': string, 'issue-scope': string,
    output: string, 'run-id': string, 'engineering-checks': string, compact: boolean, 'preview-output': string, brief: boolean,
    'expect-head': string, 'read-preview': string, sha256: string, feature: { type: 'string', multiple: true }, section: { type: 'string', multiple: true }, check: { type: 'string', multiple: true }, 'group-unmatched': boolean,
    scenario: { type: 'string', multiple: true },
    'review-reason': string, 'static-passed': boolean, 'impact-complete': boolean, issue: string, full: boolean,
    'issue-scenario': { type: 'string', multiple: true },
    'impact-scenario': { type: 'string', multiple: true }, 'batch-path': { type: 'string', multiple: true },
  } });
  requireUniqueReceiptOptions(tokens, ['read-preview','sha256','expect-head','preview-output','output','run-id','previous-verification','engineering-checks']);
  const previewFile = v['preview-output'];
  if (v['group-unmatched'] && (!v['read-preview'] || (v.feature && !v.section) || (v.section && !v.section.some(section => section === 'engineering' || section === 'unmatched')))) {
    throw new Error('--group-unmatched 須搭配 --read-preview 的診斷查詢或 --section engineering／unmatched');
  }
  if (v.brief && previewFile === undefined) throw new Error('--brief 須搭配 --preview-output');
  if (v['expect-head'] !== undefined || v['read-preview'] !== undefined || v.sha256 !== undefined || v.feature !== undefined || v.scenario !== undefined || v.section !== undefined || v.check !== undefined) {
    console.log(JSON.stringify(readPreview(v, tokens)));
    return 0;
  }
  if (create) return create(v);
  return import('./quality-plan.mjs').then(module => module.createPlan(v));
}
