import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { profileWorker } from './run-profile.mjs';

const keys = ['runId', 'groupId', 'attempt', 'session', 'version'];

/** 用本輪組別與次數定位準備目錄，禁止以外部文字直接拼接路徑。 */
function folder(scope) {
  const { runId, groupId, attempt } = scope;
  if (!Number.isSafeInteger(attempt) || attempt < 1 ||
      ![runId, groupId, scope.version].every(s => typeof s === 'string' && /^[a-zA-Z0-9_.-]{1,128}$/.test(s)) ||
      typeof scope.session !== 'string' || !/^[a-zA-Z0-9_-]{1,96}$/.test(scope.session)) throw Error('無效的 UI 準備身分');
  return 'ui-' + createHash('sha256').update(JSON.stringify([runId, groupId, attempt])).digest('hex');
}

/** 在已核准的本機輪次中建立一次性準備紀錄，只保留核對所需代碼。 */
export function createUiPreparation(root, scope) {
  if (!fs.lstatSync(root).isDirectory() || Object.keys(scope).some(key => !keys.includes(key))) throw Error('UI 準備欄位或目錄不符');
  const dir = path.resolve(root, folder(scope));
  fs.mkdirSync(dir, { mode: 0o700 });
  const ticket = { ...scope, dir, nonce: randomUUID() };
  fs.writeFileSync(path.join(dir, 'start.json'), JSON.stringify(ticket), { mode: 0o600, flag: 'wx' });
  return Object.freeze(ticket);
}

/** 限讀本機普通小檔，同一次查詢可沿用剛取得的狀態。 */
function read(file, stat = fs.lstatSync(file)) {
  if (!stat.isFile() || stat.size > 8192) throw Error('UI 準備原件不符');
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { throw Error('無法解析 UI 準備原件'); }
}

/** 核對獨立交付的本組票據及版本，不以檔案存在推定就緒。 */
function verify(ticket) {
  if (!path.isAbsolute(ticket.dir) || path.basename(ticket.dir) !== folder(ticket) ||
      !fs.lstatSync(ticket.dir).isDirectory() || typeof ticket.nonce !== 'string' || !ticket.nonce) throw Error('UI 準備目錄不符');
  const start = read(path.join(ticket.dir, 'start.json'));
  if ([...keys, 'dir', 'nonce'].some(key => ticket[key] !== start[key])) throw Error('UI 準備身分不符');
}

/** 環境負責者一次發布完成或阻塞，競爭時不覆寫已發布的狀態。 */
export function finishUiPreparation(ticket, status) {
  publish(ticket, status, 'finished.json');
}

/** 實測代理核對本組派工後單次接手或拒絕，不代替環境就緒。 */
export function acknowledgeUiAgent(ticket, status) {
  publish(ticket, status, 'agent.json');
}

/** 限單一宿主取得本次預啟動權，重跑必須另開 attempt。 */
export function claimUiSession(ticket) {
  verify(ticket);
  fs.writeFileSync(path.join(ticket.dir, 'claimed'), '', { flag: 'wx', mode: 0o600 });
}

/** 原子發布各自的回執，避免以環境回執代替代理接手。 */
function publish(ticket, status, name) {
  verify(ticket);
  if (!['ready', 'blocked'].includes(status)) throw Error('未知的 UI 準備狀態');
  const temp = path.join(ticket.dir, randomUUID() + '.tmp');
  const receipt = { nonce: ticket.nonce, status };
  if (name === 'agent.json') receipt.agent = true;
  fs.writeFileSync(temp, JSON.stringify(receipt), { flag: 'wx', mode: 0o600 });
  try { fs.linkSync(temp, path.join(ticket.dir, name)); }
  finally { fs.unlinkSync(temp); }
}

/** 監聽只用來提早喚醒。事件遺漏或不支援時，仍以原輪詢上限重讀原件。 */
function receiptWakeup(dir, signal) {
  let watcher, wake;
  /** 停用失效的監聽並清除目前的計時器與取消回呼。 */
  function close() {
    watcher?.close();
    watcher = undefined;
    wake?.();
  }
  try {
    watcher = fs.watch(dir);
    watcher.on('change', (_event, file) => {
      if (!file || file === 'finished.json' || file === 'agent.json') wake?.();
    });
    watcher.on('error', close);
  } catch { close(); }
  return {
    close,
    /** 只保留一個等待者，喚醒後由外層重查身分、期限與狀態。 */
    wait(ms) {
      return new Promise(resolve => {
        const timeout = setTimeout(done, Math.min(100, ms));
        /** 事件、逾時或中止都解除本次等待。 */
        function done() {
          clearTimeout(timeout);
          signal?.removeEventListener('abort', done);
          wake = undefined;
          resolve();
        }
        wake = done;
        signal?.addEventListener('abort', done, { once:true });
        if (signal?.aborted) done();
      });
    },
  };
}

/** 供預先啟動的實測端等候同輪訊號。收到後仍須核對實際環境及執行權。 */
export async function waitForUiPreparation(ticket, timeoutMs = 120000, signal, requireAgent = false) {
  const expected = { ...ticket };
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 3600000) throw Error('UI 等待時間不符');
  const names = requireAgent ? ['finished.json', 'agent.json'] : ['finished.json'];
  const deadline = performance.now() + timeoutMs;
  /** 檔案通知不可代替回執。即使一方尚未就緒，也要立即處理另一方的阻塞。 */
  function inspect() {
    signal?.throwIfAborted();
    verify(expected);
    let missing;
    for (const name of names) {
      const file = path.join(expected.dir, name);
      const stat = fs.lstatSync(file, { throwIfNoEntry:false });
      if (!stat) {
        missing ??= name;
        continue;
      }
      const receipt = read(file, stat);
      if (receipt?.nonce !== expected.nonce || receipt.agent !== (name === 'agent.json' ? true : undefined)) throw Error('UI 準備回執不符');
      if (receipt.status !== 'ready') throw Error('UI 前置阻塞');
    }
    return missing;
  }
  const first = inspect();
  if (!first) return { status:'ready' };
  const listener = receiptWakeup(expected.dir, signal);
  /** 註冊後立即再查，涵蓋第一次讀取與建立監聽之間的發布。 */
  async function wait(missing, measuring) {
    while (missing) {
      signal?.throwIfAborted();
      if (performance.now() >= deadline) throw Error('UI 準備逾時');
      if (!measuring && missing === 'agent.json') return profileWorker('agentReceipt', () => wait(missing, true));
      await listener.wait(deadline - performance.now());
      signal?.throwIfAborted();
      if (performance.now() >= deadline) throw Error('UI 準備逾時');
      missing = inspect();
    }
    return { status:'ready' };
  }
  try {
    if (first === 'agent.json') return await profileWorker('agentReceipt', () => wait(inspect(), true));
    return await wait(inspect(), false);
  }
  finally { listener.close(); }
}
