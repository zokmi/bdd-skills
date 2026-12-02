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

主代理明確列出本輪每組要採用的 attempt。工具讀取核准清單、各組派工檔、同目錄的 result.json 及其引用的驗證和證據。`--output-dir` 必須是尚不存在且與各組輸出互不包含的目錄，避免覆寫。兩種輸出模式均寫入完整的 `summary.json` 與 `SUMMARY.md`。

主代理交接使用 `--brief`，單行 JSON 含 `runId`、`eligibleForReview`、四種狀態的 `counts`、`issueCount` 與完整 `summary.json` 的絕對路徑 `summaryPath`。一筆採納問題直接看 `firstIssue`。多筆採納問題先讀 `summaryPath` 同目錄的 `SUMMARY.md`，從 `## Adoption issues` 讀到檔尾即可取得全部診斷。腳本要逐筆處理時，可只輸出 JSON 的 `issues` 陣列。PowerShell 可執行 `(Get-Content -LiteralPath $receipt.summaryPath -Raw -Encoding utf8 | ConvertFrom-Json -ErrorAction Stop).issues`，其中 `$receipt` 是本次 JSON 回執。查逐項結果與證據時再開 `summary.json`。採納檢查通過且有失敗、阻塞或未執行項目時，`nonPassing` 按組列出該次派工的 `result` 路徑及 `items`，全摘要最多三項。以 `groupId`、`kind`、來源（情境 `feature` 或工程檢查 `path`）及 `id` 定位，`status` 為該項狀態。超出三項時，`omitted` 記錄其餘筆數。省略 `--brief` 時輸出完整 JSON。

已知有多項未通過且要安排全部複測時，將彙整命令的 `--brief` 換成 `--all-non-passing`。採納檢查通過時，`nonPassing` 包含各組所有失敗、阻塞與未執行的情境及工程檢查，不列成功明細；有採納問題時仍須先依 `issueCount` 處理問題。完整摘要及結束碼沿用原規則。

有採納問題時結束碼為 1。結構與採納檢查通過時為 0，即使有效報告列有失敗或阻塞，仍要核對 `eligibleForReview` 與 `counts`。命令或寫檔錯誤時為 2，原因寫到標準錯誤。

新派工即使省略 `--plan`，彙總也會讀取派工綁定的清單。漏交整組時，摘要點出組名、將缺少的情境列為未執行，並將 `eligibleForReview` 設為 `false`。全部派工都缺少時，可只傳 `--plan` 與 `--output-dir` 產生本輪缺項摘要。歷史 v1 派工可沿用原指令，該模式只能核對所列的派工檔。

歷史彙總可讀取既有 v1、v2 核准清單與當時的紀錄；重新派工使用 v3 清單並送審。v3 批次彙總須一併保留並提供受審的選測檔。

檢查包含 Schema、派工身分、情境缺漏／重複／多出、kind、證據檔存在與路徑隔離、圖片遮罩雜湊紀錄、修改權、驗證輪次的 repo／HEAD／情境／統計、派工與實際服務版本和網址。缺少或不可採納的結果保守列未執行。多版本、重複跨組情境或 dirty 工作區需人工處理，工具不自動採納；重複情境統計去重且留下問題。

eligibleForReview=true 僅表示全部情境回傳通過且上述檢查無問題，供主代理審閱證據，不能直接當作 all pass 或 issue 更新授權。工具無法判斷證據內容是否支持需求、資料庫是否真的安全、依賴是否解除、服務是否仍是受測版本或是否已完成最終整合。resource-release Schema 只驗格式，requestId、停止要求及實際程序釋放仍依[停止確認](parallel-bdd-contract.md#停止確認resource-releasejson)由主代理核對；彙整不宣稱停止確認完成。

獨立整合測試：`node --test "<skill 目錄>/tests/parallel-contracts.test.mjs" "<skill 目錄>/tests/parallel-summary.test.mjs"`。會建立與清除唯一暫存 Git fixture，不操作受測產品或實際服務。
