# 穩定測資批次查補

限同一輪的唯一測資 owner、同一隔離槽和已授權的專用測試服務。只處理可共用的前置主檔，不可混入正式情境交易、權限差異或需重設的資料。工具不會連線資料庫、清除或改寫既有資料。

單獨操作時，將[整合範例](workflow-cli.md)的 spec.fixture 物件直接作為以下清單的 spec，勿多包一層 fixture。

```json
{
  "version": 1, "runId": "R1", "kind": "fixture",
  "spec": {
    "project": "demo",
    "scope": {
      "environment": "test", "databaseTarget": "db1", "tenant": "local",
      "role": "admin", "account": "user1", "dataScope": ["venues"],
      "url": "http://127.0.0.4:8080/", "api": "http://127.0.0.4:8080/fixtures/",
      "writeAuthorized": false
    },
    "requests": [
      { "type": "venue", "resourceId": "venues", "alias": "north", "owner": "agent", "requiredState": "ready" }
    ]
  }
}
```

```sh
bdd fixture batch --dir ./run-R1 --run-id R1 --file fixture.json --preview
bdd fixture batch --dir ./run-R1 --run-id R1 --file fixture.json --apply "<預覽代碼>"
```

## 專案須提供的測試介面

使用可信的程序環境綁定 `BDD_FIXTURE_ORIGIN`（本例為 `http://127.0.0.4:8080`），由專案核准的機密服務注入 `BDD_FIXTURE_TOKEN`。僅送往同來源的以下固定路徑。不要寫入清單、命令列、回執或日誌。測試端點需自行驗證 Bearer 身分、租戶、擁有者、範圍與權限。服務沒有此契約時依[既有查補](fixture-lookup.md)核實，禁止將一般服務誤認為測試 API。

1. `GET /fixtures/session` 回傳 200。由伺服器獨立查出 scope 所列欄位，另附 subject、authorized、revoked、fixtureOwner。核對實際環境、資料庫、API、網址、租戶、角色、帳號與完整 dataScope。未授權或撤權即中止。
2. `POST /fixtures/lookup` 必須是無副作用的查詢。輸入為含 items 陣列的物件，回傳 200 及完整陣列。每筆含 type、resourceId、alias、owner、tenant、target（資料庫代碼）、role、subject、authorized、evidence。存在時另含 status 為 found、id、visible 為 true、state 符合預期。只有確實不存在才回 status 為 missing，省略 id、visible 和 state。拒絕、漏回、重複、不可見或狀態不符均不得補建。
3. `POST /fixtures/create` 只接受 item 及 missingEvidence。須實作唯一業務鍵、條件新增和 Idempotency-Key 防重送。成功須回 201 和新建 id、evidence。不可覆寫已有資料。補建後重查全批並比對原 ID 及新增 ID。

## 授權與中斷

單批 1 到 128 筆，測試代碼以英數或底線開頭，其餘可含點與連字號，上限 96 字元。按 type、resourceId、alias 去重，owner 或狀態衝突即停止。結果依需求順序展開。

預設只查詢。只有取得本輪授權後才將 scope.writeAuthorized 設為 true，並於預覽與套用兩次明示 `--allow-create --dir <本輪私有目錄>`。每次新增前再核對登入者的 fixtureOwner 和 writeAuthorized。送出前以排他方式建立 fixture-attempt 記錄，保留至完整盤點結束。多程序必須共用該目錄及唯一 owner，跨目錄須依靠服務端防重。

補建限派工前的唯一 owner。已設 BDD_HANDOFF_DIR 或本輪已有 run-state.json 時限唯讀，獨占寫入須依[登記與查證](run-write.md)取得執行權再處理，不可改目錄規避。

遇到 verify-write 時核對 attempted、checked、原始回執及實際資料。斷線後即使查到同鍵，未確認新建 ID 不列為本次新增。禁止因中斷刪除標記、重送或推定可清理。成功後由 owner 依[測資保留](fixture-retention.md)處理。
