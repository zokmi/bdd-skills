import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { parseEvidence } from './assessment-input.mjs';
import { assertNoCredentials } from './api-helpers.mjs';
import { requireUniqueReceiptOptions } from './receipt-options.mjs';
import { checkWorkerRun, measureWorker, validCode } from './run-handoff.mjs';
import { hash } from './run-registry.mjs';
import { createProfile, checkKeys } from './run-profile.mjs';

const phases = { env: 'serviceReady', fixture: 'fixture', api: 'apiAction', ui: 'uiAction' };

/** 流程參數與受信任的服務參數分開處理，清單不接受啟動命令。 */
function parseOptions(command, action, args) {
  const combined = command === 'run';
  if (combined ? !['prepare', 'execute'].includes(action) : action !== 'batch') {
    throw Error('請指定 prepare、execute 或 batch');
  }
  const separator = args.indexOf('--');
  const envArgs = separator < 0 ? [] : args.slice(separator + 1);
  if (separator >= 0 && (!combined || !envArgs.length)) throw Error('環境參數只可接在整輪流程後');
  const string = { type: 'string' };
  const options = { dir: string, file: string, 'run-id': string, apply: string,
    preview: { type: 'boolean' }, 'allow-create': { type: 'boolean' }, 'allow-write': { type: 'boolean' },
    'save-profile': { type: 'boolean' } };
  const { values, tokens } = parseArgs({ args: separator < 0 ? args : args.slice(0, separator), options, tokens: true });
  requireUniqueReceiptOptions(tokens, Object.keys(options));
  const { file, 'run-id': runId, apply, preview, 'allow-create': allowCreate = false, 'save-profile': save = false } = values;
  if (!validCode(runId) || !file?.trim() || (apply !== undefined && (preview || !/^[a-f0-9]{64}$/.test(apply)))) {
    throw Error('需要 --file FILE --run-id ID [--preview | --apply TOKEN]');
  }
  const allowWrite = values['allow-write'] ?? false;
  if ((allowCreate || allowWrite || save || values.dir !== undefined) &&
      (!values.dir?.trim() || !fs.lstatSync(values.dir).isDirectory())) throw Error('需要本輪私有目錄 --dir DIR');
  const dir = values.dir && fs.realpathSync.native(values.dir);
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.size > 1024 * 1024) throw Error('清單須為不超過 1 MiB 的一般檔案');
  const bytes = fs.readFileSync(file);
  const manifest = parseEvidence(bytes);
  checkKeys(manifest, ['version', 'runId', 'kind', 'spec']);
  if (manifest.version !== 1 || manifest.runId !== runId || manifest.kind !== (combined ? 'workflow' : command)) {
    throw Error('清單版本、輪次或任務類型不符');
  }
  assertNoCredentials(manifest);
  const spec = combined ? manifest.spec : { [command]: manifest.spec };
  checkKeys(spec, action === 'prepare' ? ['fixture'] : ['fixture', 'api', 'ui']);
  if ((allowCreate && !spec.fixture) || (action === 'execute' && !spec.api && !spec.ui)) {
    throw Error('補建需指定測資，execute 至少需有 API 或 UI');
  }
  if (allowWrite !== Boolean(spec.api?.write) || (allowWrite && allowCreate)) throw Error('寫入須獨立核對 --allow-write');
  if (spec.api && spec.ui?.auth && spec.ui.auth.role !== spec.api.role) throw Error('動態 UI 與 API 角色不符');
  if (allowWrite && spec.ui && (!spec.ui.auth || spec.ui.tenant !== spec.api.write.tenant ||
      spec.ui.auth.subject !== spec.api.write.subject)) throw Error('寫入與 UI 須使用同一租戶和登入者');
  const token = hash(JSON.stringify([command, action, process.cwd(), dir, hash(bytes), allowCreate, allowWrite, save, envArgs]));
  if (apply && apply !== token) throw Error('流程預覽已變動，請重新核對');
  return { runId, dir, spec, token, apply, envArgs, allowCreate, allowWrite, save };
}

/** 同一工作流程限制在一個 loopback IP，服務與測資、介面可使用不同埠。 */
async function buildPlan(options, uiPool) {
  const { spec, runId, envArgs } = options;
  const stages = [];
  let reuseVersion;
  const hosts = new Set();
  /** 只收錄已驗證的執行器，保留固定順序及各自的操作邊界。 */
  function add(kind, url, plan) {
    const target = new URL(url);
    hosts.add(target.hostname);
    stages.push({ kind, summary: { target: target.origin, ...plan.summary }, execute: plan.execute });
  }
  if (envArgs.length) {
    const { environmentOptions, prepareEnvironment } = await import('./env-prepare.mjs');
    const { url, probe, verified, mode, expect, reuse, prewarm } = environmentOptions(envArgs);
    if (prewarm) throw Error('預熱須由擁有者透過 bdd env prepare 啟動');
    const target = new URL(url);
    if (!expect || probe || !['http:', 'https:'].includes(target.protocol) || !/^127\./.test(target.hostname) || !target.port ||
        target.username || target.password || target.search || target.hash) throw Error('環境須為本機常駐服務');
    if (reuse) {
      reuseVersion = reuse.version;
      const endpoints = [spec.ui?.url, spec.api?.target, spec.fixture?.scope?.api, spec.fixture?.scope?.url];
      const databases = [spec.api?.write?.databaseTarget, spec.fixture?.scope?.databaseTarget];
      if (reuse.runId !== runId || (spec.ui && reuse.version !== spec.ui.version) ||
          databases.some(db => db && db !== reuse.databaseTarget) ||
          endpoints.some(endpoint => endpoint && new URL(endpoint).origin !== target.origin)) {
        throw Error('借用服務的輪次、版本、來源或資料庫與流程不符');
      }
    }
    add('env', url, { summary: { mode: reuse ? verified : mode ?? 'config', verified, ...(reuse && { reuse }) },
      execute: async () => ({ status: 'passed', receipt: await prepareEnvironment(envArgs) }) });
  }
  if (Object.hasOwn(spec, 'fixture')) {
    const { planFixtureBatch } = await import('./fixture-cli-batch.mjs');
    const plan = planFixtureBatch(spec.fixture, options);
    add('fixture', plan.summary.target, plan);
  }
  if (Object.hasOwn(spec, 'api')) {
    const { planApiBatch } = await import('./api-cli-batch.mjs');
    const plan = planApiBatch(spec.api, { ...options, reuseVersion });
    add('api', plan.summary.target, plan);
  }
  if (Object.hasOwn(spec, 'ui')) {
    const { planUiBatch } = await import('./ui-cli-batch.mjs');
    const plan = planUiBatch(spec.ui, runId, uiPool);
    if (options.apply && options.allowWrite && spec.ui.auth) {
      const { dynamicGrant } = await import('./ui-dynamic.mjs');
      dynamicGrant({ ...spec.ui, runId });
    }
    if (spec.fixture && (spec.fixture.scope.tenant !== spec.ui.tenant ||
        spec.fixture.scope.url !== new URL(spec.ui.url).origin + '/')) throw Error('測資與 UI 的租戶或目標不符');
    add('ui', spec.ui.url, plan);
  }
  if (!stages.length || hosts.size !== 1) throw Error('請指定同一隔離槽的操作');
  return stages;
}

/** 分段計時，遇阻塞或失敗停止，不因輸出問題而重送已執行的操作。 */
async function executeStages(stages, { runId, dir, save }, recheck) {
  if (save && fs.lstatSync(path.join(dir, 'profile.json'), { throwIfNoEntry: false })) {
    throw Error('本輪計時檔已存在');
  }
  const profile = createProfile(runId);
  const results = [];
  let status = 'passed';
  for (const { kind, execute } of stages) {
    if (status !== 'passed') {
      results.push({ kind, status: 'not-run', elapsedMs: null });
      continue;
    }
    const startedAt = new Date().toISOString();
    const start = performance.now();
    let result;
    try {
      if (results.length) recheck?.(kind);
      result = await profile.measure(kind, phases[kind], execute);
    } catch {
      result = { status: 'blocked', reason: kind + '-error' };
    }
    status = result.status;
    results.push({ kind, ...result, startedAt, endedAt: new Date().toISOString(), elapsedMs: performance.now() - start });
  }
  const output = { status, results };
  if (save) {
    const counts = results.find(row => row.kind === 'fixture')?.counts;
    try { output.profile = profile.save(dir, { cliCalls: 1, ...counts }); }
    catch { output.profileError = 'not-saved'; }
  }
  return output;
}

/** 所有批次共用預覽及套用契約，只有本次核對過的計畫能進入執行器。 */
export async function workflowCommand(command, [action, ...args], { started, active, uiPool, emit = row => console.log(JSON.stringify(row)) } = {}) {
  if (['-h', '--help'].includes(action) || ['-h', '--help'].includes(args[0])) {
    console.log('bdd ' + command + (command === 'run' ? ' ' + action : ' batch') +
      ' --file FILE --run-id ID [--dir DIR] [--preview | --apply TOKEN] [--save-profile]' +
      (['run', 'fixture'].includes(command) ? ' [--allow-create]' : '') +
      (command === 'api' || action === 'execute' ? ' [--allow-write]' : '') +
      (command === 'run' ? ' [-- <env prepare options>]' : ''));
    return 0;
  }
  const options = parseOptions(command, action, args);
  const write = options.spec.api?.write;
  if (started && write && (!started.has(write.claimId) || started.get(write.claimId) !== write.group)) {
    throw Error('寫入只限本管線已開始的派工');
  }
  const stages = await buildPlan(options, uiPool);
  const header = { schemaVersion: 1, runId: options.runId, command: command + ' ' + action };
  if (!options.apply) {
    emit({ ...header, status: 'preview', token: options.token,
      stages: stages.map(({ kind, summary }) => ({ kind, ...summary })) });
    return 0;
  }
  checkWorkerRun(options.runId);
  let recheck;
  if (active && (!write || options.spec.fixture || options.spec.ui)) {
    const { verifyReadClaim } = await import('./run-dispatch.mjs');
    const borrowed = stages.find(stage => stage.kind === 'env')?.summary.reuse;
    /** 前一階段可能等待服務回應。寫入由每筆獨占登記守護，其他階段重新驗權。 */
    recheck = kind => {
      if (kind !== 'api' || !write) verifyReadClaim({ ...options, borrowed }, active);
    };
    if (!write || options.spec.fixture) recheck(stages[0].kind);
  }
  return measureWorker('tool', async () => {
    const start = performance.now();
    const output = await executeStages(stages, options, recheck);
    emit({ ...header, ...output, elapsedMs: performance.now() - start });
    return output.status === 'passed' && !output.profileError ? 0 : 1;
  }, new Date().toISOString(), true);
}
