---
name: bdd-fixture-prepare
description: 為 BDD 情境盤點、共用與補建必要測資，交接首案 ID、狀態和缺口。
---

# 準備 BDD 測資

依專案規則區分前置與正式動作。僅列清單或待審時只查紀錄，不連線或寫入。單獨備料限明確授權。UI 選項依[預檢](../bdd-local-test/references/ui-first-row.md)核對。

1. 依[環境與資料庫確認](../bdd-local-test/references/environment-confirmation.md)核對目標、租戶、角色及讀寫權。專用測試環境已核實且實測範圍 PASS 時，必要前置查詢及 UI／API 補建沿用預設授權。尊重唯讀限制，不直接寫庫、改動既有資料或觸發外部副作用。
2. 依[查補](../bdd-local-test/references/fixture-lookup.md)共用穩定主檔。已啟用[加密索引](../bdd-local-test/references/fixture-memory.md)先查回。衝突排順序，限 owner 補建，逾時先查回。正式動作留給實測組。
3. 已派工交[首案回執](../bdd-local-test/references/preparation-receipts.md)。逐組交付首案所需 ID、狀態、來源與證據，已就緒者先交。新增清單與建立依據交主代理，勿自行詢問或清理。單獨交付供後續使用的測資保留並註明歸屬。實測任務最後由主代理按[保留決定](../bdd-local-test/references/fixture-retention.md)處理。
