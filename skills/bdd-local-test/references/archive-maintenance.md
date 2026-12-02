# 還原與維護歷史封存

建立、還原及重新壓縮封存時，ZIP 項目與還原檔案各以 20,000 個為限，還原總大小上限為 4 GiB（含 aliases），manifest 上限為 8 MiB。舊 `evidence.zip` 也適用項目數與還原大小上限。
歷史封存轉 WebP 需要 Pillow 13.0.0 以上的穩定版本，只接受副檔名與實際格式一致的單幀 PNG、JPEG 或 BMP，最多 3,200 萬像素。發版測試使用鎖定版本與雜湊的 Pillow wheel。

## 還原既有封存

ZIP 內第一層是輸出資料夾名稱，`bdd-manifest.json` 記錄每個檔案的 SHA-256、大小、aliases、受測 commit、是否已遮罩。只用系統內建解壓縮也能看到報告與所有不重複的截圖；要完整還原（含 aliases）用：

```bash
node "<skill 目錄>/scripts/bdd.mjs" extract --archive <zip> --to <repo>/.bdd
```

還原時不覆蓋既有檔案（同內容略過、不同內容停止），也不解出 manifest，所以還原後的資料夾可以直接接續下一輪並再次封存。

封存或重新壓縮時，若圖片轉成 WebP，封存內的 `coordination/attempt-<N>/result.json` 也會同步更新逐情境的 `evidence` 路徑。還原早期封存後，若結果仍引用已轉檔的原圖，彙總會核對 `masking.json` 的 `derivedFrom` 與 WebP 實際雜湊，再採用對應圖片。

## 重新壓縮既有封存

1.3.0 以前的封存（或封存時沒有 Pillow）截圖仍是 PNG，可以事後轉成無損 WebP：

```bash
node "<skill 目錄>/scripts/bdd.mjs" recompress --archive <zip>
```

路徑與檔名不變，索引追加 `recompressed` 事件，狀態（例如 `uploaded-verified`）不變。issue 上的附件仍是原本的 PNG 版，那是正式紀錄，不重新上傳；索引以 `issueCopySha256` 記錄那一版的 SHA-256。`bdd.mjs prune` 以 manifest 的 `originalSha256` 比對工作區原圖，所以重新壓縮後仍可據以清理。

## 清理工作區證據

先重新核對[執行前的 issue 交付條件](archive.md#執行前核對-issue-交付)，即使既有 ZIP 已是 `uploaded-verified` 也不能略過。預設合併收尾須同時滿足 issue 交付核對與下列封存涵蓋條件，才能套用清理計畫；不能僅憑腳本回傳 `prune` 就刪除。

清理舊封存時，索引狀態用於定位附件。若 Redmine 保存的是 ZIP，重新讀取附件、確認 ZIP 的 SHA-256 相同，並確認待清理圖片可從附件取回。封存內的報告、驗證紀錄及情境先另存並驗證。無法確認副本的圖片保留。混合已確認與未確認圖片的 ZIP，須有可驗證的選擇性清理結果才可移除原檔。

單一主題結案時，`--topic` 接受一個 `.bdd/` 直屬主題目錄的完整名稱，逐字比對。先預覽並核對計畫，再用相同名稱套用。名稱無效或找不到主題時會報錯停止。省略 `--topic` 會處理指定工作樹的全部主題。

```bash
node "<skill 目錄>/scripts/bdd.mjs" prune --repo . --topic "5410-orders"
node "<skill 目錄>/scripts/bdd.mjs" prune --repo . --topic "5410-orders" --apply
```

預覽多個主題時可用 `prune --repo . --compact`。每筆保留 `topic`、`action`、`bytes`，以 `reasons[item.reasonIndex]` 讀取完整原因（索引從 0 起）。主題路徑為 `repo/.bdd/<topic>`。`coveredBy` 按原順序列出封存路徑，省略時代表空陣列。核對計畫後，`--apply --compact` 也會以相同格式回報實際清理結果。

清理工具核對同一 repo、同主題且已登記為 `uploaded-verified` 的 ZIP，讀取封存中的實際內容並驗證 SHA-256。只有 `evidence/` 每個檔案與 `evidence.zip` 每個項目的內容都有對應副本，才可清理。對匯入後轉成 WebP 的原圖，還須有本工具逐像素驗證後寫入索引的來源雜湊。舊匯入缺少該紀錄時，保留無法以相同內容核對的原圖。

報告、情境、遮罩紀錄與 Git 已追蹤的證據均保留。結果為 `keep` 時，依 `reason` 核對原因。如果清理中斷並留下 `.bdd-prune-*` 暫存目錄，先確認程序已結束，再核對其中的 `evidence/`、`evidence.zip` 與原路徑，保留兩邊仍需復原的檔案。

## 遷移舊資料（使用者要求搬移時）

舊版留下的資料分兩種，處理方式不同：

1. **舊版封存 ZIP**（例如主 checkout 的 `.claude/bdd-archives/*.zip`，沒有 manifest）：原檔匯入封存庫的 `<單號>/legacy/`，不重新打包，SHA-256 不變；issue 上有同一個檔案時，再登記 `uploaded-verified`。
   ```bash
   node "<skill 目錄>/scripts/bdd.mjs" archive-index --import --archive <舊 zip> --repo . --issue <單號> --topic <輸出資料夾名> --commit <短 SHA> --note "<來源說明>" --move
   ```
2. **工作區的 `.bdd/<單號-主題>/`**（含 `evidence/` 或 `evidence.zip`）：照一般流程封存。舊截圖沒有遮罩登記，而且不會上傳時，用 `--allow-unmasked-reason "<理由>"` 明確放行，manifest 會記下未遮罩清單與理由；這種封存**不可上傳 issue**。之後用 `bdd.mjs prune --allow-local-only` 清理工作區證據，清完後本機封存庫就是唯一的完整副本。

進行中的單（功能分支還沒併回、還會再跑下一輪的）不要遷移。
