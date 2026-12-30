import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { parseEvidence } from './assessment-input.mjs';
import { checkKeys } from './run-profile.mjs';
import { validCode } from './run-handoff.mjs';
import { requireUniqueReceiptOptions } from './receipt-options.mjs';

/** 從預熱身分組裝唯讀借用參數，工作清單不能改動服務來源。 */
export function borrowArgs({ origin, ...identity }) {
  return ['--url', origin + '/health', '--expect', 'ready', '--verified', 'native', '--reuse', JSON.stringify(identity)];
}

/** 在第一次登記前固定佇列與工作目錄。每輪使用自己的原件，不接受封包指定目錄。 */
export async function pipelineOptions(args, scope) {
  const flag = { type: 'boolean' }, text = { type: 'string' };
  const options = { rounds: text, queue: text, 'allow-record': flag, 'allow-write': flag,
    'warm-ui': flag, 'auto-explain': flag, prepare: flag, workflow: text, closeout: flag };
  const split = args.indexOf('--');
  const { tokens, values } = parseArgs({ args: split < 0 ? args : args.slice(0, split), options, tokens: true });
  requireUniqueReceiptOptions(tokens, Object.keys(options));
  const workflow = values.workflow !== undefined;
  if (!/^[2-8]$/.test(values.rounds) || !values.queue || workflow !== !!values.prepare ||
      workflow !== (split >= 0) || (!workflow && (values['allow-write'] || values['warm-ui']))) {
    throw Error('請提供 2 至 8 輪及對應清單。工作流程須搭配 --prepare 和原生預熱參數');
  }
  const queue = parseEvidence(Buffer.from(values.queue));
  if (!Array.isArray(queue) || queue.length !== Number(values.rounds)) throw Error('輪數與清單不符');
  const service = args.slice(split + 1);
  let prewarm;
  if (workflow) {
    const { environmentOptions } = await import('./env-prepare.mjs');
    prewarm = environmentOptions(service).prewarm;
    if (prewarm?.length !== queue.length) throw Error('預熱服務數量不符');
  }
  const ids = new Set(), dirs = new Set(), rounds = [];
  for (const [index, entry] of queue.entries()) {
    checkKeys(entry, values.closeout ? ['runId', 'dir', 'approvedPlanSha256'] : ['runId', 'dir']);
    const { runId, dir, approvedPlanSha256 } = entry;
    if (values.closeout && (typeof approvedPlanSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(approvedPlanSha256))) {
      throw Error('整輪結案必須逐輪指定核准計畫摘要');
    }
    if (!validCode(runId) || ids.has(runId) || typeof dir !== 'string' || !dir.trim() ||
        (workflow && prewarm[index].runId !== runId)) throw Error('輪次代碼、順序或目錄不符');
    const argv = ['--dir', dir, '--run-id=' + runId, '--auto-explain'];
    if (values['allow-record']) argv.push('--allow-record');
    if (workflow) {
      argv.push('--workflow', values.workflow);
      if (values['allow-write']) argv.push('--allow-write');
      if (!index) argv.push('--prepare', '--', ...service);
      else argv.push('--', ...borrowArgs(prewarm[index]));
    }
    const round = await scope(argv);
    if (values.closeout) round.approvedPlanSha256 = approvedPlanSha256;
    const key = process.platform === 'win32' ? round.dir.toLowerCase() : round.dir;
    if (dirs.has(key)) throw Error('輪次不得共用目錄');
    ids.add(runId);
    dirs.add(key);
    rounds.push(round);
  }
  return { rounds, warmUi: !!values['warm-ui'] };
}

/** 確認已固定的目錄仍指向同一位置，避免稍後一輪誤用其他輪次的資料。 */
export function directoryStamp(dir) {
  const stat = fs.lstatSync(dir, { bigint: true });
  if (!stat.isDirectory() || fs.realpathSync.native(dir) !== dir) throw Error('輪次目錄已變更');
  return [stat.dev, stat.ino].join('/');
}

const grantKey = /^BDD_(?:API|UI|FIXTURE)_/i;
const nextKey = /^BDD_ROUND_/i;
let busy = false;

/** CLI 單執行緒逐輪裝入獨立授權。預先移除未來輪次環境，不能沿用首輪授權。 */
export function scopeGrants() {
  if (busy) throw Error('已有多輪管線執行中');
  busy = true;
  const saved = Object.entries(process.env).filter(([name]) => grantKey.test(name) || nextKey.test(name));
  /** 僅更換 BDD 測試授權，不接受任意環境覆寫。 */
  function clear() {
    for (const key of Object.keys(process.env)) if (grantKey.test(key) || nextKey.test(key)) delete process.env[key];
  }
  return {
    /** 首輪沿用現有設定。第二輪起僅讀指定序號的授權。 */
    enter(index) {
      clear();
      const prefix = 'BDD_ROUND_' + (index + 1) + '_';
      for (const [key, value] of saved) {
        if (!index && grantKey.test(key)) process.env[key] = value;
        if (index && key.startsWith(prefix)) {
          const name = 'BDD_' + key.slice(prefix.length);
          if (grantKey.test(name)) process.env[name] = value;
        }
      }
    },
    /** 群組完成即卸下授權，整輪預覽與保存不需帳密。 */
    leave: clear,
    /** 任何失敗或輸入中斷均還原呼叫端環境。 */
    restore() {
      clear();
      for (const [key, value] of saved) process.env[key] = value;
      busy = false;
    },
  };
}
