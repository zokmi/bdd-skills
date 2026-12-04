# 建立封存的核對與故障排查

單組從該組輸出目錄封存。受測 SHA 預設取 `verification.json` 最後一輪的 `head`，單號取主題目錄開頭數字。兩種分組路徑 `.bdd/<單號-主題>/groups/<組別>` 與 `.bdd/<單號-主題>/<批次>/groups/<組別>` 均取上層主題的單號。必要時用 `--commit`、`--issue` 指定。

| 封存步驟 | 通過條件與產物 |
| --- | --- |
| 1. 報告與證據 | 須有 `REPORT.md`、`verification.json` 及指定或登記的本機證據。可保留舊 `.feature`，當輪情境以驗證紀錄為準。只有報告證據時可無 `evidence/` 或留空，最後一輪每個情境及工程檢查均須對到實測段落，例如 `### IC-01` 下的操作及觀察值。派工可引用 `REPORT.md#<段落>`。核對最新 attempt 的驗證輪次、項目、報告與附件，缺件先補。Redmine 附件另依[交付核對](archive-predelivery.md)回讀。 |
| 2. 攤平舊證據 | `evidence.zip` 解回 `evidence/`，同名同內容略過，內容不同即停止。ZIP 本身不收入封存。 |
| 3. 遮罩 | 每張圖須有有效登記，缺漏列檔名並停止。 |
| 4. 情境快照 | 按 `scenarios` 從受測 commit 取 `.feature` 到 ZIP 的 `features/<模組路徑>/`。blob 不符或受測時情境未提交即停止。 |
| 5. 無損 WebP | 僅在 `evidence/` 有 PNG／JPG／BMP 時偵測 Pillow。解碼逐像素一致且變小才採用。其餘保留原格式，記 `webp.skipped`，缺 Pillow 記 `webpUnavailable`。封存的 `masking.json` 登記 WebP 與 `derivedFrom`，更新 `.md` 截圖連結，工作區保留原檔。 |
| 6–8. 發布與索引 | 相同內容只存一份，其他檔名寫入 `bdd-manifest.json` 的 `aliases`。暫存 ZIP 逐檔核對 SHA-256 成功才搬入封存庫，失敗不留半成品。`index.jsonl` 追加 `created`。同 repo、同單號、同主題的新封存取代舊版，分組以組別為主題，不同單各保留其有效版本。 |

**純文字封存**　工具會查明確附件路徑與指定保留截圖的派工指示。審核者仍要逐項比對核准清單、條件式截圖要求與實際操作。同組多輪共用段落時，工具核對當前報告與末輪編號，報告作者與審核者確認正文實測版本。

**後續處置**

- `exceedsAttachmentLimit` 為 true 時，上傳前拆分，或 issue 只附最後一輪截圖並註明完整封存留本機。取回完整副本依[還原既有封存及別名](archive-maintenance.md#還原既有封存)。
- 舊索引的建立紀錄能證明自動取代誤跨兩張不同單號時，略過該事件，依其餘紀錄還原狀態與附件。手動標記或無法判定單號的歷史取代仍照原紀錄。
- `masking.json.lock`／`index.jsonl.lock` 殘留時，先確認同一輸出目錄或封存庫的寫入程序已結束，再將鎖檔移至封存來源以外留存。遮罩用 `--status` 核圖。封存核對目標 ZIP 的 SHA-256 及索引 `created` 後再重試。
