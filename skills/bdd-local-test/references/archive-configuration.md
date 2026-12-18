# 專案封存設定

```json
{
  "archiveRoot": "~/bdd-archives/my-repo",
  "maxAttachmentBytes": 5242880,
  "webp": "auto",
  "webpWorkers": 4,
  "webpCache": true
}
```

| 欄位 | 說明 | 未設定時 |
|------|------|----------|
| `archiveRoot` | 本機封存庫根目錄，必須是絕對路徑，可用 `~` 開頭 | 依序看 `--archive-root` 參數、環境變數 `BDD_ARCHIVE_ROOT`，最後用預設位置 |
| `maxAttachmentBytes` | issue 附件大小上限（Redmine 預設 5 MB，以站台設定為準） | 不檢查 |
| `webp` | `auto`：有支援 WebP 的 Python Pillow 就把截圖轉成無損 WebP；`off`：不轉 | `auto` |
| `webpWorkers` | `archive` 同時執行的 Pillow 程序上限，整數 1 至 4。大圖或記憶體有限時可設 1 | 可用 CPU 數，最多 4 |
| `webpCache` | `archive` 是否在封存庫重用已驗證圖片。設為 `false` 會停用讀寫，既有快取仍保留 | `true` |

### 圖片快取

僅在本次封存的圖片都通過遮罩檢查時，才會讀寫封存庫下的 `.bdd-webp-cache/`。快取含可還原的圖片資料，沿用封存庫存取權限，並可能在 ZIP 移除後繼續保留。需要移除時，先停止封存作業，僅清除此快取目錄。若有嚴格的證據保留期限，可關閉快取。重壓既有 ZIP 使用並行轉檔，不使用持久快取。

快取鍵包含原圖內容、格式、Pillow 與 libwebp 版本及編碼設定版本。命中後仍比較 ICC 色彩描述與完整 RGBA 像素，包括全透明區的 RGB。快取不存在、損壞或內容不符時重新編碼。每張只快取比原檔小且不超過 1 MiB 的 WebP，目錄約達 2,048 筆會停止新增。CLI 的 `webpWorkers` 為實際程序數，`webpCacheHits` 為重用持久快取的圖片路徑數，含相同內容的別名。

同檔的 `mask` 欄位見[遮罩設定](screenshot-masking.md#遮罩設定)。封存時先找本 worktree 的 `.bdd/config.json`，沒有再找主 checkout 的。提交時只保留無敏感資料的團隊共用設定，個人路徑改用參數或環境變數；見 [版控分工](version-control.md)。

**封存庫不可放在受測 repo 的任何 worktree 內（主 checkout 也算）**。舊版建議的「worktree 上層 `bdd-archives/`」在 worktree 開在 `<repo>/.claude/worktrees/` 底下時，會落在主 checkout 的 `.claude/bdd-archives/`，造成未追蹤檔案、且清理主目錄時會一起被刪；新版腳本會直接拒絕這種位置。
