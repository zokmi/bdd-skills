# 主代理彙整各組實測結果

## 主代理採納條件

先核對 Schema、派工身分與契約版本，再核對下列內容。

- 逐組比對情境集合（缺漏／重複／多出）、kind、修改權、證據檔存在及路徑隔離、圖片遮罩雜湊，並核對 verification 輪次的 repo、HEAD、情境與統計，以及派工與實際服務版本、網址。
- linked worktree 依受測 SHA 與服務版本核對。同一 Feature 與情境 ID 只計一次。不同 repo／版本分開保留。缺少或不可採納列未執行，多版本、跨組重複或 dirty 工作區須人工處理，重複項去重並保留問題。
- `eligibleForReview=true` 表示全部情境回報通過且採納檢查通過，主代理仍須審閱證據內容、資料庫安全、依賴解除、服務現行版本與最終整合。all pass 與 issue 回寫授權各依原流程。`resource-release` Schema 只驗格式，主代理另依[停止確認](parallel-resource-release.md)核對 requestId、停止要求與實際程序釋放，再決定重啟或清理。

## Schema 與唯讀彙整

需要 Node.js 與 Git。[assignment](../schemas/assignment.schema.json)、[result](../schemas/result.schema.json)、[resource-release](../schemas/resource-release.schema.json) 為自包含 draft 2020-12 Schema。[核准清單 Schema](../schemas/approved-plan.schema.json) 共用派工情境欄位，`parallel-plan`、`parallel-summary` 使用內附驗證器。

每組傳入採用的 attempt。工具讀核准清單、派工檔、同目錄的 `result.json` 及引用的紀錄與證據。`--output-dir` 須為新目錄且與各組輸出互不包含。所有模式都寫完整 `summary.json` 與 `SUMMARY.md`。

```sh
node "<skill 目錄>/scripts/bdd.mjs" parallel-summary --brief --plan "<本輪>/approved-plan.json" --assignment "<A組輸出>/coordination/attempt-1/assignment.json" --assignment "<B組輸出>/coordination/attempt-1/assignment.json" --output-dir "<本輪輸出>/summary-R1"
```

PowerShell 沿用派工參數。新工作階段從本輪目錄依[已存回執](parallel-dispatch-receipt.md#讀取已保存的派工路徑)還原 UTF-8 設定、`$cli`、`$plan` 與 `$files`。複測先替換該組採用的 attempt，再展開 `$assignmentArgs`。

```powershell
node $cli parallel-summary --brief --plan $plan @assignmentArgs --output-dir ./summary-R1
```

| 核對目的 | 最小可用輸出 |
| --- | --- |
| 本輪能否送審 | 結束碼 0 代表結構與採納檢查通過。讀 `--brief` 單行的 `eligibleForReview`、四種狀態的 `counts`，另有 `runId`、`issueCount`、完整 `summaryPath`。 |
| 採納或命令錯誤 | 結束碼 1 時，一筆讀 `firstIssue`，多筆讀 `SUMMARY.md` 的 `## Adoption issues` 至檔尾，程式可取 JSON 的 `issues`。結束碼 2 查 stderr 的命令或寫檔錯誤。 |
| 安排複測 | 採納通過後，`nonPassing` 提供各組 `result` 路徑及 `items`。依 `groupId`、`kind`、`feature` 或工程 `path`、`id`、`status` 定位失敗／阻塞／未執行。`--brief` 最多三項，`omitted` 為其餘筆數，要全列用 `--all-non-passing`。 |
| 逐項結果與證據 | 讀 `summary.json`。省略精簡選項時 stdout 亦輸出完整 JSON。 |

PowerShell 取全部診斷可用 `(Get-Content -LiteralPath $receipt.summaryPath -Raw -Encoding utf8 | ConvertFrom-Json -ErrorAction Stop).issues`。

| 提供的派工與清單 | 可核對的範圍 |
| --- | --- |
| 新派工 | 省略 `--plan` 仍讀派工綁定的清單。漏交整組會列組名、缺少情境記未執行、`eligibleForReview=false`。全部缺少時只傳 `--plan` 與 `--output-dir` 即可產生缺項摘要。 |
| 歷史派工 | v1 派工沿用原指令，只核對所列派工檔。歷史彙總可讀 v1／v2 核准清單與當時紀錄。重新派工使用經審核的 v3 清單，v3 批次彙總一併提供受審選測檔。 |

獨立整合測試會建立及清除唯一的暫存 Git fixture，與產品及服務隔離。

```sh
node --test "<skill 目錄>/tests/parallel-contracts.test.mjs" "<skill 目錄>/tests/parallel-summary.test.mjs"
```
