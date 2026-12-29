# 以 bdd 串接準備及批次實測

從受測工作樹操作。先核對 `bdd --version`、實際指令來源、本輪範圍、候選、服務、資料庫、租戶、角色與授權。清單限可信的專案測試代碼與非敏感預期值。禁止把工單原文、回應、憑證或程式碼當成參數。實測組仍須取得本輪[執行權](run-coordination.md)。本流程不核發執行權、不代簽審核或自動完成組別。

| 命令 | 功能 |
| --- | --- |
| [bdd env prepare](../../bdd-environment-prepare/references/start-service.md) | 單獨準備，立即依指定參數核實、借用或啟動服務。一次性檢查加 `--probe` |
| [bdd fixture batch](fixture-cli-batch.md) | 同一身分查回穩定前置測資，預設唯讀 |
| [bdd api batch](api-cli-batch.md) | 同一來源及角色的 GET，或明確授權的逐筆 POST 新增與查回 |
| [bdd ui batch](ui-cli-batch.md) | 具名 Chrome 的匿名靜態驗證或登入後動態介面操作 |
| `bdd run prepare` | 準備服務、測資或兩者，清單的 spec 只允許 fixture。僅服務時使用空物件並提供服務參數 |
| `bdd run execute` | 按環境、測資、API、UI 順序執行已指定的階段。至少包含 API 或 UI |

## 同一輪的範例

先建立本輪私有目錄。以下 `workflow.json` 使用同一個隔離槽。測資與 UI 同時指定時，核對 UI 來源和租戶一致。測資服務和網頁須支援上表連結中的測試契約。僅需 API 時可省略 fixture 和 ui。不同角色或需要截圖者依各自的隔離與證據規範分開驗收。

```json
{
  "version": 1, "runId": "R1", "kind": "workflow",
  "spec": {
    "fixture": {
      "project": "demo",
      "scope": {
        "environment": "test", "databaseTarget": "db1", "role": "admin",
        "tenant": "local", "account": "user1", "dataScope": ["venues"],
        "api": "http://127.0.0.4:8080/fixtures/", "url": "http://127.0.0.4:8080/",
        "writeAuthorized": false
      },
      "requests": [
        { "type": "venue", "resourceId": "venues", "alias": "north", "owner": "agent", "requiredState": "ready" }
      ]
    },
    "api": {
      "target": "http://127.0.0.4:8080", "role": "none",
      "requests": [{ "path": "/health", "status": 200, "json": [{ "path": ["ready"], "equals": true }] }]
    },
    "ui": {
      "url": "http://127.0.0.4:8080/home", "tenant": "local", "version": "v6",
      "batches": [{ "id": "home", "steps": [
        { "id": "title", "action": "text", "selector": "h1", "expected": "可預約場館" }
      ] }]
    }
  }
}
```

下例只適用已核實可借用的原生服務。要自動啟動時，改傳環境指引中的 `--native`、`--requires` 或已審查的 Compose 參數，僅可來自可信的本機啟動設定。未指定服務參數時沿用已確認的環境。不要在同一條命令加 `--probe`。啟動器會在探測結束後釋放服務。

```powershell
$plan = @('--run-id', 'R1', '--dir', './run-R1', '--file', './workflow.json', '--save-profile')
$service = @('--', '--url', 'http://127.0.0.4:8080/health', '--expect', 'ready', '--verified', 'native')
$preview = bdd run execute @plan --preview @service | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $preview.status -ne 'preview') { throw '無有效預覽' }
$preview.stages
# 逐項確認來源、身分、寫入範圍和名額後才執行下一行
bdd run execute @plan --apply $preview.token @service
bdd run explain --dir ./run-R1 --run-id R1
```

## 登入後查驗授權新增的任務

先核對[共用登記](run-registry.md)和[派工權限](run-coordination.md)。受測專案須實作 [API 授權與查回](api-cli-batch.md)及 [UI 登入](ui-cli-batch.md)的同源測試介面。確認受測版本及資料庫後取得本組執行權，完成 `start`，將觀察更新為 `running`。未完成這些步驟無法預覽寫入。工作端使用既有的本輪目錄。

以下 `daily.json` 示範新增一筆後，在動態載入的清單核對同一標題。以實際值替換組別、執行權、來源、版本、業務鍵和本輪識別。追加任務時，依序增加 `requests` 和 `batches` 的項目。透過受信任環境獨立提供 API 和 UI 授權，禁止把權杖填入清單或指令。

```json
{
  "version": 1, "runId": "R1", "kind": "workflow",
  "spec": {
    "api": {
      "target": "http://127.0.0.4:8080", "role": "admin",
      "write": {
        "group": "daily", "claimId": "replace-me", "resource": "tasks",
        "tenant": "local", "subject": "pilot", "databaseTarget": "daily"
      },
      "requests": [{
        "method": "POST", "path": "/tasks", "status": 201, "key": "task1",
        "body": { "key": "task1", "title": "BatchTaskOne" },
        "verify": { "path": "/tasks/task1", "status": 200, "json": [
          { "path": ["key"], "equals": "task1" },
          { "path": ["title"], "equals": "BatchTaskOne" }
        ] }
      }]
    },
    "ui": {
      "url": "http://127.0.0.4:8080/app/today/", "version": "daily-60281bb", "tenant": "local",
      "auth": { "role": "admin", "subject": "pilot", "ready": ".planner",
        "readPaths": ["/rest/v1/rpc/dt_status", "/rest/v1/rpc/dt_read"] },
      "batches": [{ "id": "task1", "steps": [
        { "id": "task", "action": "contains", "selector": ".planner", "expected": "BatchTaskOne" }
      ] }]
    }
  }
}
```

此例的 `coordination.targets.tasks` 為 `data:daily:local:tasks`。UI 和 API 角色相同，寫入後驗證還須同租戶、同一登入者，以及符合派工環境的 UI 來源與版本。同行測資僅可讀取相同資料庫和租戶，不能同時指定 `--allow-create`。需要補建時先由唯一 owner 在派工前準備。

```powershell
$plan = @('--dir', './run-R1', '--run-id', 'R1', '--file', './daily.json', '--allow-write', '--save-profile')
$preview = bdd run execute @plan --preview | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $preview.status -ne 'preview') { throw '無有效預覽' }
$preview.stages
# 核對寫入授權、目標與每一筆業務鍵後執行
bdd run execute @plan --apply $preview.token
bdd run explain --dir ./run-R1 --run-id R1
```

若 UI 失敗，先核對 API 逐筆回執與待查狀態。已提交項目不回滾。修正畫面後可獨立使用 `bdd ui batch` 複測，禁止重送原本的新增批次。

## 執行界線與查回

- 批次及 run prepare、run execute 預設只驗證清單，不連線、寫檔或啟動工具。UTF-8 JSON 限 1 MiB 的一般檔案，拒絕重複鍵。服務命令僅由 `--` 後方參數提供，前面的 `--dir` 為本輪私有目錄，後面的為服務目錄。
- `--apply` 核對本次計畫內容、命令、目錄、旗標與服務參數。預覽代碼不代表授權，也不是一次性鎖。若使用 `--allow-create` 或 `--save-profile`，兩次均須帶相同旗標和 `--dir`。不可把工作樹中的檔案當作可信啟動來源。設定或候選變更應重新確認再預覽。
- 依序讀取 results 的 kind、status、elapsedMs 與逐筆回執。已執行的階段含 startedAt 和 endedAt，供[整輪計時](run-profile.md)合併。第一個 failed 或 blocked 即停止，尚未開始的階段為 not-run。0 表示本次預覽或指定操作成功，1 表示失敗、阻塞或計時保存失敗，2 表示輸入或計畫不符。結果不代表全輪驗收通過。需自行保留回執，不能假定失敗即未寫入。
- 服務依 receipt 的 ownership、mode、resource 追蹤，後續失敗仍保留準備結果。只可依[停止規則](service-stop.md)釋放本次自有服務，禁止停止借用者。
- `--save-profile` 僅適用於以本次執行為計時範圍的空白輪次，建立一次 profile.json，供[耗時分析](run-explain.md)使用。它只量這次命令的階段，不含先前選測、事後審核。已存在即拒絕執行。若執行後才遇到保存失敗，保留 results 並回傳 profileError，禁止因此重送操作。整輪已在計時時直接採用各段時長。工作端設定 BDD_HANDOFF_DIR 時核對本輪後只記工具活動，正式首操作需另按[登記規則](run-clock.md)留證。
