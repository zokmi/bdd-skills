# 耗時查詢與報告

指令接在 `node "<skill 目錄>/scripts/bdd.mjs" run` 後，帶 `--dir <派工根目錄> --run-id <本輪 ID>`。查詢唯讀。登記前置與首次操作見[計時](run-clock.md)，查派工摘要見[本輪進度](run-query.md)。

- `timing --brief` 讀全批首案、最長等待、已量測、待定與缺值數。省略 --brief 查同一清單各組歷次 attempt。
- `report` 將 Markdown 單行輸出至標準輸出。確認結束碼 0 且版本相符後，將該行放入 REPORT.md 的〈BDD 執行模式〉對應批次，依[準備耗時](preparation-timing.md)補充服務、測資及授權細項。勿直接覆寫報告。

首案從 approvedAt 算到最早實際操作。就緒後等待另按 attempt 計算，與全批首案可能分屬不同組。缺必要時刻標未量測，尚未操作標待定，純工程批次不適用。時間統一 UTC，耗時毫秒。核對執行者日誌與時鐘，舊輪不補估。

若漏登操作的組可能更早開始，first 僅代表已知紀錄，firstMs 暫不採計。確認在首案之後才 start 或未啟動即中斷的組，不影響已知首案。時刻倒置不計入等待統計。

firstMs 無法計算時，firstGap 標明原因。approval-conflict 表示核准時刻不一致，approval-missing 或 operation-missing 表示時刻缺漏，not-started 表示尚未開始，engineering-only 表示純工程，review-required 表示需重審。

`run timing --group <組別>` 僅計算該組的首案、最長等待、歷次 attempt 和筆數。回執含 groupId，可加 --brief 省略明細。查全批或產生報告時省略 --group；run report 僅接受全批。

報告按 attempt 計數，同組重試分開統計。最長等待只比較有完整就緒與操作時刻的嘗試。
