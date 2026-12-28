import { spawn } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { prepareResidentTool } from './resident-job-cache.mjs';

const scope=new AsyncLocalStorage();

/** 僅在同輪的控制端與回退工廠間重用監控程序。每次綁定仍需全新 Job。 */
export function residentJobScope() {
  const state={};
  return {
    /** 只讓建立工作階段的回呼取得這個監控程序。 */
    launch:factory=>scope.run(state,factory),
    /** 關閉後禁止延遲回呼重新建立監控。 */
    async close() {
      state.ended=true;
      await state.monitor?.close();
    },
  };
}

/** 啟動一個不開視窗、一次只接受一個工作端的監控程序。 */
function startMonitor(exe) {
  const guard=spawn(exe,[],{
    cwd:path.dirname(exe), windowsHide:true, stdio:['pipe','pipe','ignore'],
  });
  const release=()=>guard.kill();
  process.prependOnceListener('exit',release);
  const lines=createInterface({input:guard.stdout})[Symbol.asyncIterator]();
  const monitor={guard,lines};
  const exited=new Promise(resolve=>{
    guard.on('error',release);
    guard.once('close',code=>{
      process.removeListener('exit',release);
      monitor.dead=true;
      resolve(code===0);
      if (!monitor.draining) monitor.failure?.();
    });
  });
  guard.stdin.on('error',release);
  /** 關閉輸入管線並驗證退出狀態，異常時不可沿用這個程序。 */
  monitor.close=async()=>{
    const timer=setTimeout(release,3000);
    try {
      guard.stdin.end();
      if (!await exited) throw Error('監控程序未正常結束');
    } finally { clearTimeout(timer); }
  };
  /** 連線狀態不明時以 KILL_ON_JOB_CLOSE 回收，禁止重派命令。 */
  monitor.abort=async()=>{
    release();
    await exited;
  };
  return monitor;
}

/** 只在 Windows 專屬 CLI 開啟前綁定工作端。宿主結束時由 stdin EOF 觸發回收。 */
export async function guardResidentWorker(worker,onFailure,cache,metrics={},mode="diagnostic") {
  if (!['normal','diagnostic'].includes(mode)) throw Error('Job 監控模式不符');
  /** 本次綁定的監控模式，重用時重新指定。 */
  metrics.windowsJobMode=mode;
  const diagnostic=mode==='diagnostic';
  const state=scope.getStore();
  const exe=await prepareResidentTool(cache,metrics);
  const start=performance.now();
  if (!worker.connected || !worker.pid) throw Error('工作端已離線');
  if (state?.ended || state?.monitor?.failure || state?.monitor?.dead) throw Error('監控程序無法借用');
  /** 是否沿用上一組已確認排空的監控程序。 */
  metrics.jobMonitorReused=Boolean(state?.monitor);
  const monitor=state?.monitor??startMonitor(exe);
  if (state) state.monitor=monitor;
  monitor.failure=onFailure;
  monitor.draining=false;
  const {guard,lines}=monitor;
  /** 本輪監控程序編號，用以核對重用與結束。 */
  metrics.jobMonitorPid=guard.pid;
  const timer=setTimeout(()=>guard.kill(),15000);
  try {
    guard.stdin.write(worker.pid+'\n');
    if ((await lines.next()).value!=='pinned') throw Error('無法識別工作端');
    await new Promise((resolve,reject)=>worker.send({probeJob:true},err=>err?reject(err):resolve()));
    guard.stdin.write(diagnostic?'diagnostic\n':'bind\n');
    if ((await lines.next()).value!=='ready') throw Error('無法建立專屬程序群組');
    /** 啟動監控、驗證 IPC 及綁定 Job 的毫秒數。 */
    metrics.jobBindMs=performance.now()-start;
  } catch (error) {
    await monitor.abort();
    throw error;
  } finally { clearTimeout(timer); }

  let checking;
  /** 等到該組控制代碼全釋放，才容許下一個工作端綁定。 */
  async function drain() {
    monitor.draining=true;
    const deadline=setTimeout(()=>guard.kill(),10000);
    try {
      await checking;
      guard.stdin.write('drain\n');
      const count=(await lines.next()).value;
      const trace=(await lines.next()).value;
      if ((await lines.next()).value!=='idle' || !/^\d+$/.test(count)) throw Error('無法確認專屬程序已排空');
      if (!state) await monitor.close();
      const [unknown,dropped,events,chrome,terminalDropped,terminals,exitUtcMs,forced,launcherDropped,launchers,cpuTicks,peakBytes]=JSON.parse(trace);
      if (diagnostic) {
        /** Windows Job 累計核心毫秒與峰值提交量 MiB。 */
        metrics.jobCpuMs=cpuTicks/10000;
        metrics.jobPeakMiB=peakBytes/1048576;
  /** wt.exe 啟動器的超額數，不能視為實際視窗數。 */
        metrics.terminalLauncherDropped=launcherDropped;
        /** 僅收集 Job 內的 wt.exe 直接來源，不推斷系統代開的要求者。 */
        metrics.terminalLauncherStarts=Object.freeze(launchers.map(([pid,parentPid,source,startedUtc])=>
          Object.freeze({pid,parentPid,source,startedUtc})));
      }
      /** 是否在停止命令逾時後成功要求核心終止已核對的 Chrome。 */
      metrics.chromeForced=forced;
      if (chrome && chrome[1]===metrics.serverPid && exitUtcMs>=chrome[2]) {
        /** 主程序實際退出的 UTC 毫秒時間，缺測不補零。 */
        metrics.chromeExitUtcMs=exitUtcMs;
        /** 停止命令寫入完成至 Chrome 主程序退出的毫秒數。 */
        if (exitUtcMs>=metrics.stopUtcMs) metrics.chromeExitMs=exitUtcMs-metrics.stopUtcMs;
      }
      if (chrome && chrome[1]===metrics.serverPid && metrics.listeningUtcMs>=chrome[2]) {
        /** 同一服務啟動的 Chrome 程序建立至服務回報監聽，含 Context 初始化。 */
        metrics.chromeStartupMs=metrics.listeningUtcMs-chrome[2];
      }
      if (diagnostic) {
  /** 超過上限的 Windows Terminal 啟動數。 */
        metrics.terminalDropped=terminalDropped;
        /** 僅此 Job 內的 Windows Terminal 來源，與桌面視窗事件分開記錄。 */
        metrics.terminalStarts=Object.freeze(terminals.map(([pid,parentPid,source,startedUtc])=>
          Object.freeze({pid,parentPid,source,startedUtc})));
      }
      /** 未能辨識名稱的 Job 程序數。 */
      metrics.jobUnidentified=unknown;
      /** 超過記錄上限的 CMD 次數。 */
      metrics.cmdDropped=dropped;
      /** 最多 32 筆 CMD 啟動紀錄，含 PID、父 PID、來源類別及 UTC 啟動時間。 */
      metrics.cmdStarts=Object.freeze(events.map(([pid,parentPid,source,startedUtc])=>
        Object.freeze({pid,parentPid,source,startedUtc})));
      monitor.failure=undefined;
      return Number(count);
    } catch (error) {
      await monitor.abort();
      throw error;
    } finally { clearTimeout(deadline); }
  }
  /** 僅接受本次綁定且尚未排空的服務，禁止舊回呼影響下一組。 */
  drain.releaseChrome=()=>{
    if (monitor.failure===onFailure && !monitor.draining && !monitor.dead && metrics.serverPid>0) {
      guard.stdin.write('release '+metrics.serverPid+'\n');
    }
  };
  /** 關閉等待期間查詢核心退出時間，與排空回覆循序讀取。 */
  drain.browserExit=()=>{
    if (monitor.failure!==onFailure || monitor.draining || monitor.dead || !metrics.serverPid) return;
    if (checking) return checking;
    guard.stdin.write('status '+metrics.serverPid+'\n');
    checking=lines.next().then(({value})=>{
      if (!/^exit [0-9]+ (0|[1-9][0-9]*:[0-9]+)$/.test(value)) throw Error('瀏覽器退出查詢回執不符');
      const [,time,consoleId]=value.split(' ');
      /** 只記錄曾核對通過的主控台宿主，不以此推測視窗顯示。 */
      if (diagnostic && consoleId!=='0') metrics.jobConsoleVerified=true;
      return {exited:Number(time),consoleId};
    }).finally(()=>{ checking=undefined; });
    return checking;
  };
  return drain;
}
