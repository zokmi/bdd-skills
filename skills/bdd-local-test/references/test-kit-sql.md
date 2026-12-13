# SQL Server（選配）

從受測 worktree 載入[共通設定](test-kit.md)，先確認資料庫授權，查詢綁定參數。同一授權範圍的查詢可共用穩定測資。需驗業務角色能否看到該筆時，用該角色於 UI／API 實測。寫入依[共用測資規則](service-data-preparation.md)安排。啟用 `kit.database.enabled`，在受測專案安裝 `mssql`。工具首次 DB 操作才從專案解析驅動。

BDD 驗證只做查詢，禁止藉批次寫入。多項前置可在同一授權範圍用 `querySets` 一次查回，依 ID 核對歸屬與狀態。需要連線覆寫或程式範例再讀[查詢與連線設定](sql-examples.md)。

| 需要的結果 | 操作與生命週期 |
| --- | --- |
| 第一個結果集／多個結果集 | `query(sql, params)` 取第一組；`querySets(sql, params)` 一次送出多個 SELECT，依序回傳每組列（含空結果）。兩者都綁定參數。`run(sql)` 仍可執行 SQL 批次並取全部結果集。 |
| 同組多次查詢 | 用 `db.withSession(async session => { ... })` 共用池，等待 `session.query()` 或 `session.run()`。回呼返回或拋錯都會等已送出查詢結束再關池。請求可能落在不同連線，跨請求交易或暫存表須選能維持其語意的操作。 |
| 交易應用鎖 | `holdAppLock(resource, holdMs)` 回傳 `{ got, held, release }`。以 `try/finally` 呼叫 `await lock.release()`。逾時亦嘗試回收。 |
