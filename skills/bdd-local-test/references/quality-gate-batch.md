# 同一張單的本次回饋

`--issue <單號>` 預設 `--issue-scope batch`。固定回饋來源（註記、條號或修正清單）與候選版本，將本批 diff 對到情境、工程檢查與必要回歸。以情境 ID 記錄對照。移除舊工單標籤會改變情境原文，該批仍列為異動。

- **同單下一批**傳 `--previous-verification <上批 verification.json>`。工具讀完整歷程的最後一輪，逐檔比對兩次工作樹；同 HEAD 中已還原的檔案也算異動。交接可依原輪回執[選讀 snapshot](verification-round.md)核對單號、tree、ref 及輸出位置。
- **首次規劃或前批測固定 commit** 用 `--base <回饋前的 commit>`，與上一選項擇一。快照遺失或只剩雜湊時，先用可追溯的舊差異找回實測內容，無法區分的部分標待釐清。

```sh
node "<skill 目錄>/scripts/bdd.mjs" quality-plan --repo <工作區> --previous-verification "<上批>/verification.json" --issue 5410 --run-id "5410-R2" --output "<本批>/quality-plan.json" --review-reason "核對金額修正及匯出呼叫端" --static-passed --impact-complete --impact-scenario "src/orders/calc.ts=OR-07" --impact-scenario "src/orders/calc.ts=EX-03"
```

- Feature 依編號比對情境、標籤、步驟及範例列，選出新增或改動者，包括新檔可索引的情境。同檔跨批可用上批快照區分。共用前置改動、刪除情境或範圍不明時，讀全文並用 `--impact-scenario "異動路徑=現行情境編號"` 列全受影響者。
- 程式與設定逐檔映射直接影響及必要回歸，含跨模組依賴。其他批次混在 diff 時，用已核對的 `--batch-path` 限定，每個選入的行為檔和 Feature 都明列映射。歷史、`@core`、`@P0` 依實際依賴納入。`batchMappings` 保存人工映射。
- 選測檔寫到既有 Git 忽略目錄或 checkout 外的新檔，保存 `runId`、單號、基準、候選與情境。以回執絕對路徑及 SHA-256 填入核准清單 `selections`。補回歸時更新來源映射，另存新檔送審。
- 映射缺漏、外溢未確認或靜態檢查失敗時，依 `bddStatus: BLOCKED` 的 `blockers` 補正後重建。預設 MEDIUM；高風險用 `--review-risk HIGH` 與 `--review-reason` 說明。
- 例如前批驗列表排序，本批修下載欄位，先驗下載及匯出；本次若改到共用排序才加列表回歸。前批失敗或阻塞項目在本批修正、解除相關阻塞、涉及同路徑或指定複測時重開，其餘保留原輪與狀態。四項結果只計本批核准清單。

整單驗收改用 `--issue-scope issue`，逐條核對原單及後續有效要求。HIGH、PR、Release 或明確全套要求適用 FULL，要求全套時傳 `--full` 並記錄擴大理由。[整單選測](quality-gate-issue.md)
