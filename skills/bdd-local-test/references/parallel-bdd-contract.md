# 並行 BDD 結構化輸入輸出

主代理準備契約、採納結果。實測組只取[實測組指引](parallel-worker.md)、本組派工及所需材料。獨立審核者取本輪清單、版本、斷言表與受派的[情境](scenario-reviewer.md)或[範圍審核](execution-scope-review.md)指引。

派工、結果、停止確認均用 v1 UTF-8 JSON，核准清單用 v3。空集合用 `[]`，未知或不適用用 `null` 並註明原因。範例路徑、SHA、資源與確認依據換成本輪實值。憑證只記授權來源，勿寫入密碼、token、完整連線字串或個資。

## 從核准清單產生派工

依[核准清單與送審表](approved-plan-review.md)固定版本、情境 ID、選測檔及審核紀錄。每組依[派工欄位與範例](parallel-assignment.md)備好 `template.json`，填本輪環境、版本、資源、權限與 attempt，省略產生器提供的 `scenarios`、`engineeringChecks`、`approvedPlan`。在啟動子代理前選一種產生方式。

- **多組**　`templates.json` 列各組模板路徑，如 `["templates/ui.json","templates/api.json"]`，相對於清單目錄。每個核准組別恰有一個模板，`outputDir` 填新批次下 `groups/<組目錄>` 的絕對路徑，批次目錄交工具建立。
- **單組**　先建該組 attempt 目錄。`--output` 以同目錄硬連結發布完整新檔並保留既有檔。不支援硬連結時省略 `--output`，將 stdout 的派工 JSON 存入新 attempt，同樣做派工前核對。

```sh
node "<skill 目錄>/scripts/bdd.mjs" parallel-plan --plan "<本輪>/approved-plan.json" --templates "<本輪>/templates.json" --dispatch-order --output-dir "<本輪>/dispatch-R1"
node "<skill 目錄>/scripts/bdd.mjs" parallel-plan --plan "<本輪>/approved-plan.json" --template "<組>/template.json" --output "<組>/coordination/attempt-1/assignment.json"
```

整批發布前核對模板、組別、Feature、情境、核准清單、選測檔及各 checkout 版本。成功才會有 `groups/<組目錄>/coordination/attempt-<N>/assignment.json`，僅派成功回傳的檔案。既有或其他程序取得的目錄會保留。中斷僅剩暫存時換新目錄重試。

回執的 `assignments` 列絕對路徑。多組加 `--relative-assignments` 則依模板順序以 `path.join(groupsDir, file)` 或 `Join-Path $receipt.groupsDir $file` 還原 `assignmentPaths`。Windows 依[保存與還原派工回執](parallel-dispatch-receipt.md)操作。

```sh
node "<skill 目錄>/scripts/bdd.mjs" parallel-plan --brief --plan "<本輪>/approved-plan.json" --assignment "<A組>/coordination/attempt-1/assignment.json" --assignment "<B組>/coordination/attempt-1/assignment.json"
```

逐組傳入採用的 attempt。工作區版本核對完成、結束碼 0、`issueCount` 為 0 且 `approvedPlan` 雜湊符合 PASS 紀錄才依原依賴與批次派工。多組有前置或中途重排時依[依賴與等待診斷](parallel-scheduling.md)。結束碼 1 先讀 `firstIssue`，需全部問題才移除 `--brief` 重跑讀 `issues`。

每個受派情境或工程項目各回[一筆結果](parallel-worker-result.md)，主代理依[彙總與採納](parallel-summary.md)核對。停止時核對[資源釋放](parallel-resource-release.md)。
