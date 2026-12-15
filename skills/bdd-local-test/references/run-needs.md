# 資源缺口交接

[主代理摘要](run-query.md)加 `--needs`，先派就緒組。僅計前組完成、未領取的資源等待組。按 ID 列 owner、firstGroup、groups。

- 多項加 `--affected-limit 2`，每項至多兩組。單項用 `--resource product-P`，ID 不分大小寫。
- affected 按核准順序列 groupId、attempt、access。--limit 預設三筆，限制資源及單查預設組數。餘數看 needsOmitted、affectedOmitted。

按原件驗租戶、角色、狀態。空表不證明就緒，缺口不等於不存在，勿據此啟動或寫入。

可合併 --owner 名稱、--resource-type data、--access exclusive-write 精確篩選，先篩再計數。

多項用 --needs-limit N 獨立限筆，--needs-offset N 跳過前 N 種，needsOmitted 只計後續。狀態有變從頭查。
