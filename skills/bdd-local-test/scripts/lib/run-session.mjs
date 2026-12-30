import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { parseEvidence } from './assessment-input.mjs';
import { requireUniqueReceiptOptions } from './receipt-options.mjs';
import { validCode } from './run-handoff.mjs';
import { checkKeys } from './run-profile.mjs';
import { borrowArgs, directoryStamp, pipelineOptions, scopeGrants } from './pipeline-options.mjs';
import { runQuery } from './run-query.mjs';
import { pinFinish } from './run-registry.mjs';

/** 開啟時固定私有目錄與輪次。封包不能改路徑、環境、執行程式或提供憑證。 */
async function scope(args) {
  if (process.env.BDD_HANDOFF_DIR) throw Error('工作端不得使用主代理調度管線');
  const options = { dir: { type: 'string' }, 'run-id': { type: 'string' }, 'allow-record': { type: 'boolean' },
    'auto-explain': { type: 'boolean' }, workflow: { type: 'string' }, 'allow-write': { type: 'boolean' }, prepare: { type: 'boolean' } };
  const split = args.indexOf('--');
  const { tokens, values } = parseArgs({ args: split < 0 ? args : args.slice(0, split), options, tokens: true });
  requireUniqueReceiptOptions(tokens, Object.keys(options));
  const { dir, 'run-id': runId } = values;
  if (!validCode(runId) || !dir?.trim() || !fs.lstatSync(dir).isDirectory()) throw Error('需要本輪目錄與代碼');
  const root = fs.realpathSync.native(dir);
  const session = { dir: root, runId, common: ['--dir', root, '--run-id=' + runId], allowRecord: values['allow-record'] };
  if (values['auto-explain']) {
    if (fs.lstatSync(path.join(root, 'profile.json'), { throwIfNoEntry: false })) throw Error('本輪計時檔已存在');
    session.autoExplain = true;
    session.stamp = directoryStamp(root);
  }
  if (values.workflow === undefined) {
    if (split >= 0 || values['allow-write'] || values.prepare) throw Error('需要 --workflow');
    return session;
  }
  if (split < 0 || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,120}\.json$/.test(values.workflow)) {
    throw Error('需要本輪清單檔名及服務參數');
  }
  const service = args.slice(split + 1);
  const { environmentOptions } = await import('./env-prepare.mjs');
  const parsed = environmentOptions(service);
  let env = service;
  if (values.prepare) {
    if (parsed.prewarm?.[0].runId !== runId) throw Error('冷啟動需要以本輪為首的原生預熱佇列');
    // 啟動參數只可使用一次。後續工作流程僅取得首輪的嚴格借用參數。
    session.prepare = service;
    env = borrowArgs(parsed.prewarm[0]);
    environmentOptions(env);
  } else if (parsed.reuse?.runId !== runId) throw Error('只允許借用同輪已驗明的服務');
  session.workflow = { file: path.join(root, values.workflow), env, write: values['allow-write'] };
  return session;
}

/** 一個封包只執行一個動作。固定欄位轉為原 CLI 參數，禁止任意命令轉送。 */
function decode(packet, seq, state) {
  const { common, allowRecord, workflow, prepare, approvedPlanSha256 } = state.session;
  const { action, slots, apply, group, claimId } = packet;
  if (packet.seq !== seq || seq > 256) throw Error();
  if (prepare) {
    if (seq === 2 && action === 'prepare') {
      checkKeys(packet, ['seq', 'action']);
      return prepare;
    }
    if (seq !== 1 || action !== 'init') throw Error();
  }
  if (approvedPlanSha256 && seq > 1 && !state.planned) {
    checkKeys(packet, ['seq', 'action']);
    if (action !== 'plan') throw Error();
    return ['plan', ...common, '--preview'];
  }
  if (state.closing) {
    checkKeys(packet, ['seq', 'action', 'apply']);
    if (action !== 'closeout' || apply !== state.closeoutToken) throw Error();
    return ['finish', ...common, ...(apply ? ['--apply', apply] : ['--preview'])];
  }
  if (action === 'execute' && workflow) {
    checkKeys(packet, ['seq', 'action', 'apply']);
    if (workflow.consumed || (apply !== undefined && (typeof apply !== 'string' || !/^[a-f0-9]{64}$/.test(apply))) ||
        apply !== workflow.token) throw Error();
    if (apply) workflow.consumed = true;
    return ['execute', ...common, '--file', workflow.file, ...(workflow.write ? ['--allow-write'] : []),
      ...(apply ? ['--apply', apply] : ['--preview']), '--', ...workflow.env];
  }
  if (action === 'init' && seq === 1) {
    checkKeys(packet, ['seq', 'action']);
    return ['init'];
  }
  if (action === 'dispatch') {
    checkKeys(packet, ['seq', 'action', 'slots', 'apply', 'group']);
    if (slots !== 1 || !group?.trim() || typeof apply !== 'string' || !/^[a-f0-9]{64}$/.test(apply)) throw Error();
    return null;
  }
  if (action === 'schedule') {
    checkKeys(packet, ['seq', 'action', 'slots', 'apply']);
    if (!Number.isSafeInteger(slots) || slots < 1 ||
        (apply !== undefined && (typeof apply !== 'string' || !/^[a-f0-9]{64}$/.test(apply)))) throw Error();
    return [action, ...common, '--slots', String(slots), ...(apply ? ['--apply', apply] : ['--preview'])];
  }
  if (allowRecord && action === 'record') {
    checkKeys(packet, ['seq', 'action', 'group', 'claimId', 'checks']);
    if (typeof group !== 'string' || !group.trim() || !validCode(claimId)) throw Error();
    return null;
  }
  if (action === 'start' || action === 'finish') {
    checkKeys(packet, ['seq', 'action', 'group', 'claimId']);
    // 群組可用中文名稱；沿用單步命令的非空規則及登記中完全相同的名稱。
    if (typeof group !== 'string' || !group.trim() || !validCode(claimId)) throw Error();
    return [action, ...common, '--group=' + group, '--claim-id=' + claimId];
  }
  throw Error();
}

/** 每行限 16 KiB。僅換行才交付操作，輸入中斷不得把殘餘半行當成寫入要求。 */
async function* lines(input, bounded) {
  let timer;
  /** 只計等待下一筆封包的空閒，執行中的服務及瀏覽器另有自己的期限。 */
  function arm() {
    if (bounded && typeof input.destroy === 'function') {
      timer = setTimeout(() => input.destroy(Error('管線等待逾時')), 180_000);
    }
  }
  const buffer = Buffer.alloc(16384);
  let size = 0;
  try {
    arm();
    for await (const chunk of input) {
      for (const byte of chunk) {
        if (byte === 10) {
          clearTimeout(timer);
          yield buffer.subarray(0, size);
          size = 0;
          arm();
        } else {
          if (size === buffer.length) throw Error();
          buffer[size++] = byte;
        }
      }
    }
    if (size) throw Error();
  } finally { clearTimeout(timer); }
}

/** 先交付完整回執才處理下一行，避免輸出端積壓時繼續領取。 */
function publish(row) {
  return new Promise((resolve, reject) => {
    process.stdout.write(JSON.stringify(row) + '\n', error => error ? reject(error) : resolve());
  });
}

/** 只接受與佇列同一核准版本的單組預覽。保存仍由單步命令重讀原件與核實權杖。 */
function acceptPreview(state, action, result) {
  if (result.approvedPlanSha256 !== state.session.approvedPlanSha256 || result.issue) return false;
  if (action === 'plan') {
    state.planned = result.status === 'planned' && result.groups.length === 1 && result.groups[0].status === 'ready';
    return state.planned;
  }
  if (typeof result.token !== 'string' || !/^[a-f0-9]{64}$/.test(result.token)) return false;
  if (action === 'schedule') return result.selected.length === 1;
  if (result.status !== 'review-required' || !result.eligibleForReview) return false;
  state.closeoutToken = result.token;
  return true;
}

/** 在已核准的一輪內保留調度與寫入權，禁止沿用其他輪的領取碼。 */
async function perform(state, packet, argv, host) {
  const { session, started } = state;
  const { action, group, claimId } = packet;
  let result, code = 0;
  if (action === 'init' && host.registry) {
    const { readRegistry } = await import('./run-registry.mjs');
    readRegistry(host.registry.registryId, session.runId);
    result = { ...host.registry };
  } else if (action === 'prepare') {
    const { prepareEnvironment } = await import('./env-prepare.mjs');
    delete session.prepare;
    if (host.warmUi) {
      const { createUiPool } = await import('./ui-cli-batch.mjs');
      host.pool = createUiPool();
      // 僅啟動空白頁。先交付服務所有權，讓預熱失敗時宿主仍可回收服務。
      host.warming = host.pool.warm().then(() => true, () => false);
    }
    result = await prepareEnvironment(argv);
  } else if (action === 'dispatch') {
    if (state.preview !== packet.apply || state.active) throw Error();
    state.preview = undefined;
    const { dispatchClaim } = await import('./run-dispatch.mjs');
    result = await dispatchClaim(session, packet, host.pipeline && host.registry);
    const id = result.claim.claims[0].claimId;
    started.set(id, group);
    state.active = { group, id };
  } else if (action === 'execute') {
    if (host.pipeline && !state.active) throw Error();
    if (packet.apply && host.warming && !await host.warming) throw Error();
    const { workflowCommand } = await import('./workflow-cli.mjs');
    code = await workflowCommand('run', argv, { started, active: state.active, uiPool: host.pool, emit: row => { result = row; } });
    if (result.status === 'preview') session.workflow.token = result.token;
  } else if (action === 'record') {
    if (started.get(claimId) !== group || (host.pipeline && session.workflow && !session.workflow.consumed)) throw Error();
    const { recordEngineering } = await import('./run-record.mjs');
    result = await recordEngineering(session, packet);
  } else {
    if (host.pipeline && action === 'finish' &&
        (state.active?.id !== claimId || state.active?.group !== group ||
          (session.workflow && !session.workflow.consumed))) throw Error();
    if (host.pipeline && (action === 'start' || (action === 'schedule' &&
        (state.active || packet.slots !== 1 || packet.apply !== undefined)))) throw Error();
    code = runQuery(argv, row => { result = row; });
    if (!code && session.approvedPlanSha256 && !packet.apply && ['plan', 'schedule', 'closeout'].includes(action) &&
        !acceptPreview(state, action, result)) {
      return { seq: packet.seq, code: 1, error: 'preview-mismatch' };
    }
    if (!code && action === 'init') host.registry = { ...result };
    if (!code && action === 'schedule') state.preview = packet.apply ? undefined : result.token;
    if (!code && action === 'start') started.set(claimId, group);
  }
  if (!code && (action === 'finish' || action === 'record')) started.delete(claimId);
  return { seq: packet.seq, code, result };
}

/** 先確認結案成功再發布計時。分析失敗仍交付原結案回執，不能重試已完成的寫入。 */
function analyze(state, row, endedAt) {
  row.finishedAt = endedAt;
  const start = performance.now();
  try {
    state.profile.save();
    row.code = runQuery(['explain', ...state.session.common], result => { row.explain = result; });
  } catch {
    row.code = 2;
    row.error = 'analysis-failed';
  }
  row.explainMs = performance.now() - start;
}

/** 逐輪處理單一 stdin。下一輪從 seq 1 開始，每次結案後銷毀上輪的預覽和執行權。 */
async function consume(host, input, emit) {
  let index = 0, seq = 1, state;
  const grants = host.pipeline && scopeGrants();
  try {
    for await (const line of lines(input, host.pipeline)) {
      const startedAt = new Date().toISOString();
      const session = host.rounds[index];
      if (!session) throw Error();
      const packet = parseEvidence(line);
      if (session.autoExplain && seq === 1 && packet.action !== 'init') throw Error();
      if (host.pipeline) {
        if (packet.runId !== session.runId) throw Error();
        delete packet.runId;
      }
      if (session.stamp && session.stamp !== directoryStamp(session.dir)) throw Error();
      if (!state) {
        if (grants) grants.enter(index);
        state = { session, started: new Map() };
        if (session.autoExplain) {
          const { sessionProfile } = await import('./session-profile.mjs');
          state.profile = sessionProfile(session, index ? 0 : 1);
        }
      }
      host.verifyFinish?.();
      const argv = decode(packet, seq, state);
      const row = await perform(state, packet, argv, host);
      const endedAt = new Date().toISOString();
      if (host.pipeline) row.runId = session.runId;
      const finish = state.profile && packet.action === 'finish' && !row.code;
      if (state.profile && !state.closing && !row.code) {
        state.profile.add(packet, row.result, startedAt, endedAt);
        if (finish) {
          if (session.approvedPlanSha256) {
            grants.leave();
            state.closing = true;
          }
          analyze(state, row, endedAt);
          if (host.pipeline && !row.code && (state.closing || index + 1 < host.rounds.length)) {
            try { host.verifyFinish = pinFinish(row.result); }
            catch { row.code = 2; row.error = 'registry-changed'; }
          }
        }
      }
      await emit(row);
      if (row.code) return row.code;
      if (state.closing ? row.result.status === 'draft-saved' : finish) {
        state = undefined;
        index++;
        seq = 1;
        if (index === host.rounds.length) return 0;
      } else seq++;
    }
    if (host.pipeline || host.rounds[0].autoExplain || host.rounds[0].prepare) throw Error();
    return 0;
  } catch {
    await emit({ seq, code: 2, error: 'session-stopped', ...(host.pipeline && { runId: host.rounds[index]?.runId }) });
    return 2;
  } finally {
    try { await host.pool?.close(); }
    finally { if (grants) grants.restore(); }
  }
}

/** 同輪、同程序的協調端。失敗保留已發布的登記，不跳過預覽、不自動重試或釋放。 */
export async function sessionCommand(args, input = process.stdin, emit = publish) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log('bdd run session --dir DIR --run-id ID [--allow-record] [--auto-explain] [--workflow NAME.json [--allow-write] [--prepare] -- <env options>]\nJSONL stdin: seq (1..256), action (init | prepare | schedule | dispatch | start | execute | record | finish)\n--prepare 限原生 --prewarm 佇列，依序送 init、prepare，核實服務後才繼續。未指定時工作流程只接受 --reuse。\nexecute 先預覽，再以 apply 帶回 token。僅允許同輪借用及一次套用。\nrecord 需要 --allow-record、本管線 start 的 group、claimId 及完整 checks [{id,status}]\n--auto-explain 在第一個 finish 成功後保存計時並回傳分析。');
    return 0;
  }
  return consume({ rounds: [await scope(args)] }, input, emit);
}

/** 單一前景命令控制有界的背景工作端。每輪一組，預先核准的環境才可跨輪交接。 */
export async function pipelineCommand(args, input = process.stdin, emit = publish) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log('bdd run pipeline --rounds 2 --queue JSON [--closeout] [--allow-record] [--auto-explain] [--workflow NAME.json --prepare [--warm-ui] [--allow-write] -- <env options>]\n--queue 接受 2 至 8 組 {dir,runId}。每輪封包帶 runId，依序 init、首輪 prepare、schedule 預覽、dispatch、execute 預覽與套用、record、finish。自動分析預設開啟。\n--closeout 佇列每輪需附 approvedPlanSha256。調度前送 plan 重驗，群組 finish 後送 closeout 預覽，再送 closeout 搭配 apply 權杖保存草稿。\n--warm-ui 僅預熱空白瀏覽器，不重用登入。');
    return 0;
  }
  let options;
  try { options = await pipelineOptions(args, scope); }
  catch { throw Error('多輪參數、私有目錄或環境不符，請檢查 bdd run pipeline --help'); }
  return consume({ ...options, pipeline: true }, input, emit);
}
