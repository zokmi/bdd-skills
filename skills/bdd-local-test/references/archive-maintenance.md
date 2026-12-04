# 還原與維護歷史封存

建立、還原及重新壓縮時，ZIP 項目、還原檔案各限 20,000 個，還原總量含 aliases 限 4 GiB，manifest 限 8 MiB。舊 `evidence.zip` 同受項目數與還原大小限制。

## 還原既有封存

ZIP 首層是輸出資料夾，`bdd-manifest.json` 列各檔 SHA-256、大小、aliases、受測 commit 與遮罩狀態。系統解壓可讀報告與所有去重後的截圖。要還原 aliases 並接續驗證，使用下列命令。

```bash
node "<skill 目錄>/scripts/bdd.mjs" extract --archive <zip> --to <repo>/.bdd
```

同名同內容略過，內容不同即停止。工具省略 manifest，還原後可接續下一輪及再次封存。

## 重新壓縮既有封存

1.3.0 以前或封存時缺 Pillow 的 PNG 可事後轉無損 WebP。轉檔需 Pillow 13.0.0 以上穩定版，發版測試用鎖定版本與雜湊的 wheel。只接受實際格式與副檔名相符的單幀 PNG、JPEG、BMP，最多 3,200 萬像素。

```bash
node "<skill 目錄>/scripts/bdd.mjs" recompress --archive <zip>
```

| 對象 | 轉檔後如何核對 |
| --- | --- |
| 本機 ZIP | 路徑與檔名不變，索引追加 `recompressed`，保留原狀態（如 `uploaded-verified`）。`prune` 以 manifest 的 `originalSha256` 比對工作區原圖。 |
| 情境證據 | 封存或重壓會更新 `coordination/attempt-<N>/result.json` 逐情境的 `evidence` 路徑。舊封存還原後若仍引用原圖，彙總核對 `masking.json` 的 `derivedFrom` 與 WebP 實際雜湊。 |
| Issue 附件 | 保留已上傳的原 PNG 版本，免重傳，索引以 `issueCopySha256` 記其 SHA-256。 |

## 清理工作區證據

依[清理預覽、涵蓋核對及中斷復原](archive-cleanup.md)辦理。即使 ZIP 已登記 `uploaded-verified`，套用前仍須回讀適用的 issue 交付並確認圖片可取回。

## 遷移舊資料（使用者要求搬移時）

進行中的單（分支尚未合併、仍會再驗）保留原位。已結案依來源選擇適用做法。

- **舊 ZIP 無 manifest**　如主 checkout 的 `.claude/bdd-archives/*.zip`，原檔匯入 `<單號>/legacy/`，免重新打包，SHA-256 不變。issue 上已有相同檔案才登記 `uploaded-verified`。
  ```bash
  node "<skill 目錄>/scripts/bdd.mjs" archive-index --import --archive <舊 zip> --repo . --issue <單號> --topic <輸出資料夾名> --commit <短 SHA> --note "<來源說明>" --move
  ```
- **舊工作區有 `evidence/` 或 `evidence.zip`**　將 `.bdd/<單號-主題>/` 依一般流程封存。舊截圖無遮罩登記且不會上傳時，才用 `--allow-unmasked-reason "<理由>"`，manifest 記未遮罩清單與理由。此封存不可上傳 issue。用 `prune --allow-local-only` 清理後，本機封存庫為唯一完整副本。
