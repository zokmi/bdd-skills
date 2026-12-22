import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { maskTarget } from '../../../skills/bdd-local-test/scripts/lib/pdd-mask.mjs';
import { digest, encode } from './registry.mjs';

/** 固定本次核准的遮罩產品樹、斷言與允許的工程項。 */
export function assignment(commit, number) {
  const attempt = Number(number);
  assert(/^[a-f0-9]{40}$/.test(commit) && Number.isSafeInteger(attempt) && attempt > 0);
  const scope = { schema: 'mask-scope/v1', ...maskTarget, commit,
    tree: 'ccd35d915bc7f6785b424676d35847acbd429bae', workflowBlob: 'fac2c1ce1ac82f1b4da6e3220364e277dee9e7b5',
    variant: 'v2', bddAttempt: attempt, scopeAttempt: attempt, ciAttempt: 1 };
  const plan = { contractVersion: 3, scope: 'batch', runId: 'MASK-REGISTRY-R1',
    selections: [{ path: 'scope.json', sha256: digest(scope) }],
    groups: [{ groupId: 'windows-mask', repo: scope.project, revision: { head: commit, dirtySha256: null },
      scenarios: [], engineeringChecks: [{ id: scope.engineeringId, path: scope.path,
        action: '核對 Render 裁切呼叫、HasArea、Windows 組件及三組變異', expected: scope.expected,
        evidence: 'scope.json#sha256=' + digest(scope) }] }] };
  return { plan, scope };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [root, commit, number] = process.argv.slice(2);
  const { plan, scope } = assignment(commit, number);
  const dir = join(root, 'attempt' + scope.bddAttempt);
  mkdirSync(dir);
  writeFileSync(join(dir, 'scope.json'), encode(scope), { flag: 'wx' });
  writeFileSync(join(dir, 'approved-plan.json'), encode(plan), { flag: 'wx' });
  console.log(plan.runId, scope.engineeringId, digest(plan));
}
