# 並行 BDD 結構化輸入輸出

主代理準備契約、採納結果。實測組只取[實測組指引](parallel-worker.md)、本組派工及所需材料。獨立審核者取本輪清單、版本、斷言表與受派的[情境](scenario-reviewer.md)或[範圍審核](execution-scope-review.md)指引。

派工、結果、停止確認均用 v1 UTF-8 JSON，核准清單用 v3。空集合用 `[]`，未知或不適用用 `null` 並註明原因。範例路徑、SHA、資源與確認依據換成本輪實值。憑證只記授權來源，勿寫入密碼、token、完整連線字串或個資。

## 派工輸入：assignment.json

由同一份[核准清單產生派工](#從核准清單產生派工)。各組負責者寫入本機 `outputDir/coordination/attempt-<N>/`，不加入 Git。[完整派工範例](../assets/examples/assignment.json)

| 欄位 | 每組填法 |
| --- | --- |
| 身分、路徑 | `runId` 識別任務，`groupId` 識別組別。`attempt` 從 1 起算，複測遞增並保留原檔。`workDir`、`outputDir`、`instructions` 用絕對路徑，指引附實測組文件及本輪 `REPORT.md` 路徑。 |
| 受派項目 | `scenarios` 列 ID、repo 相對 `feature`（以 `/` 分隔）及 `kind`（`changed`／`regression`）。產生器加入 `approvedPlan` 與各情境的 `assertions`。同情境各手段交同組。批次 `engineeringChecks` 逐筆原樣分配，每個 ID 只派一組。純工程組用 `scenarios: []`。 |
| 目標與依賴 | 填實際 `target`、`environment`、`resources`、`permissions` 和前置組 `dependsOn`。工作區有異動時附快照／雜湊及位置。 |
| 資料庫 | UI／API／DB 情境及連庫工程檢查（含唯讀）派工前，依[環境確認](environment-confirmation.md)核實實際目標及讀寫範圍。`databaseTarget` 列全部主機／執行個體與庫名，`confirmationBasis` 記自動授權依據與設定位置，或適用的使用者回覆，引用報告亦須可追溯。純工程組未用的資料庫、瀏覽器、服務目標與版本填 `null`，無 DB 操作填 `writeAuthorized: false` 並於 `confirmationBasis` 說明範圍。 |
| 資源權限 | 每項指定唯一 owner。`resources[].type` 用 `service`／`database`／`data`／`browser`／`account`／`file`，`access` 用 `exclusive-write` 或 `shared-read`。寫入型 API 另列獲授權的 data 範圍，外部操作須有本輪授權。無修改權填 `editablePaths: []`。 |
| 共用測資 | 各組在 `dataScope` 引用同一資料資源 ID，`resources` 列同一 owner。穩定資料各組填 `shared-read`。需[自動補建](environment-confirmation.md#必要測資預設授權)時，主代理替唯一補建組填 `environment.writeAuthorized: true`、`exclusive-write`、租戶及可新增的資料種類，`confirmationBasis` 引用涵蓋新增的自動或明確授權。純讀組填 false、`shared-read`，以 `dependsOn` 指向寫入組，確認狀態可用後派讀組。 |
| UI 目標 | 列 `browser.isolationId`、具名 CLI session、`configPath` 與有效埠。共用服務的目的地與版本引用 owner 的就緒證據。各 session 核對實際前端路由，有業務 API 請求時也核對其去向。純 API 無 UI 前置時，`environment.uiUrl` 與 `browser` 各欄填 `null`。[worktree 隔離](worktree-loopback.md) |

以[派工範例](../assets/examples/assignment.json)為例，`instructions` 已含本輪 `REPORT.md` 的絕對路徑。若 `main` 將就緒證據記在該報告的 `api-5410` 項，共用此 API 的組別以相同資源 ID 查閱即可。若原件在另一檔案，再將其絕對路徑加入 `instructions`。

## 結果輸出：result.json

實測組依[結果回傳](parallel-worker.md#結果回傳)記逐項結果、實測版本與證據，每個受派情境與工程檢查各一筆。[結果範例](../assets/examples/result.json)

## 停止確認：resource-release.json

依[資源釋放確認](parallel-resource-release.md)發出停止要求並核對回覆。

## 從核准清單產生派工

依[核准清單與送審表](approved-plan-review.md)固定版本、情境 ID、選測檔及審核紀錄。每組依派工範例備好 `template.json`，填本輪環境、版本、資源、權限與 attempt，省略產生器提供的 `scenarios`、`engineeringChecks`、`approvedPlan`。在啟動子代理前選一種產生方式。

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

逐組傳入採用的 attempt。工作區版本核對完成、結束碼 0、`issueCount` 為 0 且 `approvedPlan` 雜湊符合 PASS 紀錄才依原依賴與批次派工。結束碼 1 先讀 `firstIssue`，需全部問題才移除 `--brief` 重跑讀 `issues`。

## 主代理採納條件

各組交回後依[採納條件](parallel-summary.md#主代理採納條件)核對。

## Schema 與唯讀彙整

[彙整指令、Schema 及結果判讀](parallel-summary.md#schema-與唯讀彙整)

全組預檢加 `--dispatch-order` 時，通過才附 `dispatchOrder`。第一層可先派，後續組只等各自必要的前置完成，不用等同層全部結束。

批次建立 `--templates` 也可帶 `--dispatch-order`。排序只反映 dependsOn，不代表環境與測資已就緒。成功回執的 `groupIds` 與 `assignments` 或 `assignmentPaths` 同序，直接按組取檔。已取得順序無須為排序重跑預檢。

中途重新預檢全組 `--assignment` 時，可用 `--ready-only` 並按實況重複指定 `--active-group B`、`--completed-group A`。僅將前置交付已核實的組列為完成。回傳可新派的 readyGroups 與仍等前置的 waitingCount，兩者均不含進行中與已完成組。狀態由呼叫端提供，不取代結果審核。

需要查明等待原因才在 `--ready-only` 加 `--show-waiting`。每個等待組的 running 列已派前置，pending 列尚未回報啟動的前置。只列直接相依，已核實完成者省略。

遇到循環時，依錯誤列出的「組別 → 前置組別」查第一條封閉路徑。其他受阻組只列數量。修正後重新核對全組。
