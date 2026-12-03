import { parseArgs } from 'node:util';
import { changedPaths, commit, repoRoot } from './git-changes.mjs';
import { groupUnmatched } from './group-unmatched.mjs';
import { lint } from './module-lint.mjs';
import { moduleIndex, repositoryImpact, nextId } from './module-index.mjs';
import { probeCheckoutMetadata } from './verification-git.mjs';

const string = { type: 'string' };
const boolean = { type: 'boolean' };
const repoOption = { type: 'string', default: '.' };

function groupLintProblems(problems) {
  const groups = [];
  for (const { module, file, ...item } of problems) {
    let group = groups.at(-1);
    if (!group || group.module !== module || group.file !== file) {
      group = { module, file, items: [] };
      groups.push(group);
    }
    group.items.push(item);
  }
  return { problemCount: problems.length, problemGroups: groups };
}

function lintOutput(index, problems, compact, focus) {
  let rows = problems;
  let scope;
  if (focus !== undefined) {
    if (!index.modules.some(module => module.name === focus)) throw new Error('找不到模組：' + focus);
    const outside = new Map();
    rows = problems.filter(problem => {
      // Cross-module prefix collisions and orphan files need repo-wide review.
      if (problem.module === focus || problem.rule === 'duplicate-prefix' || problem.module === null) return true;
      outside.set(problem.module, (outside.get(problem.module) ?? 0) + 1);
      return false;
    });
    scope = {
      focusModule: focus, totalProblemCount: problems.length,
      outsideModules: Array.from(outside, ([module, problemCount]) => ({ module, problemCount })),
    };
  }
  return { ...scope, ...(compact ? groupLintProblems(rows) : { problems: rows }) };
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

export function modulesCommand(args) {
  const { values: v } = parseArgs({ args, options: {
    repo: repoOption, lint: boolean, compact: boolean, 'focus-module': string, 'next-id': boolean, module: string,
    path: { type: 'string', multiple: true }, base: string, brief: boolean, 'group-unmatched': boolean, 'count-unmatched': boolean,
  } });
  const impact = v.path !== undefined || v.base !== undefined;
  if (v.brief && !impact) throw new Error('--brief 須搭配 --base 或 --path');
  if (v['count-unmatched'] && !impact) throw new Error('--count-unmatched 須搭配 --base 或 --path');
  if (v['count-unmatched'] && v['group-unmatched']) throw new Error('--count-unmatched 與 --group-unmatched 請擇一使用');
  if (v['group-unmatched'] && !impact) throw new Error('--group-unmatched 須搭配 --base 或 --path');
  if (v.compact && !v.lint) throw new Error('--compact 須搭配 --lint');
  if (v['focus-module'] !== undefined && !v.lint) throw new Error('--focus-module 須搭配 --lint');
  if ([v.lint, v['next-id'], impact].filter(Boolean).length !== 1) {
    throw new Error('請擇一指定 --lint、--next-id 或 --path／--base（可加 --brief、--group-unmatched）');
  }
  const checkout = v.base ? probeCheckoutMetadata(v.repo, undefined, v.base) : null;
  const repo = checkout?.root ?? repoRoot(v.repo);
  if (v['next-id'] && !v.module) throw new Error('--next-id 需要 --module');
  if (v.lint) {
    const index = moduleIndex(repo);
    const problems = lint(index);
    const result = lintOutput(index, problems, v.compact, v['focus-module']);
    console.log(JSON.stringify({ repo, modules: index.modules.length, ...result }));
    return problems.length ? 1 : 0;
  }
  if (v['next-id']) {
    const [m] = moduleIndex(repo, { moduleName: v.module }).modules;
    if (!m) throw new Error('找不到模組：' + v.module);
    if (m.error) throw new Error('模組的 MODULE.md 有錯誤：' + m.error);
    console.log(JSON.stringify({ module: m.name, prefix: m.prefix, next: nextId(m) }));
  } else {
    const paths = (v.path || []).concat(v.base ? moduleChanges(repo, v.base, checkout?.head, checkout?.base) : []);
    const { modules, unmatched } = repositoryImpact(repo, paths, { brief: v.brief });
    let details = { unmatched };
    if (v['group-unmatched']) details = groupUnmatched(unmatched);
    if (v['count-unmatched']) details = { unmatchedCount: unmatched.length };
    console.log(JSON.stringify({ repo, modules, ...details }));
  }
  return 0;
}
