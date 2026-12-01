# SQL Server（選配）

從受測 worktree 執行，設定與模組載入方式見[共通設定](test-kit.md)。

設定 kit.database.enabled，並在受測專案的 Node 依賴中安裝 mssql（Strict 需支援 TDS 8.0 的 Tedious）。工具在第一次 DB 操作時，才從專案解析驅動。環境變數值優先。appsettings 清單由基礎到環境專屬，後出現的同名 ConnectionStrings 欄位覆寫前值。路徑相對 worktree 根目錄，檔案需為 JSON。SQL 驗證字串可用引號及雙引號跳脫，支援主機、具名執行個體和 TCP 埠。Encrypt 預設開啟並驗證憑證，Strict 保留 TDS 8.0 行為。

```js
import { loadKitConfig } from '<skill>/scripts/lib/kit-config.mjs';
import { createDb } from '<skill>/scripts/db.mjs';
const kit = loadKitConfig();
const db = createDb(kit.database);
const rows = await db.query('SELECT Status FROM dbo.Example WHERE Id = @id', { id: fixtureId });
```

run(sql) 回傳批次的全部結果集，query(sql, params) 回傳第一個結果集。holdAppLock(resource, holdMs) 回傳 { got, held, release }，以交易持有鎖。用 try/finally 呼叫 await lock.release()，逾時也會嘗試回收。仍須在啟動前確認資料庫授權及測試資料隔離，並使用參數綁定測試資料。

同一組驗證需要多次查詢時，用 `db.withSession(async session => { ... })` 共用一個連線池。透過 `session.query()` 或 `session.run()` 送出查詢並等待結果。回呼結束或丟出例外時，工具會等已送出的查詢結束並關閉連線池。連線池內的請求可能分配到不同 SQL Server 連線，跨請求依賴交易或暫存表時應沿用有該語意的操作。
