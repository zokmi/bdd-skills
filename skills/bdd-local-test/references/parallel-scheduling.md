# 多組依賴與等待診斷

全組預檢或批次 `--templates` 加 `--dispatch-order`，通過才回 dispatchOrder。只反映 dependsOn，仍須核實服務與測資。各組只等必要前置，不等同層全完。按 groupIds 同序取 assignments 或 assignmentPaths。

已有本輪快照且多組可派時，按空缺名額一次取[就緒摘要](run-query.md)，不用另跑排序。快照更新、競爭失敗或席位釋出時重查。

同一輪重啟派工前，先確認既有組別與 attempt，勿重派仍執行的工作。無快照可用全組 `--assignment` 加 `--ready-only` 並按實況重複指定 `--active-group B`、`--completed-group A`。僅將前置交付已核實的組列為完成。回傳可新派的 readyGroups 與仍等前置的 waitingCount，兩者均不含進行中與已完成組。狀態由呼叫端提供，不取代結果審核。

需要查明等待原因才在 `--ready-only` 加 `--show-waiting`。每個等待組的 running 列已派前置，pending 列尚未回報啟動的前置。只列直接相依，已核實完成者省略。

遇到循環時，依錯誤列出的「組別 → 前置組別」查第一條封閉路徑。其他受阻組只列數量。修正後重新核對全組。
