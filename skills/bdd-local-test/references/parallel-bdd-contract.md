# 並行 BDD 結構化輸入輸出

主代理依本頁建立派工與採納結果。實測組讀[實測組指引](parallel-worker.md)，獨立審核者讀受派的[情境審核](scenario-reviewer.md)或[範圍審核](execution-scope-review.md)，並取得本輪清單、版本及斷言表。

派工、結果及停止確認用 v1 UTF-8 JSON，核准清單用 v3。空集合填 `[]`，未知或不適用填 `null` 並註明原因。範例的路徑、SHA、資源及確認依據換成本輪實值。憑證只列授權來源，密碼、token、完整連線字串與個資留在檔案外。

## 派工輸入：assignment.json

1. 主代理在啟動子代理前，從同一份[核准清單](#從核准清單產生派工)產生各組輸入。`runId` 識別任務、`groupId` 識別組別、`attempt` 從 1 起算。複測增加 attempt，保留原檔。每組由負責者寫入本機 `outputDir/coordination/attempt-<N>/`，不加入 Git。[派工範例](../assets/examples/assignment.json)
2. `scenarios` 逐一列出情境 ID、repo 相對的 `feature` 路徑（以 `/` 分隔）及 `kind`（`changed` 或 `regression`）。產生器加入 `approvedPlan` 與逐情境的 `assertions`。同一情境的不同驗證手段交同一組。批次選測的 `engineeringChecks` 逐筆原樣分配，每個 ID 只交一組，純工程組用 `scenarios: []`。
3. 填入實際 `target`、`environment`、`resources`、`permissions` 與前置組 `dependsOn`。`workDir`、`outputDir` 與 `instructions` 用絕對路徑。在 `instructions` 附上[實測組指引](parallel-worker.md)與本輪 `REPORT.md` 的實際路徑。派工交付本組的 `assignment.json` 及工作所需資料。
4. UI／API／DB 情境與存取資料庫的工程檢查派工前，主代理須取得使用者對具體目標與讀寫範圍的明確確認，包含唯讀組。`databaseTarget` 列出所有實際主機／執行個體及庫名，`confirmationBasis` 記下對話回覆及位置／時間。引用報告時須能追溯原始確認。純工程組未用到的資料庫、瀏覽器、服務目標與版本填 `null`，無資料庫操作時填 `writeAuthorized: false` 並在 `confirmationBasis` 說明執行範圍。
5. 資源指定唯一 owner。`resources[].type` 可為 `service`、`database`、`data`、`browser`、`account` 或 `file`。`access` 為 `exclusive-write` 或 `shared-read`。會寫資料的 API 流程另列取得授權的 data 範圍，外部操作須有本輪既有授權。無修改權時 `editablePaths` 用空陣列。
6. 工作區有未提交異動時附快照／雜湊及位置。UI 派工列出 `browser.isolationId`、具名 CLI session、`configPath`、有效埠與前端／API 的目的地和版本證據。純 API 組無 UI 前置時，`environment.uiUrl` 和 `browser` 各欄填 `null`。[worktree 隔離](worktree-loopback.md)

## 結果輸出：result.json

實測組依[結果回傳](parallel-worker.md#結果回傳)寫入逐項結果、實測版本與證據。主代理依[採納條件](#主代理採納條件)核對，每個受派情境與工程檢查各有一筆結果。[結果範例](../assets/examples/result.json)

## 停止確認：resource-release.json

依[資源釋放確認](parallel-resource-release.md)發出停止要求並核對回覆。

## 從核准清單產生派工

依[建立核准清單與送審表](approved-plan-review.md)確認受測版本、情境編號、選測檔及審核記錄。使用同一份已通過審核的清單派工。

1. 依[派工輸入範例](../assets/examples/assignment.json)準備各組的 `template.json`，填入實際環境、版本、資源、權限與 attempt，省略 `scenarios`、`engineeringChecks` 及 `approvedPlan`。多組派工使用 `--templates` 一次產生整份清單內的所有組別。單獨產生一組可建立該組本次 attempt 的目錄，再用 `--template` 輸出。
2. 開始派工前，用 `parallel-plan --brief` 核對工作區版本，逐組以 `--assignment` 傳入本輪採用的派工檔。結束碼為 0、`issueCount` 為 0 且 `approvedPlan` 雜湊與審核紀錄一致後，再按原先的依賴與批次派工。結束碼為 1 時先看 `firstIssue`。要查全部問題，用同一指令移除 `--brief` 重跑，逐項查看 `issues`。複測時選定每組採用的 attempt。

```sh
node "<skill 目錄>/scripts/bdd.mjs" parallel-plan --plan "<本輪>/approved-plan.json" --templates "<本輪>/templates.json" --output-dir "<本輪>/dispatch-R1"
node "<skill 目錄>/scripts/bdd.mjs" parallel-plan --plan "<本輪>/approved-plan.json" --template "<組>/template.json" --output "<組>/coordination/attempt-1/assignment.json"
node "<skill 目錄>/scripts/bdd.mjs" parallel-plan --brief --plan "<本輪>/approved-plan.json" --assignment "<A組>/coordination/attempt-1/assignment.json" --assignment "<B組>/coordination/attempt-1/assignment.json"
```

`templates.json` 是每組模板檔路徑組成的 JSON 陣列，例如 `["templates/ui.json", "templates/api.json"]`。相對路徑從清單所在目錄解析。每個核准組別須出現一次，各模板的 `outputDir` 填寫新批次目錄下 `groups/<組目錄>` 的絕對路徑，例如 `C:/reports/5410/dispatch-R1/groups/ui`。保留新批次的目錄名稱供工具建立。

發布前核對模板、組別、Feature、情境、核准清單、選測檔及各 checkout 版本。整批成功才會出現 `groups/<組目錄>/coordination/attempt-<N>/assignment.json`。`assignments` 回傳各檔絕對路徑，供派工前核對與彙整。工具保留既有或其他程序取得的批次目錄。若中斷只剩暫存，換新目錄重試，只派送成功回傳的檔案。

多組用 `--relative-assignments` 取得共用的絕對 `groupsDir` 與依模板順序排列的 `assignmentPaths`。以 `path.join(groupsDir, file)` 或 `Join-Path $receipt.groupsDir $file` 還原。

Windows PowerShell 建立、保存及檢查各組派工檔時，依[派工回執操作](parallel-dispatch-receipt.md)核對後再派工。

`--output` 透過同目錄的硬連結發布完整新檔，既有檔案會保留。在不支援硬連結的檔案系統上，省略 `--output` 取得派工 JSON，保存到該組新的 attempt 後執行同一項派工前核對。

## 主代理採納條件

各組交回結果時依[主代理採納條件](parallel-summary.md#主代理採納條件)核對。

## Schema 與唯讀彙整

[彙整指令、Schema 及結果判讀](parallel-summary.md#schema-與唯讀彙整)
