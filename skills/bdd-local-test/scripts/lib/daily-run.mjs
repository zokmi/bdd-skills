import { createProfile, withProfile } from './run-profile.mjs';
import { runUiStrategies } from './ui-strategy.mjs';
import { runReadGroups } from './read-groups.mjs';
import { fixtureBatch } from './fixture-batch.mjs';
import { createHandoffs } from './run-handoff.mjs';

/** 在具名 CLI 中依序核對同頁公開文字，錯誤時不回傳頁面內容。 */
async function observe(page, url, checks, first, isolated) {
  if (first && isolated && (page.url() !== 'about:blank' || page.context().pages().length !== 1 ||
      (await page.context().cookies()).length)) throw Error('blank');
  if (first) await page.goto(url);
  const rows = [];
  for (const { id, role, text } of checks) {
    if (page.url() !== url) throw Error('target');
    const actual = await page.getByRole(role).innerText();
    if (page.url() !== url) throw Error('target');
    if (actual !== text) throw Error('mismatch-' + id);
    rows.push({ id, actual });
  }
  return rows;
}

/** 限核准的本機匿名靜態頁。只合併相鄰文字讀取，不跨導覽或操作。 */
function planReads(url, checks, isolated = false) {
  if (typeof url !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+\/[a-zA-Z0-9_./-]*$/.test(url) ||
      new URL(url).href !== url || !Array.isArray(checks) || !checks.length || checks.length > 128) {
    throw Error('唯讀目標或數量不符');
  }
  const ids = new Set(), batches = [];
  for (const row of checks) {
    const { id, role, text } = row;
    if (Object.keys(row).sort().join() !== 'id,role,text' || typeof id !== 'string' ||
        !/^[a-zA-Z0-9_-]{1,64}$/.test(id) || ids.has(id) || !['heading','status'].includes(role) ||
        typeof text !== 'string' || text.length > 512) throw Error('唯讀斷言不符');
    ids.add(id);
    if (batches.length && batches.at(-1).length < 8) batches.at(-1).push(row);
    else batches.push([row]);
  }
  return batches.map((rows, index) => {
    const source = 'async page => (' + observe.toString() + ')(page,' + JSON.stringify(url) + ',' + JSON.stringify(rows) + ',' + (index === 0) + ',' + isolated + ')';
    if (source.length > 14000) throw Error('請拆分過長的唯讀區段');
    return { rows, source };
  });
}

/** 從選測到審核由同一宿主包住整輪。保存失敗不改寫結果或遮蔽原始例外。 */
export async function runDaily({ dir, runId }, operation) {
  if (typeof runId !== 'string' || !runId.trim() || typeof dir !== 'string' || !dir.trim()) throw Error('缺少本輪設定');
  const timer = createProfile(runId);
  let sequence = 0, result, profile = null;
  const counts = {};
  /** 自動編號，避免把業務識別或參數寫入計時檔。 */
  const phase = (kind, task) => timer.measure('op-' + ++sequence, kind, task);
  /** 登記實際送給具名執行器的呼叫，包含失敗。 */
  function call(cli, ...args) {
    counts.cliCalls = (counts.cliCalls ?? 0) + 1;
    return cli(...args);
  }
  /** 使用宿主已核准的全新匿名工作階段，保留逐條實際值供留證。 */
  async function readText({ url, checks, cli }) {
    const plan = planReads(url, structuredClone(checks));
    return executeReads(plan, (source) => call(cli, 'run-code', source));
  }
  /** 每段只送一次，最後一段可由隔離執行端在回覆前一併釋放 Context。 */
  function executeReads(plan, send) {
    return phase('uiAction', async () => {
      const results = [];
      for (const [index, { rows, source }] of plan.entries()) {
        try {
          const reply = await send(source, index === plan.length - 1);
          let values = reply?.result;
          if (typeof values === 'string') {
            try { values = JSON.parse(values); }
            catch { throw Error('唯讀回執格式錯誤'); }
          }
          if (reply?.isError || !Array.isArray(values) || values.length !== rows.length) throw Error('唯讀回執不完整');
          const verified = rows.map(({ id, text }, i) => {
            if (values[i]?.id !== id || values[i].actual !== text) throw Error('唯讀回執不符');
            return { id, actual: values[i].actual };
          });
          results.push(...verified);
        } catch (cause) {
          const error = new Error('唯讀區段 ' + (index + 1) + ' 中止：' + (cause?.message ?? '操作失敗'), { cause });
          error.completed = results;
          error.unconfirmed = plan.slice(index).flatMap(batch => batch.rows.map(row => row.id));
          throw error;
        }
      }
      return results;
    });
  }
  /** 只用本輪計時與已核准的固定文字執行器。 */
  const readGroups = options => runReadGroups(options, { runId, phase, call, planReads, executeReads });
  /** 只接受本輪私有目錄與固定輪次，建立票據不等同已派工。 */
  const handoffs = file => phase('handoff', () => createHandoffs(dir,runId,file));
  const fixtures = fixtureBatch(phase,counts);
  try {
    result = await withProfile(phase, () => operation({ phase, call, readText, readGroups, fixtures, handoffs, ui:runUiStrategies }));
  } finally {
    try { profile = timer.save(dir, counts); }
    catch { console.warn('本輪計時未保存，請列為缺項，勿重送操作'); }
  }
  return { result, profile };
}
