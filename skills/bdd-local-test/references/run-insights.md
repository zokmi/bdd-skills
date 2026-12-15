# 等待分析與報告

沿用[唯讀查詢](run-query.md)的 run、--dir、--run-id。前置與首次操作須先[登記](run-clock.md)。

- timing --brief 查核准至首案、最長就緒等待及各狀態筆數。加 --group ID 限單組，去掉 --brief 看歷次 attempt。
- 加 --stats 看 waitStats。只計已量測等待，含最短、最長、平均（四捨五入至毫秒）、零等待次數及 P50、P90、P95（排序後向上取整名次）。無樣本為 null。
- report 僅全輪。確認結束碼 0、版本相符，將單行 Markdown 放入 REPORT.md〈BDD 執行模式〉對應批次，依[準備耗時](preparation-timing.md)補服務、測資及授權。勿覆寫報告。

UTC 時刻，毫秒計時。重試分計，首案與最長等待可屬不同組。核對日誌與時鐘，缺值不估，倒置不採計。

firstMs 為 null 查 firstGap。approval-conflict 核准不一致，approval-missing 缺核准時刻，operation-missing 可能漏登更早操作（first 僅最早已知），not-started 未開始，engineering-only 純工程，review-required 須重審。首案後才啟動或未啟動即中斷不影響首案。
