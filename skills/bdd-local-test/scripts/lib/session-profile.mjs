import path from 'node:path';
import { analyzeProfile } from './run-profile.mjs';
import { writeNewFile } from './write-new-file.mjs';

const actions = { init: 'planning', plan: 'planning', prepare: 'serviceReady', schedule: 'planning', dispatch: 'planning',
  start: 'planning', execute: 'planning', record: 'evidence', finish: 'report' };
const stages = { env: 'serviceReady', fixture: 'fixture', api: 'apiAction', ui: 'uiAction' };

/** 以本輪收到首包與完成末包的時刻為界，保留封包間未量測的空窗。 */
export function sessionProfile({ dir, runId }, cliCalls = 1) {
  const counts = { cliCalls };
  const spans = [];
  const data = { version: 1, runId, counts, spans };
  let lastCaseAt;

  /** 只用序號與已知動作代碼識別區段，不帶群組名稱、憑證或業務資料。 */
  function span(name, phase, startedAt, endedAt) {
    spans.push({ id: (spans.length + 1) + '-' + name, phase, startedAt, endedAt });
  }

  return {
    /** 累計管線已處理的封包，不保留輸入內容。 */
    add({ action, apply }, result, startedAt, endedAt) {
      data.startedAt ??= startedAt;
      data.endedAt = endedAt;
      if (action !== 'execute' || !apply) return span(action, actions[action], startedAt, endedAt);

      // 套用只取實際執行的區段，外層處理時間不與子階段重算。
      for (const row of result.results) {
        if (row.status === 'not-run') continue;
        const { kind, status, timings } = row;
        span(kind, stages[kind], row.startedAt, row.endedAt);
        if (kind === 'fixture' && row.counts) {
          for (const key of ['fixtureRequests', 'fixtureReused']) {
            if (Object.hasOwn(row.counts, key)) counts[key] = row.counts[key];
          }
        }
        if (kind === 'ui' && status === 'passed' && Number.isSafeInteger(timings?.loginMs) && timings.loginMs >= 0) {
          counts.logins = (counts.logins ?? 0) + 1;
        }
        if ((kind === 'ui' || kind === 'api') && status === 'passed' && result.status === 'passed') {
          lastCaseAt = row.endedAt;
        }
      }
    },
    /** 核實時間與輪次後才排他發布原件。 */
    save() {
      const summary = analyzeProfile(data, runId);
      writeNewFile(path.join(dir, 'profile.json'), JSON.stringify(data), 0o600);
      if (lastCaseAt) {
        const milestones = { version: 1, runId, lastCaseAt };
        try { writeNewFile(path.join(dir, 'milestones.json'), JSON.stringify(milestones), 0o600); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
      }
      return summary;
    },
  };
}
