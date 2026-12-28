import { modulePrefixPattern, reviewableScenarios } from './module-index.mjs';

/** 逐一回報模組、情境標籤與驗證手段不一致的問題。 */
export function visitLintProblems({ modules, orphans }, add, { retainFeatures = true } = {}) {
  const prefixes = new Map();
  for (const m of modules) {
    if (m.error) {
      add('module-format', m.name, m.file, null, m.error);
      continue;
    }
    if (!modulePrefixPattern.test(m.prefix)) add('module-format', m.name, m.file, null, "前綴必須是 2–3 個大寫英文字母：'" + m.prefix + "'");
    if (!m.paths.length) add('module-format', m.name, m.file, null, '缺少 paths（對應程式路徑）');
    if (m.prefix) {
      if (!prefixes.has(m.prefix)) prefixes.set(m.prefix, []);
      prefixes.get(m.prefix).push(m.name);
    }
  }
  const duplicates = [];
  for (const [prefix, names] of prefixes) if (names.length > 1) duplicates.push(prefix);
  for (const prefix of duplicates.sort((a, b) => a.localeCompare(b))) {
    add('duplicate-prefix', prefixes.get(prefix).join('、'), null, null, '前綴 ' + prefix + ' 被多個模組使用');
  }
  for (const file of orphans) add('orphan-feature', null, file, null, '情境檔所在目錄沒有 MODULE.md');
  for (const m of modules) {
    const seen = new Map();
    const removedIds = new Set(m.removed.map(id => id.toUpperCase()));
    const retain = typeof retainFeatures === 'function' ? retainFeatures(m) : retainFeatures;
    for (const file of retain ? m.features() : m.iterateFeatures(false)) {
      const feature = file.feature;
      for (const { scenario, referenced, assertion } of file.design ?? []) {
        if (scenario && referenced && assertion && !scenario.tags.includes('@樣式驗證')) {
          add('missing-style-tag', m.name, feature, scenario.line, '警告：設計依據及樣式斷言缺少 @樣式驗證：' + scenario.title);
        }
      }
      for (const { line, title, ids, tags, methods } of reviewableScenarios(file)) {
        const report = (rule, message) => add(rule, m.name, feature, line, message);
        if (ids.length !== 1) {
          report('scenario-id', '情境必須剛好有一個編號標籤：' + title);
        } else {
          const [id] = ids;
          if (id.split('-')[0] !== m.prefix) report('unknown-prefix', '編號 ' + id + ' 的前綴不是本模組登記的 ' + m.prefix);
          const location = feature + ':' + line;
          if (seen.has(id)) report('duplicate-id', '編號 ' + id + ' 重複於 ' + seen.get(id) + ' 與 ' + location);
          else seen.set(id, location);
          if (removedIds.has(id)) report('reused-id', '編號 ' + id + ' 已在 MODULE.md 記為移除，不可再用');
        }
        if (tags.includes('@樣式驗證') && !tags.includes('@UI流程')) {
          report('missing-style-ui-flow', '@樣式驗證 需搭配 @UI流程 @UI：' + title);
        }
        if (tags.includes('@UI流程')) {
          if (tags.includes('@業務邏輯')) report('conflicting-scenario-types', '同一情境只能選一種主類型（@業務邏輯 或 @UI流程）：' + title);
          if (!methods.includes('UI')) report('missing-ui-method', '@UI流程 情境缺少 @UI 驗證手段：' + title);
        } else if (!methods.length) report('missing-method-tag', '情境缺少 @UI／@API／@DB：' + title);
      }
    }
  }
}

export function lint(index, options) {
  const problems = [];
  visitLintProblems(index, (rule, module, file, line, message) => {
    problems.push({ rule, module, file, line, message });
  }, options);
  return problems;
}
