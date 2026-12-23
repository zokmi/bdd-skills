# 已就緒工程組的代理排程

在[批次交接](handoff-batch.md)建立票據後、第一次送出前使用。若一個測試程序已能安全跑完同組工程項，沿用原本的合併方式即可。多組必須分開留證、各自啟動測試或分批查回時，才評估重用同一位實測代理與執行端。不可把獨立規劃、審核或寫入角色改派給實測代理。

## 可接續的條件

- 只接收本機本輪已核准、已確認就緒、可獨立執行的純工程組。使用批次原回執和各自 assignment.json 絕對路徑。先依原流程檢查清單、選測和原件，派工前再核實版本。核准清單路徑須為絕對路徑，普通檔案不超過 8 MiB。
- 同一排程限相同目錄、輪次和核准清單，每組一次。每張票據仍有獨立 attempt、計時、結果和證據。須有乾淨工作樹、明確 head 和 serviceVersion，不含憑證、業務資料庫、UI、寫入、資源鎖或外部相依。依賴未解除、手段不同或需要獨占的工作，沿用原流程另派。
- 同一 agent 的組依輸入順序執行。目標、身分、環境或環境引用不同時關閉舊執行端並重開。不同代理依首次出現順序取得空位，有人完成立即補下一位。limit 為宿主可用的代理名額，預設 1，上限 128。執行端僅限本次排程，結束即關閉。

## 宿主接入

主代理一次將同一實測代理已核實的票據與原件位置交給它。宿主已有長駐的可信任 JavaScript 執行環境時，可由同一程序管理多位代理。若只有個別代理能執行腳本，各自啟動一次本組排程且 limit 設為 1，主代理控制名額。不得在派工檔內載入任意腳本。缺少可信接入方式時沿用原有派工。

```js
import { scheduleEngineering } from './scripts/lib/engineering-scheduler.mjs';

const jobs = tickets.map(ticket => ({
  ticket,
  assignmentFile: verifiedAssignments.get(ticket.groupId),
}));
const results = await scheduleEngineering(jobs, {
  limit: availableSlots,
  open: async agent => {
    const worker = await startTrustedWorker(agent);
    return {
      prepare: summary => worker.verifyTarget(summary),
      execute: (ids, summary) => worker.runAndRead(ids, summary),
      close: () => worker.close(),
    };
  },
});
```

範例中的 startTrustedWorker、verifiedAssignments、availableSlots 由宿主提供。open 每次應回傳獨立且可釋放的執行端。prepare 每組都要核實受測版本、服務或 DLL、範圍以及本組原件，異常須拋錯。execute 僅執行指定 ID，按原始報告回傳每項 id、passed 和證據位置。每組使用獨立證據目錄，子程序透過自己的 env 指定 BDD_HANDOFF_DIR 為 summary.workerDir，不修改主程序全域環境。不可共用登入憑證、前組結果或將前組核對視為本組已驗。

排程器已處理 sendHandoff、receiveHandoff 和 runEngineeringBatch，勿再對這些票據重複呼叫。外部代理的初次派送若早於腳本啟動，須另記起點，不能以腳本內的 sendToReceiveMs 推論完整代理啟動時間。

## 結果與失敗

- 回傳順序與輸入相同。rows 是逐項結果。passed 仍須依原流程採納和審核，failed 保留原斷言並關閉執行端，下一個獨立組重開。
- 例外列 blocked 與 stage，清理失敗另查 cleanupFailed。同代理其餘組列 not-started。關閉失敗會保留該名額，其他名額仍可繼續。所有名額都未釋放時，尚未派送的組保留 not-started。宿主若在 open 期間失敗，須自行釋放部分建立的資源。追查原件後依既有接續流程處理，已送出票據不得自動重送。
- reused 表示沿用同一執行端，openMs 量測工廠啟動成本。queueMs 和 finishedMs 分別是從排程開始到準備送出、處理結束的累計毫秒，包含原件核對。未到達該步驟時不填。各組累計時間不可相加。
- 對照既有流程時固定版本、測試 ID、並行名額和程序數。輪換執行順序，暖機另列，同時比較整批完成時間、首案與相鄰組的交接空窗。
