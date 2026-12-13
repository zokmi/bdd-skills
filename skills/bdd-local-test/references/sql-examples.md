# SQL Server 查詢與連線設定

確認授權後只做參數化查詢。下列範例以本輪 ID 與專案資料表為準。

```js
import { loadKitConfig } from '<skill>/scripts/lib/kit-config.mjs';
import { createDb } from '<skill>/scripts/db.mjs';
const kit = loadKitConfig();
const db = createDb(kit.database);
const rows = await db.query('SELECT Status FROM dbo.Example WHERE Id = @id', { id: fixtureId });
```

同一已授權資料範圍有多種前置時，可一次查回各自的狀態。以下表名與欄位須對應受測專案，參數取自本輪派工。核對擁有者與狀態後，只補缺項。查詢期間仍可能有其他工作寫入，建立時沿用專案既有的唯一鍵或冪等 API。

```js
const [orders, items] = await db.querySets(`
  SELECT Id, Status FROM dbo.TestOrders WHERE TenantId = @tenant AND RunId = @run;
  SELECT Id, Status FROM dbo.TestItems WHERE TenantId = @tenant AND RunId = @run;
`, { tenant: tenantId, run: runId });
```

連線設定優先取環境變數。appsettings 依基礎到環境專屬順序讀取相對於 worktree 的 JSON，後者覆寫同名 `ConnectionStrings` 欄位。SQL 驗證字串支援引號與雙引號跳脫、主機、具名執行個體和 TCP 埠。Encrypt 預設開啟並驗證憑證，Strict 要用支援 TDS 8.0 的 Tedious。
