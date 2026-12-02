# BDD 封存、遮罩與清理

## 目前的截圖保留規則

新測試依[截圖保留規則](screenshot-masking.md#保留哪些截圖)執行。本頁圖片封存指令供歷史封存讀取、還原及追溯。

清理歷史證據前，先依[清理工作區證據](archive-maintenance.md#清理工作區證據)核對交付副本。

## 歷史封存流程

建立、還原及重新壓縮封存時，ZIP 項目與還原檔案各以 20,000 個為限，還原總大小上限為 4 GiB（含 aliases），manifest 上限為 8 MiB。舊 `evidence.zip` 也適用項目數與還原大小上限。
歷史封存轉 WebP 需要 Pillow 13.0.0 以上的穩定版本，只接受副檔名與實際格式一致的單幀 PNG、JPEG 或 BMP，最多 3,200 萬像素。發版測試使用鎖定版本與雜湊的 Pillow wheel。

這一節保留舊版的封存、索引及還原規格，供辨識歷史資料。截圖遮罩仍適用於目前的 Redmine 交付流程。腳本位於 `<skill 目錄>/scripts/`，輸出為 JSON。

| 用途 | Node.js 入口 |
|---|---|
| 登記、檢查及補套截圖遮罩 | `bdd.mjs mask-evidence` |
| 建立封存並登記索引 | `bdd.mjs archive` |
| [還原封存及別名](archive-maintenance.md#還原既有封存) | `bdd.mjs extract` |
| [查詢與標記封存](archive-index.md)、[匯入](archive-maintenance.md#遷移舊資料使用者要求搬移時) | `bdd.mjs archive-index` |
| 重新壓縮既有封存 | `bdd.mjs recompress` |
| 預覽或執行證據清理 | `bdd.mjs prune` |

## 三層儲存

以下三層均保存每輪執行結果；Git 另存模組規格與共用設定，不提交本輪報告、驗證或遮罩紀錄。見 [版控分工](version-control.md)。

| 層 | 位置 | 存什麼 | 生命週期 |
|----|------|--------|----------|
| 工作區 | `<worktree>/.bdd/<單號-主題>/` | `REPORT.md`、`verification.json`、`masking.json`、`evidence/`（模組情境在 `.bdd/modules/`，不在這裡） | 證據在封存並確認上傳後由 `bdd.mjs prune` 清掉；報告保留 |
| 本機封存庫 | 預設 `<使用者目錄>/bdd-archives/<主 checkout 資料夾名>/` | `<單號>/<輸出資料夾名>-<短 SHA>-<時間戳>.zip` 與 `index.jsonl` | 長期保存，只增不改 |
| issue 附件 | 對應 issue | 與本機封存庫同一個 ZIP | 正式紀錄 |

**封存庫不可放在受測 repo 的任何 worktree 內（主 checkout 也算）**。舊版建議的「worktree 上層 `bdd-archives/`」在 worktree 開在 `<repo>/.claude/worktrees/` 底下時，會落在主 checkout 的 `.claude/bdd-archives/`，造成未追蹤檔案、且清理主目錄時會一起被刪；新版腳本會直接拒絕這種位置。

## 專案設定 `.bdd/config.json`（選用）

```json
{
  "archiveRoot": "~/bdd-archives/my-repo",
  "maxAttachmentBytes": 5242880,
  "webp": "auto"
}
```

| 欄位 | 說明 | 未設定時 |
|------|------|----------|
| `archiveRoot` | 本機封存庫根目錄，必須是絕對路徑，可用 `~` 開頭 | 依序看 `--archive-root` 參數、環境變數 `BDD_ARCHIVE_ROOT`，最後用預設位置 |
| `maxAttachmentBytes` | issue 附件大小上限（Redmine 預設 5 MB，以站台設定為準） | 不檢查 |
| `webp` | `auto`：有支援 WebP 的 Python Pillow 就把截圖轉成無損 WebP；`off`：不轉 | `auto` |

同檔的 `mask` 欄位見[遮罩設定](screenshot-masking.md#遮罩設定)。封存時先找本 worktree 的 `.bdd/config.json`，沒有再找主 checkout 的。提交時只保留無敏感資料的團隊共用設定，個人路徑改用參數或環境變數；見 [版控分工](version-control.md)。

## 遮罩：在截圖當下處理

依[截圖遮罩指引](screenshot-masking.md#截圖時遮罩)擷取、登記與核對圖片。

## 封存

### 執行前：核對 issue 交付

合併收尾在執行下列封存命令前，必須先完成 [已授權的 BDD 驗收回寫](closeout.md#已授權的-bdd-驗收回寫)。主代理回讀修正註記，將各項實測值對應到本輪受測 SHA、情境與結果。核准交付的圖片逐檔核對附件識別、連結及可讀性；多項引用同一張圖時核對各項可見細節。將來源與核對結果寫入報告〈issue 交付核對〉。

主代理將從 issue 回讀的實際註記和附件或替代證據交獨立子代理執行「Issue 回覆內容審核」。最終交付取得 `PASS` 後才依[服務停止](service-stop.md)與證據清理條件收尾。註記、附件、回讀或審核仍有缺漏時，保留本輪服務、`evidence/`、報告、驗證紀錄及 worktree，補正後重新回讀並送審。交付阻塞時回報待處理項目，暫停最終封存、`bdd.mjs prune --apply` 與 worktree 移除。

使用者明確只要報告／本機封存，或要求遷移舊資料時，依該限定範圍處理並記錄不適用原因；不擴張成 issue 更新或自動移除 worktree 的授權。進行中的交付不得套用舊資料遷移的 `--allow-local-only` 例外。

`bdd.mjs archive` 檢查本機內容，`bdd.mjs prune` 檢查封存涵蓋。`uploaded-verified` 表示 ZIP 附件已確認可下載；修正註記及必要附件的交付狀態由主代理回讀 issue 確認。

```bash
node "<skill 目錄>/scripts/bdd.mjs" archive --dir <最終 .bdd/單號-主題>
```

腳本依序：

1. 檢查 `REPORT.md`、`verification.json` 與證據路徑。輸出資料夾可保留舊格式 `.feature`，當輪受測情境取自驗證紀錄。只有報告文字作為證據時，`evidence/` 可省略或留空。最後一輪的每個情境或工程檢查都要能追溯到有實測內容的報告段落，例如 `### IC-01` 下記錄實際操作與觀察值。派工結果可用 `REPORT.md#<段落>` 明確對應其他標題，工具會核對 `result.json` 引用的驗證輪次、項目、報告與附件。已指定或登記的本機證據若有缺漏，須補齊後再封存。報告連結的 Redmine 附件仍依上述交付流程回讀。
2. **攤平**：舊輪次的 `evidence.zip` 解回 `evidence/`；同名同內容略過，同名不同內容就停止。`evidence.zip` 本身不收入封存。
3. **遮罩檢查**：每張圖片都要有有效的遮罩登記，否則列出缺漏的檔案並停止。
4. **情境快照**：依 `scenarios` 從受測 commit 取出當時的 `.feature`，放在 ZIP 的 `features/<模組路徑>/`。紀錄的 blob 與受測 commit 不符，或受測時情境未提交，就停止。
5. **轉無損 WebP**：只有 `evidence/` 內有 PNG／JPG／BMP 時才偵測 Pillow。轉成無損 WebP 後，解碼回來逐像素比對一致且檔案變小才採用，其餘保留原檔並記在 manifest 的 `webp.skipped`。ZIP 內的 `masking.json` 改以 `.webp` 登記（保留 `derivedFrom`），`.md` 檔裡的截圖連結改成 `.webp`；工作區的原檔都不動。有待轉圖片但找不到 Pillow 時，保留原格式並記錄 `webpUnavailable`。
6. **去重**：內容相同的檔案只存一份，其餘記在 `bdd-manifest.json` 的 `aliases`。
7. 打包成暫存檔，逐檔核對 SHA-256 後才搬到封存庫；任何失敗都不留半成品。
8. 在 `index.jsonl` 追加 `created`。同 repo、同單號及同主題的下一份封存會取代前一份。分組封存以組別為主題，每張單的同名組別各自保留有效的版本。

純文字封存會檢查明確的附件路徑，也能辨認派工中「保留含該賽事與名稱的遮罩截圖」這類指示。核對人仍須比對完整的核准清單、條件式的截圖要求以及實際操作。單組多輪沿用同名段落時，工具核對當前報告與最後一輪所列編號，正文的實測版本由報告作者及審核者確認。派工會核對最新 attempt 引用的驗證輪次，請從各組的輸出目錄分別封存。

讀取舊索引時，若建立紀錄可證明自動取代事件把兩張不同單號的封存連在一起，會略過該事件，依其餘紀錄還原狀態與附件。手動標記與單號無從判定的歷史取代仍按原紀錄處理。

受測 SHA 預設取 `verification.json` 最後一輪的 `head`。單號取主題目錄名稱開頭的數字。從 `.bdd/<單號>-<主題>/groups/<組別>` 或 `.bdd/<單號>-<主題>/<批次>/groups/<組別>` 建立分組封存時，單號都取自上層主題目錄。必要時可用 `--commit`、`--issue` 明確指定。輸出的 `exceedsAttachmentLimit` 為 true 時，上傳前要拆分，或 issue 只附最後一輪截圖，並註明完整封存只留本機。

依[還原既有封存及別名](archive-maintenance.md#還原既有封存)辦理。

若遮罩或封存程序意外中止，後續寫入可能提示 `masking.json.lock` 或 `index.jsonl.lock` 仍被占用。先確認同一輸出資料夾或封存庫的寫入程序已結束，再將殘留鎖檔移到封存來源以外留存。遮罩可用 `--status` 核對圖片，封存則比對目標 ZIP 的 SHA-256 與索引的 `created` 紀錄後再重試。

## 重新壓縮既有封存

依[重新壓縮既有封存](archive-maintenance.md#重新壓縮既有封存)辦理。

## 索引與狀態

查詢歷史封存、核對附件及標記狀態時，依[封存索引](archive-index.md)。

## 清理工作區證據

依[清理工作區證據](archive-maintenance.md#清理工作區證據)辦理。

## 遷移舊資料（使用者要求搬移時）

依[使用者指定的舊資料遷移](archive-maintenance.md#遷移舊資料使用者要求搬移時)辦理。

## 測試

```bash
node --test "<skill 目錄>/tests/archive-esm.test.mjs" "<skill 目錄>/tests/archive-index.test.mjs" "<skill 目錄>/tests/archive-images.test.mjs" "<skill 目錄>/tests/extract.test.mjs" "<skill 目錄>/tests/prune.test.mjs" "<skill 目錄>/tests/recompress.test.mjs"
```
