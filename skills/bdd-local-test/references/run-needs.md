# 資源交接

[主代理摘要](run-query.md)加 --needs。先派就緒組。只計依賴已完成、未領取的資源等待組。

- --owner 名稱、--resource-type data、--access exclusive-write 可合併精確篩選。--resource ID 單查忽略大小寫。
- 多項用 --needs-limit N、--needs-offset N 限量及跳過資源，needsOmitted 計後續。
- --affected-limit N 按核准順序列各項前 N 組、attempt、權限。單查可用 --affected-offset N 跳組，affectedOmitted 計後續。兩種限量預設沿用 --limit（3），多項須指定才列組。變動從頭查。

核對原件、租戶、角色及狀態。缺口不證明資源不存在，空表不證明就緒，勿據此啟動或寫入。
