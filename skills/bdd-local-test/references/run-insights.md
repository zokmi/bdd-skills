# M3 耗時、角色摘要與報告

接續[本機調度](run-coordination.md)。以下命令接在 `node "<skill 目錄>/scripts/bdd.mjs" run` 後，都帶 `--dir <派工根目錄> --run-id <本輪 ID>`。

- `summary --role coordinator` 只看數量、首個可派組及異常。需要詳情才用 status 或 resume --preview。
- `summary --role worker --group <組別>` 只讀本組核准項 ID、首案、資源引用、派工雜湊及下一步。摘要不構成執行授權，也不替代 assignment.json。
- `timing --brief` 讀全批首案、最長等待、已量測、待定與缺值數。省略 --brief 查同一清單各組歷次 attempt。
- `report` 將 Markdown 單行輸出至標準輸出。確認結束碼 0 且版本相符後，將該行放入 REPORT.md 的〈BDD 執行模式〉對應批次，依[準備耗時](preparation-timing.md)補充服務、測資及授權細項。勿直接覆寫報告。以上查詢都不更新檔案。

## 記錄時刻

claim 前在本輪 run-state.json 根層提供 approvedAt（本批核准確認時刻）。各組在 groups 對應項目加 prerequisites，列首個核准情境全部必要前置的本輪確認時刻。只用代碼，勿帶機密。範例為一組的新增欄位。

```json
{"prerequisites":[{"id":"api","at":"2026-12-13T10:00:02+08:00"},{"id":"product-P","at":"2026-12-13T10:00:04+08:00"}]}
```

不得早於本批核准或晚於 observedAt。未掌握完整前置時省略 prerequisites。就緒取其中最晚時刻，claim 封存本次觀察。開始後若需重新準備，保留紀錄，依中斷流程另開 attempt。

完成首個正式操作後，在 finish 或 interrupt 前，依操作日誌記錄一次 `first-operation --group <組別> --claim-id <本次 ID> --at <含時區的操作開始時刻>`。此命令寫入本機事件，不重送業務操作。操作須介於 start 與登記當下。查詢、派工、啟動、建測資與探測均不可代替實測時刻。

首案從 approvedAt 算到最早實際操作。就緒後等待另按 attempt 計算，與全批首案可能分屬不同組。缺必要時刻標未量測，尚未操作標待定，純工程批次不適用。時間以 UTC 回傳，耗時以毫秒計算。來源為執行者提供的時刻，須核對日誌及時鐘。舊輪不補估。

若漏登操作的組可能更早開始，first 僅代表已知紀錄，firstMs 暫不採計。確認在首案之後才 start 或未啟動即中斷的組，不影響已知首案。前置 ID 去除頭尾空白後不得重複；時刻倒置不計入等待統計。

先用 `summary --role coordinator --brief` 看缺口數與首個建議，待查寫入和中斷優先。`summary --role worker --group <組別> --brief` 省略完整項目與資源清單。`resume --preview --brief` 統計各動作，只列需處理的組別、attempt、原因與動作，查證時再按組讀完整回執。

firstMs 無法計算時，firstGap 標明原因。approval-conflict 表示核准時刻不一致，approval-missing 或 operation-missing 表示時刻缺漏，not-started 表示尚未開始，engineering-only 表示純工程，review-required 表示需重審。不同時區先換算成 UTC。

`run timing --group <組別>` 僅計算該組的首案、最長等待、歷次 attempt 和筆數。回執含 groupId，可加 --brief 省略明細。查全批或產生報告時省略 --group；run report 僅接受全批。

並行派工顯示 prerequisite-timing 時，核對 approvedAt、前置 ID 是否重複，以及時刻是否落在核准到觀察之間。其他已就緒組仍可先執行。

大量續測先用 `resume --preview --brief --limit 3`。actions 統計全部選取組，preview 優先列待查寫入、其次中斷，同級依核准順序。omitted 是未列出的待處理筆數，取完整清單時省略 --limit。

報告按 attempt 計數，同組重試分開統計。最長等待只比較有完整就緒與操作時刻的嘗試。
