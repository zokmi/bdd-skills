# 主代理彙整各組實測結果

## 主代理採納條件

- 逐組驗契約、派工身分、repo、HEAD、服務版本與網址。先驗情境集合、kind、工程項與 verification 計數，再驗修改權、歷史 Feature、證據隔離與圖片遮罩雜湊。
- 缺漏或不可採納列未執行。不同 repo／版本分列，linked worktree 同 Feature 與 ID 去重。跨組重複、多版本或 dirty 工作區須人工處理。
- `eligibleForReview=true` 代表全項通過可送審。主代理仍查證據、資料庫安全、依賴解除、現行服務版本與最終整合。all pass 與 issue 回寫授權依原流程。`resource-release` 只驗格式，重啟或清理前依[停止確認](parallel-resource-release.md)核對 requestId、停止要求與實際釋放。

## Schema 與唯讀彙整

需 Node.js、Git。[assignment](../schemas/assignment.schema.json)、[result](../schemas/result.schema.json)、[resource-release](../schemas/resource-release.schema.json) 為自包含 draft 2020-12 Schema。[核准清單 Schema](../schemas/approved-plan.schema.json) 共用派工情境欄位，`parallel-plan`、`parallel-summary` 使用內附驗證器。

每組只傳採用的 attempt，讀核准清單、派工檔、同目錄 `result.json` 及引用紀錄與證據。`--output-dir` 須為新目錄且與各組輸出互不包含。新建寫 `summary.json`、`SUMMARY.md`。已有原件只傳路徑、雜湊與查詢選項，勿重建。

```sh
node "<skill 目錄>/scripts/bdd.mjs" parallel-summary --brief --plan "<本輪>/approved-plan.json" --assignment "<A組輸出>/coordination/attempt-1/assignment.json" --assignment "<B組輸出>/coordination/attempt-1/assignment.json" --output-dir "<本輪輸出>/summary-R1"
```

PowerShell 沿用派工參數。新工作階段從本輪目錄按[已存回執](parallel-dispatch-receipt.md#讀取已保存的派工路徑)還原 UTF-8 設定、`$cli`、`$plan` 與 `$files`。複測先換該組 attempt 再展開 `$assignmentArgs`。

```powershell
node $cli parallel-summary --brief --plan $plan @assignmentArgs --output-dir ./summary-R1
```

| 核對目的 | 最小可用輸出 |
| --- | --- |
| 送審 | 結束碼 0 僅表採納。查 `--brief` 的 `eligibleForReview` 與 `counts`。 |
| 診斷 | 結束碼 1 時，`issueCount` 一筆讀 `firstIssue`，多筆讀 `SUMMARY.md` 的 `## Adoption issues` 至檔尾。結束碼 2 查 stderr。 |
| 複測 | 採納通過後讀 `nonPassing` 各組 `result` 與 `items`，依 `groupId`、`kind`、`feature` 或工程 `path`、`id`、`status` 定位。預設最多三項，`omitted` 為餘數。須全列才用 `--all-non-passing`。 |
| 已有回執 | 核對 `runId`，從 `summaryPath` 取 `issues` 或按 `status` 篩 `scenarios`、`engineeringChecks`，免重跑。需完整 stdout 才省略精簡選項。 |

新派工須覆蓋核准範圍。缺組、歷史派工或採納失敗查[異常處理](summary-diagnostics.md)。持有回執需分組或按狀態取回時用[分頁查詢](summary-pages.md)。
