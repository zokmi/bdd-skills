# 測資查補

依[授權](environment-confirmation.md#必要測資預設授權)核對 dataScope、目標、租戶、角色與可見性。單獨備料限明確授權。啟用[測資記憶](fixture-memory.md)時先查回，失效不代表缺資料。

1. 同輪目標、身分、歸屬及狀態相符即沿用 ID 與證據。其餘按來源及可見範圍去重，首案優先，用[批次 API](fixture-cli-batch.md) 或[唯讀查詢](test-kit-sql.md)。無批次時同範圍同身分穩定 ID 只查一次。按 ID 配對，已驗即交 ID、狀態、來源與證據。
2. 漏回、拒絕、未知不等於不存在。證實缺口才由唯一授權 owner 用 UI／API 補建，按業務鍵查回 ID、歸屬與狀態供共用。正式受測操作留給實測組。
3. 並行登記的獨占 data 寫入依[查證](run-write.md)先 begin-write，查回後 resolve-write。部分成功或逾時先按鍵查原操作，提交不明停相依寫入。確認未建且獲准重送才沿用原冪等鍵。

可變資料、連寫或複測查[序列安排](fixture-sequence.md)。owner 記新增目標、租戶、資源及實體 ID、依據和狀態，最後一次實測或複測後由主代理統一處理[保留決定](fixture-retention.md)。
