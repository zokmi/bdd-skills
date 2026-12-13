# 跨組測資盤點

多組已有結構化清單時，用 `node "<skill 目錄>/scripts/bdd.mjs" fixture-summary --run-id batch1 --file A.json --file B.json` 唯讀彙整。單組可直接引用報告，無須另製檔案。

```json
{"runId":"batch1","items":[{"target":"db1","tenant":"t","type":"order","id":"01","owner":"a","proof":"REPORT.md#A","origin":"created","state":"ready"}]}
```

用相同任務的最新盤點。目標代號須唯一對應實際資料範圍，無租戶用明訂代號。ID 用原字串。origin 填 created、existing、borrowed 或 unknown。state 填 ready、in-use、removed、rolled-back 或 unknown。ready 表示仍存在且可安全移除。只列本次新建、有 owner 及建立依據、各組一致的 ready 項目。回執不代表刪除授權，工具不連庫。

已有指示的項目在原盤點記 `decision`。保留填 `keep`，明確不保留填 `remove`，已問但未確定填 `asked`。任一組有記錄就不重問該筆。先排除不可處理項目（excluded），其餘分已問或已有指示（handled）和待詢問（pending）。只有 `needsQuestion` 為 true 且已完成全批盤點才合併詢問。asked 或決定衝突時保留，remove 仍須核對原始回覆與最新狀態。

詢問時加 `--brief`，只取 pendingCount 及按目標、租戶、種類分組的筆數，附原清單位置。核對個別 ID 時省略此選項。任一清單無效時整批停止，不使用部分結果。

已知派工 runId 時以 `--run-id` 鎖定，單一舊檔或整批誤用舊任務也會被攔下。錯誤位置依去重後的檔案順序從 1 起算，列索引從 0 起算。

需要解釋為何免問時加 `--brief --explain`。每筆只計一次。排除理由優先順序為非本次新增、使用中、已移除或回滾、未核實、建立證據衝突。已處理項目分 keep、remove、asked、conflict，混合決定一律列衝突，保留待核對。統計不作為清理授權。

跨組資料有疑義時單獨加 `--conflicts-only`。依發現衝突的順序輸出，每個身分只回傳第一對可核對的建立證據差異及第一對決定差異，用去重後檔號與列索引定位。即使另有排除原因仍可查詢，不回傳實體 ID 或證據，不據此清除或重問。

只核對總數或判斷是否有待詢問項目時，可用 `--counts-only` 省略身分與分組，仍可加 `--explain`。正式詢問需要各組筆數時直接用 `--brief`，不必先跑計數。
