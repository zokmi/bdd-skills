import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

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

/** 限讀本機普通小檔，任何破損都不允許放行。 */
function read(file) {
  const stat = fs.lstatSync(file);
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

/** 供預先啟動的實測端等候同輪訊號。收到後仍須核對實際環境及執行權。 */
export async function waitForUiPreparation(ticket, timeoutMs = 120000, signal, requireAgent = false) {
  const expected = { ...ticket };
  verify(expected);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 3600000) throw Error('UI 等待時間不符');
  const names = requireAgent ? ['finished.json', 'agent.json'] : ['finished.json'];
  const deadline = performance.now() + timeoutMs;
  let remaining = timeoutMs;
  while (remaining > 0) {
    signal?.throwIfAborted();
    let ready = true;
    for (const name of names) {
      const file = path.join(expected.dir, name);
      if (!fs.lstatSync(file, { throwIfNoEntry: false })) {
        ready = false;
        continue;
      }
      verify(expected);
      const receipt = read(file);
      if (receipt?.nonce !== expected.nonce || receipt.agent !== (name === 'agent.json' ? true : undefined)) throw Error('UI 準備回執不符');
      if (receipt.status !== 'ready') throw Error('UI 前置阻塞');
    }
    if (ready) return { status: 'ready' };
    await delay(Math.min(100, remaining), undefined, { signal });
    remaining = deadline - performance.now();
  }
  throw Error('UI 準備逾時');
}
