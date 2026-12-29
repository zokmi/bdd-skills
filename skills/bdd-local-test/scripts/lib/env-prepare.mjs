import { get } from 'node:http';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { parseEvidence } from './assessment-input.mjs';
import { requireUniqueReceiptOptions } from './receipt-options.mjs';
import { assertSlotIp } from './routing.mjs';
import { validCode } from './run-handoff.mjs';
import { checkKeys } from './run-profile.mjs';
import { startService } from '../../../bdd-environment-prepare/scripts/start-service.mjs';
import { checkPrewarmPolicy, parsePrewarmQueue } from '../../../bdd-environment-prepare/scripts/prewarm-queue.mjs';

const string = { type: 'string' };
const many = { ...string, multiple: true };
const options = {
  mode: string, dir: string, url: string, expect: string, verified: string, native: string,
  prewarm: string, 'prewarm-policy': string,
  requires: many, project: string, service: string, file: many, target: string,
  path: many, timeout: string, 'max-timeout': string, 'cpu-limit': string, 'cpu-wait': string,
  'port-wait': string, probe: { type: 'boolean' }, 'hot-reload': { type: 'boolean' },
};

const usage = `bdd env prepare --url <loopback URL> --expect <text> [options]
  --dir <服務目錄>  --path <同源路徑，可重複>  --mode auto|native|docker|podman
  --verified native|docker|podman|external  僅借用已核實的既有服務
  --reuse <JSON>  僅搭配 --verified、--url http://127.0.0.N:port/health、--expect ready
                  核對 runId、version、databaseTarget、instance，只查詢一次，失敗即停
  --native <JSON argv>  --requires <必要檔案，可重複>
  --prewarm <JSON array>  原生服務的預熱佇列，限支援調度協定的程式，須指定首輪 /health 及 --expect ready
  --prewarm-policy ready|handoff|staged  限搭配 --prewarm
                  就緒時（預設）、確認接續後或本輪空資源建好且尚未啟用時預熱
  --project <專案>  --service <服務>  --file <Compose 檔案，可重複>  --target <容器埠>
  --timeout <秒>  --max-timeout <秒>  --cpu-limit <百分比>  --cpu-wait <秒>  --port-wait <秒>
  --probe  檢查後停止本次啟動的服務    --hot-reload  保留原掛載與監看設定`;

/** 在解析前識別借用模式，避免解析錯誤回顯外部參數。 */
function isReuse(arg) {
  return typeof arg === 'string' && (arg === '--reuse' || arg.startsWith('--reuse='));
}

/** 只接受宿主核實過的隔離服務與四個公開識別欄位，預覽不連線。 */
function reuseOptions(args) {
  try {
    const allowed = { url: string, verified: string, expect: string, reuse: string };
    const { values, tokens } = parseArgs({ args, options: allowed, tokens: true });
    requireUniqueReceiptOptions(tokens, Object.keys(allowed));
    const { url, verified, expect, reuse } = values;
    const target = new URL(url);
    assertSlotIp(target.hostname);
    if (tokens.length !== 4 || target.protocol !== 'http:' || Number(target.port) < 1024 ||
        url !== target.origin + '/health' || expect !== 'ready' ||
        !['native', 'docker', 'podman', 'external'].includes(verified)) throw Error();
    const identity = parseEvidence(Buffer.from(reuse));
    checkKeys(identity, ['runId', 'version', 'databaseTarget', 'instance']);
    const { runId, version, databaseTarget, instance } = identity;
    if (![runId, version, databaseTarget].every(validCode) || typeof instance !== 'string' ||
        !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(instance)) throw Error();
    values.reuse = identity;
    return values;
  } catch {
    throw Error('借用參數無效，請核對 --url、--verified、--expect ready 與 --reuse 身分');
  }
}

/** 直連一次健康端點，限制回應大小及三秒上限。預熱時不得超過剩餘啟動時間。 */
async function borrowEnvironment({ url, verified, reuse }, remainingMs = 3000) {
  const start = performance.now();
  try {
    const response = await new Promise((resolve, reject) => {
      const signal = AbortSignal.timeout(Math.min(3000, remainingMs));
      const request = get(url, { agent: false, signal, maxHeaderSize: 4096 }, resolve);
      request.once('error', reject);
      request.once('upgrade', (_, socket) => {
        socket.destroy();
        reject(Error());
      });
    });
    try {
      const headers = response.headersDistinct;
      const type = headers['content-type'];
      if (response.statusCode !== 200 || headers.location || headers['set-cookie'] || headers['content-encoding'] ||
          type?.length !== 1 || !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(type[0])) throw Error();
      let size = 0;
      const chunks = [];
      for await (const chunk of response) {
        size += chunk.length;
        if (size > 4096) throw Error();
        chunks.push(chunk);
      }
      if (!isDeepStrictEqual(parseEvidence(Buffer.concat(chunks)), { ready: true, ...reuse })) throw Error();
    } finally { response.destroy(); }
  } catch {
    throw Error('無法核實借用服務的就緒狀態與身分，已停止借用');
  }
  const elapsed = Math.round(performance.now() - start);
  return { mode: verified, ownership: 'borrowed', reused: true, identity: reuse, status: [200],
    attempts: 1, firstHttpMs: elapsed, readyMs: elapsed, totalMs: elapsed };
}

/** 借用與啟動各自解析允許的旗標，除可重複的檔案與路徑外，拒絕同名覆寫。 */
export function environmentOptions(args) {
  if (!Array.isArray(args)) throw new Error('Expected environment arguments');
  if (args.some(isReuse)) return reuseOptions(args);
  const { values, tokens } = parseArgs({ args, options, tokens: true });
  requireUniqueReceiptOptions(tokens, Object.keys(options).filter(key => !options[key].multiple));
  checkPrewarmPolicy(values['prewarm-policy'], values.prewarm !== undefined);
  if (values.prewarm !== undefined) {
    try {
      const queue = parsePrewarmQueue(values.prewarm);
      if (values.mode !== 'native' || !values.native || values.verified !== undefined || values.probe ||
          values.url !== queue[0].origin + '/health' || values.expect !== 'ready') throw Error();
      values.prewarm = queue;
    } catch {
      throw Error('預熱佇列、原生啟動參數或首輪身分不符');
    }
  }
  return values;
}

/** 供整輪準備共用，指定借用時任何失敗都不得改走啟動流程。 */
export async function prepareEnvironment(args) {
  const values = environmentOptions(args);
  if (values.reuse) return borrowEnvironment(values);
  if (!values.prewarm) return startService(values);
  const [{ origin, ...reuse }] = values.prewarm;
  // 由啟動者在發布前核對首輪。後續輪次仍須由主控查證實際擁有者及授權。
  return startService(values, remainingMs =>
    borrowEnvironment({ url: origin + '/health', verified: 'native', reuse }, remainingMs));
}

/** 處理 bdd env 子命令，僅在準備及清理成功後輸出單一 JSON 回執。 */
export async function envCommand([command, ...args]) {
  if (command === '--help' || command === '-h' ||
      (command === 'prepare' && !args.some(isReuse) && args.some(arg => arg === '--help' || arg === '-h'))) {
    console.log(usage);
    return 0;
  }
  if (command !== 'prepare') throw new Error('Expected bdd env prepare. See bdd env --help');
  console.log(JSON.stringify(await prepareEnvironment(args)));
  return 0;
}
