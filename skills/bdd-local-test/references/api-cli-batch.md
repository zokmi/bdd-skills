# 同一角色的 API 批次

先依[角色與證據規範](test-kit-api.md)核對本輪 slot、監聽程序、版本、資料庫、租戶和身分。每批只做唯讀 GET 或授權新增 POST。登入、登出與切換角色須分開處理。HTTPS 批次強制驗證伺服器憑證，憑證須受信任且涵蓋目標 IP。

## 唯讀 GET

只納入已確認無副作用的端點。唯讀清單不接受 `write` 或 `--allow-write`。

將下列清單存為 UTF-8 的 `api.json`，依實際目標調整來源與斷言。預覽會驗證整份清單，不連線。核對目標、角色及筆數後，以同一份清單和預覽回傳的 `token` 執行。

```sh
bdd api batch --run-id R1 --file api.json
bdd api batch --run-id R1 --file api.json --apply "<預覽代碼>"
```

```json
{
  "version": 1,
  "runId": "R1",
  "kind": "api",
  "spec": {
    "target": "http://127.0.0.4:8080",
    "role": "none",
    "requests": [
      { "path": "/health", "status": 200, "json": [{ "path": ["ready"], "equals": true }] },
      { "path": "/orders", "status": 401 }
    ]
  }
}
```

- `target` 為 HTTP(S) 標準來源，IP 限 `127.0.0.2` 至 `127.0.0.254`，非預設埠須明列。省略預設埠及結尾斜線。每項 `path` 以單一 `/` 開頭，可用英數、底線、點、連字號、`~`、斜線和簡單查詢（例如 `?page=1&size=10`）。禁止以查詢參數覆寫方法或指定身分。禁止網址、反斜線、編碼轉義、片段、`.` 與 `..` 路徑段。
- `role` 為 `none` 時一律匿名。具名角色由可信執行環境提供 `BDD_API_ORIGIN`、`BDD_API_ROLE`、`BDD_API_TOKEN`。前兩者須分別完全符合 `target`、`role`，第三者為該身分的有效權杖，僅在記憶體中組合 Bearer 標頭。先由授權來源驗明身分。不得將憑證寫入清單、命令列、日誌或證據。
- `requests` 至少一筆。每筆 `status` 為預期的 2xx、4xx 或 5xx 整數。選填的 `json` 至少一項，每項 `path` 是鍵名陣列，索引也用字串，例如 `["items","0","active"]`。空陣列代表根值。`equals` 限字串、有限數字、布林值或 `null`，型別和值都須符合。缺欄無法通過 `null` 斷言。

按順序讀取 API 階段的 `results`。`index` 和 `assertionIndex` 從 0 起算。已嘗試項目記 `elapsedMs`，取得回應時另記 `httpStatus`。整批通過為 `passed`。狀態或 JSON 不符為 `failed`。身分未核實、重導或連線異常為 `blocked`。查看 `reason` 後再決定是否重跑。第一個異常即停止，不跟隨重導，未送出的項目標為 `not-run`。回執不含請求路徑、預期值或回應原文，仍須核對本輪證據。

## 授權新增 POST

每筆送出前核對當下觀察與目標租戶。v2 的本組觀察及 fixtureResult 須同時明列相同租戶。v1 觀察若列出租戶也必須一致。

在共用登記的 `coordination.targets` 將 data 資源對應到 `data:<databaseTarget>:<tenant>:<resource>`，例如下例的 `data:test1:T1:tasks`。同一資源的所有參與者都須使用相同識別。派工的 `environment.apiUrl` 必須是與 target 相同的標準來源，角色、資料庫、dataScope 和獨占權也須相符。兩筆間轉回 idle 或執行權失效時停止。

限已取得[本組執行權](run-coordination.md)、完成 `start`、觀察為 running 且獨占指定 data 資源的工作端。後端須依登入身分檢查租戶、角色和寫入權，支援 `Idempotency-Key`、同源會話查詢及依業務鍵回查。未具備這些條件時停止。

以下為 `write.json` 範例。將 `group`、`claimId` 換成本次成功領取的值，並逐欄核對受測環境。可以在 `requests` 中加入更多同資源的 POST，每項使用不同的穩定業務鍵。

```json
{
  "version": 1, "runId": "R1", "kind": "api",
  "spec": {
    "target": "http://127.0.0.4:8080", "role": "writer",
    "write": {
      "group": "G1", "claimId": "C1", "resource": "tasks",
      "tenant": "T1", "subject": "S1", "databaseTarget": "test1"
    },
    "requests": [
      {
        "method": "POST", "path": "/tasks", "status": 201, "key": "task1",
        "body": { "key": "task1", "title": "demo" },
        "verify": {
          "path": "/tasks/task1", "status": 200,
          "json": [
            { "path": ["key"], "equals": "task1" },
            { "path": ["title"], "equals": "demo" }
          ]
        }
      }
    ]
  }
}
```

沿用具名角色的三個環境變數。受信任的執行環境另以 `BDD_API_WRITE_SCOPE` 獨立指定授權範圍，例如 `{"tenant":"T1","subject":"S1","databaseTarget":"test1","resource":"tasks","paths":["/tasks"]}`。不得從待測清單自動產生授權。每一筆 POST 路徑須精確列入 `paths`，禁止查詢參數或萬用字元。`body` 必須是 JSON 物件，禁止透過欄位改寫身分、方法或帶入憑證。每個 `key` 必須與 `body.key`、`verify.path` 的最後一段和回查的 `key` 斷言相同。回查路徑固定為新增路徑接上 `/` 與業務鍵。

僅在明確獲准新增後執行。預覽會核對整批規格與派工，無網路請求或寫入登記。套用時沿用原目錄、清單與旗標。

```sh
bdd api batch --dir "<本輪目錄>" --run-id R1 --file write.json --allow-write
bdd api batch --dir "<本輪目錄>" --run-id R1 --file write.json --allow-write --apply "<預覽代碼>"
```

1. 先檢查整批授權。每筆 POST 前以相同 Bearer 權杖 GET `/_bdd/session`，須回 200 且 `runId`、`role`、`tenant`、`subject`、`databaseTarget`、`resource` 全部符合，`writeAuthorized` 須為 `true`。
2. 重新核對執行權並完成 `begin-write` 才送一次。操作鍵也是 `Idempotency-Key`，取 `[databaseTarget, tenant, resource, key]` 緊湊 JSON 的 UTF-8 SHA-256。換輪、換執行權或改內容都不改變同鍵的操作識別。
3. POST 須回 201 和相符的 JSON `key`，再以 GET 回查。200 與全部斷言均符合才保存請求內容和回查原文的雜湊並執行 `resolve-write`。查看各筆 `httpStatus`、`verifyStatus` 與 `elapsedMs`。

出現 `blocked` 就停止，後續項目為 `not-run`。遇到 `pending: true`、斷線、回執遺失或登記衝突，先按[獨占寫入與查證](run-write.md)查明原登記及業務結果。禁止直接重跑、換鍵重送或自行解除占用。已確認的早先項目會保留。
