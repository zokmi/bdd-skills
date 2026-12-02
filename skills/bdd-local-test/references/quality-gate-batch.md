# 同一張單的本次回饋

提供 `--issue <單號>` 時，預設採 `--issue-scope batch`。同單下一批優先傳入 `--previous-verification <上批 verification.json>`，用上批最後一輪實測時保存的工作樹逐檔比對目前工作樹。即使兩批 HEAD 相同，還原到 HEAD 的檔案也會進入差異。首次規劃或前批測的是明確的 commit 時，可用 `--base <回饋前的 commit>`。二者擇一。交接或排查上批快照時，可依原輪回執[選讀 snapshot](verification-round.md)核對單號、tree、ref 與輸出位置；選測仍傳入完整歷程，使用其最後一輪。舊紀錄只有雜湊或本機快照已不可取得時，請先找到實際受測內容，再決定基準。

先固定本批回饋來源（註記、指定條號或修正清單）與候選版本，把回饋及 diff 對到情境、工程檢查與必要回歸。`@#單號` 只定位歷史情境；前批只剩雜湊時可用可追溯的舊差異重建，仍無法拆分的部分標待釐清。

```sh
node "<skill 目錄>/scripts/bdd.mjs" quality-plan --repo <工作區> --previous-verification "<上批>/verification.json" --issue 5410 --run-id "5410-R2" --output "<本批>/quality-plan.json" --review-reason "核對金額修正及匯出呼叫端" --static-passed --impact-complete --impact-scenario "src/orders/calc.ts=OR-07" --impact-scenario "src/orders/calc.ts=EX-03"
```

- 計畫依編號比對基準版本與目前 Feature 的情境、標籤、步驟及範例列，選出新增或改動的情境。新增 Feature 可選出其中已索引的情境。改動共用前置條件、刪除情境或無法可靠辨識範圍時，檢閱全文，以 `--impact-scenario "異動路徑=現行情境編號"` 列出所有受影響的現行情境。
- 將選測檔寫入已存在、由 Git 忽略的本輪輸出目錄，或 checkout 以外的新檔。命令回傳可直接放進核准清單 `selections` 的絕對路徑與 SHA-256。選測檔保存 `runId`、單號、基準、候選版本與選出的情境。補入回歸時更新來源映射、另存選測檔，再交審核。
- 若同一差異還混入其他批次，可用已核對的 `--batch-path` 限定路徑，對每個選入的行為檔和 Feature 明列 `--impact-scenario`。使用上批快照可直接辨識同一 Feature 內本批改動的情境。
- 程式、設定及其他行為異動，以同一參數逐項連到直接影響及必要回歸。相依情境可來自其他模組；上例只選取計算與匯出這兩個已核對的情境。同單歷史情境、`@core` 或 `@P0` 依本批實際依賴加入映射。輸出的 `batchMappings` 保留人工核對的映射。
- 缺少影響映射、尚未確認外溢範圍或靜態檢查未通過時，`bddStatus` 為 `BLOCKED`，依 `blockers` 補正後重新產生清單。批次預設風險為 MEDIUM。確認高風險時明確傳入 `--review-risk HIGH` 並在 `--review-reason` 說明，或依使用者要求傳入 `--full` 執行完整驗證。

例如同單前批已驗證列表排序，本批回報下載檔欄位錯誤，先驗下載欄位及受影響的匯出路徑。若兩者共用本次修改的排序邏輯，把受影響的列表情境列為回歸並記明原因。前批失敗或阻塞項目在本批再次修正、解除相關阻塞、影響相同路徑或被指定複測時重開。其餘保留原輪次與狀態，本批的通過、失敗、阻塞及未執行只計核准清單。

明確要整單驗收時配合 `--issue <單號> --issue-scope issue` 找候選，再逐條核對原單及後續仍有效的驗收要求。要求全套時使用 `--full`。經審查判為 HIGH（例如共用核心的風險無法控制）、PR、Release 或明確全套要求適用 FULL，記錄擴大的理由及實際範圍。
