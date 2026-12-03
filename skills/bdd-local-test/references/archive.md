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

設定封存庫、附件上限及 WebP 時，依[封存設定](archive-configuration.md)核對允許的位置與設定來源。

## 遮罩：在截圖當下處理

依[截圖遮罩指引](screenshot-masking.md#截圖時遮罩)擷取、登記與核對圖片。

## 封存

### 執行前：核對 issue 交付

執行封存命令前，依[封存前交付核對](archive-predelivery.md)完成本輪回讀、審核與證據保留判定。

```bash
node "<skill 目錄>/scripts/bdd.mjs" archive --dir <最終 .bdd/單號-主題>
```

送出前若 `exceedsAttachmentLimit` 為 true，依[封存建立與交付大小](archive-creation.md)處理。查核證據、情境快照、圖片轉換和索引，或處理中斷後的鎖檔時，也依該指引。還原封存則依[還原既有封存及別名](archive-maintenance.md#還原既有封存)。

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
