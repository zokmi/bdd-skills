# 資源缺口交接

在[主代理摘要](run-query.md)加 `--needs`，先派就緒組。needs 依資源 ID 合併未核實項，列 owner、firstGroup、組數 groups。只計因資源等待、未領取且前組完成者。

需逐組交接才加 `--resource product-P`（ID 不分大小寫）。affected 列 groupId、attempt、access。依核准順序預設三筆，--limit 各限 ready 與資源或受影響組。餘數看 omitted、needsOmitted、affectedOmitted。

owner 按原件分驗租戶、角色與狀態。空清單不證明就緒，缺口不代表不存在，勿據此啟動或寫入。
