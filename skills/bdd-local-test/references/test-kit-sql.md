# SQL Server（選配）

從受測 worktree 載入[共通設定](test-kit.md)，先確認資料庫授權，查詢綁定參數。同一授權範圍的查詢可共用穩定測資。需驗業務角色能否看到該筆時，用該角色於 UI／API 實測。寫入依[共用測資規則](service-data-preparation.md)安排。啟用 `kit.database.enabled`，在受測專案安裝 `mssql`。工具首次 DB 操作才從專案解析驅動。

```js
import { loadKitConfig } from '<skill>/scripts/lib/kit-config.mjs';
import { createDb } from '<skill>/scripts/db.mjs';
const kit = loadKitConfig();
const db = createDb(kit.database);
const rows = await db.query('SELECT Status FROM dbo.Example WHERE Id = @id', { id: fixtureId });
```

| 需要的結果 | 操作與生命週期 |
| --- | --- |
| 第一個結果集／多個結果集 | `query(sql, params)` 取第一組；`querySets(sql, params)` 一次送出多個 SELECT，依序回傳每組列（含空結果）。兩者都綁定參數。`run(sql)` 仍可執行 SQL 批次並取全部結果集。 |
| 同組多次查詢 | 用 `db.withSession(async session => { ... })` 共用池，等待 `session.query()` 或 `session.run()`。回呼返回或拋錯都會等已送出查詢結束再關池。請求可能落在不同連線，跨請求交易或暫存表須選能維持其語意的操作。 |
| 交易應用鎖 | `holdAppLock(resource, holdMs)` 回傳 `{ got, held, release }`。以 `try/finally` 呼叫 `await lock.release()`。逾時亦嘗試回收。 |

同一已授權資料範圍有多種前置時，可一次查回各自的狀態。以下表名與欄位須對應受測專案，參數取自本輪派工。核對擁有者與狀態後，只補缺項。查詢期間仍可能有其他工作寫入，建立時沿用專案既有的唯一鍵或冪等 API。

```js
const [orders, items] = await db.querySets(`
  SELECT Id, Status FROM dbo.TestOrders WHERE TenantId = @tenant AND RunId = @run;
  SELECT Id, Status FROM dbo.TestItems WHERE TenantId = @tenant AND RunId = @run;
`, { tenant: tenantId, run: runId });
```

連線設定優先取環境變數。appsettings 依基礎到環境專屬順序讀取相對於 worktree 的 JSON，後者覆寫同名 `ConnectionStrings` 欄位。SQL 驗證字串支援引號與雙引號跳脫、主機、具名執行個體和 TCP 埠。Encrypt 預設開啟並驗證憑證，Strict 要用支援 TDS 8.0 的 Tedious。
