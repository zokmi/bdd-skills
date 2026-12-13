# 派工輸入：assignment.json

由同一份[核准清單產生派工](parallel-bdd-contract.md#從核准清單產生派工)。各組負責者寫入本機 `outputDir/coordination/attempt-<N>/`，不加入 Git。[完整派工範例](../assets/examples/assignment.json)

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
