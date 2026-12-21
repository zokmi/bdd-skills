// 僅在經核准的受測 CI、安裝工具及建置前執行。匯入端不執行這份程式。
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';

/** 讀取工作樹狀態，不使用替換物件、檔案監視器或額外寫入索引。 */
function git(...args) {
  return execFileSync('git', ['--no-optional-locks', '--no-replace-objects',
    '-c', 'core.fsmonitor=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** 拒絕已截斷、有前置零或超出安全整數的 GitHub 識別。 */
function id(value) {
  assert(/^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)));
  return Number(value);
}

/** 由實際 checkout 取得受測提交及樹，避免只抄寫 CI 提供的預期 SHA。 */
function capture(env) {
  assert.equal(env.GITHUB_ACTIONS, 'true');
  assert.equal(env.GITHUB_EVENT_NAME, 'push');
  assert.equal(env.RUNNER_ENVIRONMENT, 'github-hosted');
  assert.equal(env.RUNNER_OS, 'Linux');
  assert.equal(env.RUNNER_ARCH, 'X64');
  assert.equal(env.PDD_BUILD_CONFIGURATION, 'Release');
  const repository = env.GITHUB_REPOSITORY;
  const workflowRef = env.GITHUB_WORKFLOW_REF;
  const ref = env.GITHUB_REF;
  assert(/^refs\/heads\/.+/.test(ref) && workflowRef.startsWith(repository + '/.github/workflows/') &&
    workflowRef.endsWith('@' + ref));
  assert.equal(git('rev-parse', '--show-prefix').trim(), '');
  const commit = git('rev-parse', '--verify', 'HEAD^{commit}').trim();
  const tree = git('rev-parse', '--verify', commit + '^{tree}').trim();
  assert.match(commit, /^[0-9a-f]{40}$/);
  assert.equal(commit, env.GITHUB_SHA);
  assert.equal(commit, env.GITHUB_WORKFLOW_SHA);
  assert(git('ls-files', '-v', '-z').split('\0').every(row => !row || row.startsWith('H ')));
  assert.equal(git('status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching',
    '--ignore-submodules=none'), '');
  assert.equal(git('rev-parse', '--verify', 'HEAD').trim(), commit);
  return { schema: 'bdd-pdd-checkout/v1', repository, repositoryId: id(env.GITHUB_REPOSITORY_ID),
    workflowRef, workflowSha: commit, event: env.GITHUB_EVENT_NAME, ref, runId: id(env.GITHUB_RUN_ID),
    attempt: id(env.GITHUB_RUN_ATTEMPT), commit, tree, clean: true, expectedConfiguration: env.PDD_BUILD_CONFIGURATION,
    platform: 'linux-x64', runner: env.RUNNER_ENVIRONMENT };
}

try {
  console.log(JSON.stringify(capture(process.env), null, 2));
} catch {
  console.error('無法確認 GitHub Actions 環境、受測提交或乾淨工作樹。');
  process.exitCode = 1;
}
