import { parseArgs } from 'node:util';
import { changedPaths, commit, repoRoot } from './git-changes.mjs';
import { groupUnmatched } from './group-unmatched.mjs';
import { visitLintProblems } from './module-lint.mjs';
import { moduleIndex, repositoryImpact, nextId } from './module-index.mjs';
import { probeCheckoutMetadata } from './verification-git.mjs';

const string = { type: 'string' };
const boolean = { type: 'boolean' };
const repoOption = { type: 'string', default: '.' };

function lintOutput(index, compact, requested) {
  const focus = requested && new Set(requested);
  if (focus) {
    const available = new Set(index.modules.map(module => module.name));
    for (const name of focus) if (!available.has(name)) throw new Error('找不到模組：' + name);
  }
  const rows = [], outside = new Map();
  let total = 0, visible = 0;
  visitLintProblems(index, (rule, module, file, line, message) => {
    total++;
    // Cross-module prefix collisions and orphan files need repo-wide review.
    if (focus && !focus.has(module) && rule !== 'duplicate-prefix' && module !== null) {
      outside.set(module, (outside.get(module) ?? 0) + 1);
      return;
    }
    visible++;
    if (!compact) {
      rows.push({ rule, module, file, line, message });
      return;
    }
    let group = rows.at(-1);
    if (!group || group.module !== module || group.file !== file) {
      group = { module, file, items: [] };
      rows.push(group);
    }
    group.items.push({ rule, line, message });
  }, { retainFeatures: false });
  let scope;
  if (focus) {
    scope = {
      ...(focus.size === 1 ? { focusModule: requested[0] } : { focusModules: [...focus] }),
      totalProblemCount: total,
      outsideModules: Array.from(outside, ([module, problemCount]) => ({ module, problemCount })),
    };
  }
  return { total, details: { ...scope, ...(compact ? { problemCount: visible, problemGroups: rows } : { problems: rows }) } };
}

function moduleChanges(repo, ref, head, pinnedBase) {
  if (ref === 'HEAD' || ref === head) {
    head ??= commit(repo, 'HEAD');
    return changedPaths(repo, head, head);
  }
  const base = pinnedBase ?? commit(repo, ref);
  try {
    return changedPaths(repo, base, head ?? commit(repo, 'HEAD'));
  } catch {
    // An unborn HEAD or unrelated histories must retain Git's original <base>...HEAD diagnostic.
    return changedPaths(repo, base, 'HEAD');
  }
}

/** 查漏與取號使用一致的模組定位、大小寫及 manifest 檢查。 */
export function findModule(repo, moduleName) {
  const { modules } = moduleIndex(repo, { moduleName });
  const m = modules.length < 2 ? modules[0] : modules.find(item => item.name === moduleName.replaceAll('\\', '/'));
  if (!m && modules.length > 1) throw new Error('模組名稱大小寫不明確，請使用完整名稱：' + modules.map(item => item.name).join('、'));
  if (!m) throw new Error('找不到模組：' + moduleName);
  if (m.error) throw new Error('模組的 MODULE.md 有錯誤：' + m.error);
  return m;
}

/** 執行模組檢查、編號建議或影響範圍查詢。 */
export function modulesCommand(args) {
  const { values: v } = parseArgs({ args, options: {
    repo: repoOption, lint: boolean, compact: boolean, 'focus-module': { type: 'string', multiple: true }, 'next-id': boolean, module: string,
    path: { type: 'string', multiple: true }, base: string, brief: boolean, 'group-unmatched': boolean, 'count-unmatched': boolean,
  } });
  const impact = v.path !== undefined || v.base !== undefined;
  if (v.brief && !impact) throw new Error('--brief 須搭配 --base 或 --path');
  if (v['count-unmatched'] && !impact) throw new Error('--count-unmatched 須搭配 --base 或 --path');
  if (v['count-unmatched'] && v['group-unmatched']) throw new Error('--count-unmatched 與 --group-unmatched 請擇一使用');
  if (v['group-unmatched'] && !impact) throw new Error('--group-unmatched 須搭配 --base 或 --path');
  if (v.compact && !v.lint) throw new Error('--compact 須搭配 --lint');
  if (v['focus-module'] !== undefined && !v.lint) throw new Error('--focus-module 須搭配 --lint');
  if (v.module !== undefined && !v['next-id']) throw new Error('--module 須搭配 --next-id；聚焦 lint 請用 --focus-module');
  if (v.base === '') throw new Error('--base 需要 Git 版本');
  if (v.path?.includes('')) throw new Error('--path 需要檔案路徑');
  if ([v.lint, v['next-id'], impact].filter(Boolean).length !== 1) {
    throw new Error('請擇一指定 --lint、--next-id 或 --path／--base（可加 --brief、--group-unmatched）');
  }
  if (v['next-id'] && !v.module) throw new Error('--next-id 需要 --module');
  const checkout = v.base ? probeCheckoutMetadata(v.repo, undefined, v.base) : null;
  const repo = checkout?.root ?? repoRoot(v.repo);
  if (v.lint) {
    const index = moduleIndex(repo);
    const { total, details } = lintOutput(index, v.compact, v['focus-module']);
    console.log(JSON.stringify({ repo, modules: index.modules.length, ...details }));
    return total ? 1 : 0;
  }
  if (v['next-id']) {
    const m = findModule(repo, v.module);
    console.log(JSON.stringify({ module: m.name, prefix: m.prefix, next: nextId(m) }));
  } else {
    const gitPaths = v.base ? moduleChanges(repo, v.base, checkout?.head, checkout?.base) : [];
    const { modules, ...details } = repositoryImpact(repo, v.path, { gitPaths, brief: v.brief, countUnmatched: v['count-unmatched'] });
    console.log(JSON.stringify({ repo, modules, ...(v['group-unmatched'] ? groupUnmatched(details.unmatched) : details) }));
  }
  return 0;
}
