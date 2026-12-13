# 主代理彙整各組實測結果

## 主代理採納條件

- 工具逐組核對契約、派工身分、repo、HEAD、服務版本與網址。先查情境集合、kind、工程檢查與 verification 計數，再查修改權、歷史 Feature、證據隔離與圖片遮罩雜湊。
- 缺漏或不可採納列未執行。不同 repo／版本分列，linked worktree 同 Feature 與 ID 去重。跨組重複、多版本或 dirty 工作區須人工處理。
- `eligibleForReview=true` 表示所有項目通過且可送審。主代理仍須審閱證據、資料庫安全、依賴解除、服務現行版本與最終整合。all pass 與 issue 回寫授權依原流程。`resource-release` 只驗格式，重啟或清理前依[停止確認](parallel-resource-release.md)核對 requestId、停止要求與實際釋放。

## Schema 與唯讀彙整

需要 Node.js 與 Git。[assignment](../schemas/assignment.schema.json)、[result](../schemas/result.schema.json)、[resource-release](../schemas/resource-release.schema.json) 為自包含 draft 2020-12 Schema。[核准清單 Schema](../schemas/approved-plan.schema.json) 共用派工情境欄位，`parallel-plan`、`parallel-summary` 使用內附驗證器。

每組只傳採用的 attempt。工具讀核准清單、派工檔、同目錄的 `result.json` 及引用的紀錄與證據。`--output-dir` 須為新目錄且與各組輸出互不包含。建立彙總時寫入完整 `summary.json` 與 `SUMMARY.md`。選讀既有原件只帶路徑、雜湊與查詢選項，不指定輸出目錄。

```sh
node "<skill 目錄>/scripts/bdd.mjs" parallel-summary --brief --plan "<本輪>/approved-plan.json" --assignment "<A組輸出>/coordination/attempt-1/assignment.json" --assignment "<B組輸出>/coordination/attempt-1/assignment.json" --output-dir "<本輪輸出>/summary-R1"
```

PowerShell 沿用派工參數。新工作階段從本輪目錄依[已存回執](parallel-dispatch-receipt.md#讀取已保存的派工路徑)還原 UTF-8 設定、`$cli`、`$plan` 與 `$files`。複測先替換該組採用的 attempt，再展開 `$assignmentArgs`。

```powershell
node $cli parallel-summary --brief --plan $plan @assignmentArgs --output-dir ./summary-R1
```

| 核對目的 | 最小可用輸出 |
| --- | --- |
| 送審 | 結束碼 0 只代表採納通過。讀 `--brief` 的 `eligibleForReview` 與 `counts`。 |
| 診斷 | 結束碼 1 時，`issueCount` 一筆讀 `firstIssue`，多筆讀 `SUMMARY.md` 的 `## Adoption issues` 至檔尾。結束碼 2 查 stderr。 |
| 複測 | 採納通過後讀 `nonPassing` 各組 `result` 與 `items`，依 `groupId`、`kind`、`feature` 或工程 `path`、`id`、`status` 定位。最多三項，`omitted` 表示剩餘筆數。事先需要全列用 `--all-non-passing`。 |
| 已有回執 | 用 `runId` 確認輪次。從 `summaryPath` 指向的 JSON 擷取 `issues` 或按 `status` 篩選 `scenarios`、`engineeringChecks`，免重跑。省略精簡選項時 stdout 也輸出完整 JSON。 |

新派工須覆蓋核准範圍。缺組、歷史派工或採納失敗查[異常處理](summary-diagnostics.md)。持有回執需分組或按狀態取回時用[分頁查詢](summary-pages.md)。
