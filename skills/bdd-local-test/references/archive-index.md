# 查詢與登記歷史封存

## 索引與狀態

`index.jsonl` 每行一個事件，只增不改；每個封存檔的目前狀態以最後一筆 `status` 為準：

| 狀態 | 意義 |
|------|------|
| `local-only` | 剛建立，只在本機 |
| `uploaded` | 已上傳 issue，尚未確認可下載 |
| `uploaded-verified` | 已上傳並確認附件可下載；**只有這個狀態允許清理工作區證據** |
| `superseded` | 同主題有更新的封存；檔案保留，但不再當作清理依據 |

`recompressed` 事件只換檔案內容，不改狀態。

上傳並確認後登記（附件 ID 或網址必填；登記前會重算 SHA-256，與建立時不同就拒絕）：

```bash
node "<skill 目錄>/scripts/bdd.mjs" archive-index --mark --archive <zip> --status uploaded-verified --attachment <附件 ID 或網址>
```

用 `--brief` 取得路徑、單號、主題、狀態、檔案存否、附件及適用的 `legacy`／`recompressed` 標記。查 SHA-256、commit 或時間時，每個候選的 `archive` 原值各傳一次 `--entry`。庫內路徑相對於 `archiveRoot`，庫外為絕對路徑。一次查多筆只讀一次索引，相同路徑合併，按首次登記順序列出命中項目。

`--repo` 用來定位封存庫。多個 repo 共用庫且查詢限定特定 repo 時，用 `--entry` 讀取完整紀錄，比對 `repo` 與主工作樹、`sourceDir` 與來源目錄。舊紀錄來源不足時列待確認，交付或清理僅採用可確認屬於指定 repo 的副本。

```bash
node "<skill 目錄>/scripts/bdd.mjs" archive-index --list --repo . --issue <單號> --brief
node "<skill 目錄>/scripts/bdd.mjs" archive-index --list --repo . --entry "<路徑一>" --entry "<路徑二>"
```

盤點封存索引時，用 `--list --count-by-status` 取得命中總數 `count` 與依目前狀態分組的 `byStatus`。可搭配相同的單號、主題、路徑與狀態篩選。此模式只重播索引；核對實體檔案或附件時，再以 `--brief` 或 `--entry` 讀取明細，依交付規則另驗副本。

只核對待下載確認的附件時，加 `--only-status uploaded`。此選項依索引重播後的目前狀態篩選，可搭配 `--brief`、單號、主題或多筆路徑，`count` 是命中數。其餘可用狀態見上表。

`--list` 預設列出完整紀錄。`--issue`、`--topic` 和 `--entry` 可合併篩選，無符合紀錄時回傳空清單。`--archive` 用來定位索引。

清理舊封存時，索引狀態用於定位附件。若 Redmine 保存的是 ZIP，重新讀取附件、確認 ZIP 的 SHA-256 相同，並確認待清理圖片可從附件取回。封存內的報告、驗證紀錄及情境先另存並驗證。無法確認副本的圖片保留。混合已確認與未確認圖片的 ZIP，須有可驗證的選擇性清理結果才可移除原檔。

處理既有 ZIP 匯入時見[舊資料遷移](archive-maintenance.md#遷移舊資料使用者要求搬移時)。準備清理時依[清理工作區證據](archive-maintenance.md#清理工作區證據)核對交付與封存涵蓋。
