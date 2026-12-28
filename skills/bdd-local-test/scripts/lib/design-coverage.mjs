import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { designSignals, featureText, moduleIndex, parseFeature } from './module-index.mjs';
import { compareRegions, specFingerprint } from './design-diff.mjs';
import { properties } from './design-region.mjs';

/** 僅接受有實質內容的字串。 */
function filled(value) {
  return typeof value === 'string' && !!value.trim();
}

/** 缺少任一側原始量測即拒絕採認，不能只相信 PASS 字樣。 */
function measured(region, target, viewport, exclusions) {
  return filled(target?.region) && filled(target.ready) && region?.region === target.region &&
    /^[a-f0-9]{64}$/.test(region.visualHash) &&
    region.frame === target.frame && isDeepStrictEqual(region.viewport, viewport) &&
    Array.isArray(region.elements) && region.elements.some(e => e?.role !== 'group') &&
    region.elements.filter(e => e?.excluded).length === exclusions.length &&
    exclusions.every((_, index) => region.elements.some(e => e?.excluded && e.exclusionIndex === index)) &&
    region.elements.every((e, i) =>
      filled(e?.role) && filled(e.locator) && typeof e.text === 'string' && e.order === i &&
      typeof e.control === 'string' && Number.isSafeInteger(e.depth) && e.depth >= 0 &&
      typeof e.excluded === 'boolean' && (!e.excluded || /^[a-f0-9]{64}$/.test(e.style?.excludedStyle)) &&
      Number.isInteger(e.level) &&
      ['x', 'y', 'width', 'height'].every(key => Number.isFinite(e.box?.[key])) &&
      e.box.width > 0 && e.box.height > 0 && properties.every(key => filled(e.style?.[key])));
}

/** 避免把前置資料內的舊情境編號當成設計依據，保留正文原始行號。 */
function moduleSignals(filename) {
  const lines = featureText(fs.readFileSync(filename), filename).split(/\r\n?|\n/);
  if (lines[0].trim() === '---') {
    const end = lines.findIndex((line, i) => i > 0 && line.trim() === '---');
    if (end > 0) lines.fill('', 0, end + 1);
  }
  return designSignals(lines.join('\n'));
}

/** 另查舊版目錄；標準模組由 moduleIndex 處理，不重複採計。 */
function* legacyDocuments(root, dir) {
  const folder = path.join(root, dir);
  if (!fs.statSync(folder, { throwIfNoEntry: false })) return;
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    const file = dir + '/' + entry.name;
    if (entry.isDirectory()) {
      if (file !== '.bdd/modules') yield* legacyDocuments(root, file);
    } else if (entry.isFile() && /^(?:module\.md|.+\.feature)$/i.test(entry.name)) {
      const filename = path.join(root, file);
      const groups = /\.feature$/i.test(file)
        ? parseFeature(fs.readFileSync(filename), file).design ?? [] : moduleSignals(filename);
      yield { file, groups, ids: groups.flatMap(g => g.ids) };
    }
  }
}

/** 讀取模組正文與情境，避免漏掉未登記的孤立情境。 */
function* documents(root) {
  yield* legacyDocuments(root, 'docs/bdd');
  yield* legacyDocuments(root, '.bdd');
  const { modules, orphans } = moduleIndex(root);
  for (const mod of modules) {
    const file = path.relative(root, mod.file).split(path.sep).join('/');
    const features = [...mod.iterateFeatures()];
    const groups = moduleSignals(mod.file);
    const all = groups.concat(features.flatMap(feature => feature.design ?? []));
    const ids = [...new Set(all.flatMap(group => group.ids))];
    yield { file, groups, ids };
    for (const feature of features) yield { file: feature.feature, groups: feature.design ?? [], ids };
  }
  for (const file of orphans) {
    const groups = parseFeature(fs.readFileSync(path.join(root, file)), file).design ?? [];
    yield { file, groups, ids: groups.flatMap(g => g.ids), orphan: true };
  }
}

/** 逐一核對設計規格、實際情境、未決註記、需求方核准與原始量測。 */
export function checkDesign(root, { specs = [], approvals = [] } = {}, { results = [], status } = {}) {
  const issues = [], accepted = [], coverage = new Map(), byId = new Map();
  const report = (rule, id, location = {}) => issues.push({ rule, id, ...location });
  for (const spec of specs) {
    const { id, source, version, screen, state, viewport, exclusions = [] } = spec;
    if (!/^UI-\d+$/.test(id) || ![source, version, screen, state].every(filled) ||
        !Array.isArray(exclusions) || exclusions.some(e => ![e?.reason, e?.approval, e?.prototype, e?.implementation].every(filled)) ||
        ![viewport?.width, viewport?.height].every(n => Number.isSafeInteger(n) && n > 0) || byId.has(id)) {
      report('invalid-spec', /^UI-\d+$/.test(id) ? id : null);
      continue;
    }
    byId.set(id, spec);
    coverage.set(id, []);
  }
  for (const { file, groups, ids, orphan } of documents(root)) {
    for (const { scenario, referenced, ids: refs, notes } of groups) {
      const location = { file, line: scenario?.line };
      if (referenced && (!refs.length && (scenario || !ids.length) || orphan)) {
        report('missing-spec-reference', null, location);
      }
      for (const id of refs) {
        if (!byId.has(id)) report('missing-spec', id, location);
        else if (!orphan && scenario?.ids.length === 1 &&
            ['@UI流程', '@UI', '@樣式驗證'].every(tag => scenario.tags.includes(tag))) {
          coverage.get(id).push({ ...location, scenario: scenario.ids[0] });
        }
      }
      for (const { line, note, ids: explicit } of notes) {
        const candidates = explicit.length ? explicit : refs.length ? refs : ids;
        for (const id of candidates) {
          const approval = approvals.find(a => a.id === id && a.version === byId.get(id)?.version &&
            a.file === file && a.line === line && a.note === note && filled(a.approvedBy) && filled(a.basis));
          if (approval && explicit.length) accepted.push({ id, file, line });
          else report('pending-design', id, { file, line, missingId: !explicit.length });
        }
      }
    }
  }
  for (const result of results) {
    if (!byId.has(result.id)) report('missing-spec', /^UI-\d+$/.test(result.id) ? result.id : null);
  }
  for (const [id, spec] of byId) {
    if (!coverage.get(id).length) report('missing-scenario', id);
    const rows = results.filter(row => row.id === id);
    if (rows.length !== 1) {
      report(rows.length ? 'duplicate-evidence' : 'missing-evidence', id);
      continue;
    }
    const [row] = rows;
    if (row.fingerprint !== specFingerprint(spec) ||
        ['source', 'version', 'screen', 'state', 'viewport'].some(k => !isDeepStrictEqual(row[k], spec[k]))) {
      report('stale-evidence', id);
    }
    if (row.status === 'FAIL' || row.differences?.length) report('unresolved-difference', id);
    else if (row.status !== 'PASS' || row.error || !Array.isArray(row.differences) ||
        !isDeepStrictEqual(row.exclusions ?? [], spec.exclusions ?? []) ||
        !['prototype', 'implementation'].every(side =>
          measured(row[side], spec[side], spec.viewport, spec.exclusions ?? []))) report('missing-evidence', id);
    else {
      try {
        const result = compareRegions(spec, row.prototype, row.implementation);
        if (result.status !== 'PASS') report('unresolved-difference', id);
      } catch {
        report('invalid-evidence', id);
      }
    }
  }
  if (status !== undefined && status !== 'PASS' && !issues.length) report('invalid-evidence', null);
  const failed = issues.some(issue => issue.rule === 'unresolved-difference');
  return { status: failed ? 'FAIL' : issues.length ? 'INCOMPLETE' : 'PASS', issues,
    scenarios: Object.fromEntries(coverage), approvals: accepted };
}
