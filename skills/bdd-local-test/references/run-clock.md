# 記錄時刻

claim 前在 run-state.json 根層填本批核准時刻 approvedAt。groups 各組的 prerequisites 列首案全部必要前置確認時刻，只用代碼，勿帶機密。

```json
{"prerequisites":[{"id":"api","at":"2026-12-13T10:00:02+08:00"},{"id":"product-P","at":"2026-12-13T10:00:04+08:00"}]}
```

不得早於本批核准或晚於 observedAt。未掌握完整前置時省略 prerequisites。就緒取其中最晚時刻，claim 封存本次觀察。開始後若需重新準備，保留紀錄，依中斷流程另開 attempt。

完成首個正式操作後，在 finish 或 interrupt 前，依操作日誌記錄一次 `first-operation --group <組別> --claim-id <本次 ID> --at <含時區的操作開始時刻>`。此命令寫入本機事件，不重送業務操作。操作須介於 start 與登記當下。查詢、派工、啟動、建測資與探測均不可代替實測時刻。

沿用[調度](run-coordination.md)的目錄與輪次參數。前置 ID 去除頭尾空白後不得重複。

並行派工顯示 prerequisite-timing 時，核對 approvedAt、前置 ID 是否重複，以及時刻是否落在核准到觀察之間。其他已就緒組仍可先執行。
