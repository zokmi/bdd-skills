# 主代理彙整各組實測結果

## 主代理採納條件

先核對契約版本與派工身分，再核對情境集合、證據、修改權、verification 實際版本與服務版本。共用 Git 儲存庫的 linked worktree 依受測 SHA 與服務版本核對，同一份 feature 的同一情境編號只計一次。不同 repo／版本分開保留。資源釋放狀態另行核對，不因測試通過就認定可重啟或清理。

## Schema 與唯讀彙整

三份自包含 draft 2020-12 Schema： [assignment](../schemas/assignment.schema.json)、[result](../schemas/result.schema.json)、[resource-release](../schemas/resource-release.schema.json)。

彙整需要 Node.js 與 Git。[核准清單 Schema](../schemas/approved-plan.schema.json) 共用派工的情境欄位，`parallel-plan` 與 `parallel-summary` 透過插件內附的驗證器檢查。

```sh
node "<skill 目錄>/scripts/bdd.mjs" parallel-summary --brief --plan "<本輪>/approved-plan.json" --assignment "<A組輸出>/coordination/attempt-1/assignment.json" --assignment "<B組輸出>/coordination/attempt-1/assignment.json" --output-dir "<本輪輸出>/summary-R1"
```

在 PowerShell 中，各組交回結果且已選定採用的 attempt 後，可沿用派工參數。若換了工作階段，回到本輪目錄，套用[讀取已保存的派工路徑](parallel-dispatch-receipt.md#讀取已保存的派工路徑)的 UTF-8 設定並還原 `$cli`、`$plan`，用同一回執重建 `$files` 和 `$assignmentArgs`。有複測時，先將 `$files` 中該組的路徑換成採用的 attempt，再展開參數。

```powershell
node $cli parallel-summary --brief --plan $plan @assignmentArgs --output-dir ./summary-R1
```

每組指定採用的 attempt。工具讀同一份核准清單、派工檔、同目錄的 `result.json` 及所引用的紀錄與證據。`--output-dir` 須為新目錄，且與組別輸出互不包含。各模式都寫入完整 `summary.json` 與 `SUMMARY.md`。

| 要查什麼 | 先讀哪裡 |
|---|---|
| 本輪能否送審 | `--brief` 回傳單行 `runId`、`eligibleForReview`、四種狀態的 `counts`、`issueCount` 和完整 `summaryPath`。 |
| 採納問題 | 一筆讀 `firstIssue`，多筆讀同目錄 `SUMMARY.md` 從 `## Adoption issues` 到檔尾。程式可直接取 JSON 的 `issues`。 |
| 失敗、阻塞、未執行 | 採納通過後，`nonPassing` 按組提供 `result` 路徑和 `items`，用 `groupId`、`kind`、`feature` 或工程 `path`、`id` 及 `status` 定位。`--brief` 最多三項，`omitted` 為其餘筆數。安排全部複測時改用 `--all-non-passing`。 |
| 逐項結果與證據 | 讀 `summary.json`。省略精簡選項時 stdout 也輸出完整 JSON。 |

PowerShell 可從本次回執讀取所有診斷：`(Get-Content -LiteralPath $receipt.summaryPath -Raw -Encoding utf8 | ConvertFrom-Json -ErrorAction Stop).issues`。

結束碼 0 表示結構與採納檢查通過，另查 `counts` 與 `eligibleForReview` 判斷實測結果。1 表示採納有問題，2 表示命令或寫檔出錯，原因見 stderr。

新派工即使省略 `--plan`，彙總也會讀取派工綁定的清單。漏交整組時，摘要點出組名、將缺少的情境列為未執行，並將 `eligibleForReview` 設為 `false`。全部派工都缺少時，可只傳 `--plan` 與 `--output-dir` 產生本輪缺項摘要。歷史 v1 派工可沿用原指令，該模式只能核對所列的派工檔。

歷史彙總可讀取既有 v1、v2 核准清單與當時的紀錄；重新派工使用 v3 清單並送審。v3 批次彙總須一併保留並提供受審的選測檔。

檢查包含 Schema、派工身分、情境缺漏／重複／多出、kind、證據檔存在與路徑隔離、圖片遮罩雜湊紀錄、修改權、驗證輪次的 repo／HEAD／情境／統計、派工與實際服務版本和網址。缺少或不可採納的結果保守列未執行。多版本、重複跨組情境或 dirty 工作區需人工處理，工具不自動採納；重複情境統計去重且留下問題。

eligibleForReview=true 僅表示全部情境回傳通過且上述檢查無問題，供主代理審閱證據，不能直接當作 all pass 或 issue 更新授權。工具無法判斷證據內容是否支持需求、資料庫是否真的安全、依賴是否解除、服務是否仍是受測版本或是否已完成最終整合。resource-release Schema 只驗格式，requestId、停止要求及實際程序釋放仍依[停止確認](parallel-resource-release.md)由主代理核對；彙整不宣稱停止確認完成。

獨立整合測試：`node --test "<skill 目錄>/tests/parallel-contracts.test.mjs" "<skill 目錄>/tests/parallel-summary.test.mjs"`。會建立與清除唯一暫存 Git fixture，不操作受測產品或實際服務。
