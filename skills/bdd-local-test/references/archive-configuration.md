# 專案封存設定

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

**封存庫不可放在受測 repo 的任何 worktree 內（主 checkout 也算）**。舊版建議的「worktree 上層 `bdd-archives/`」在 worktree 開在 `<repo>/.claude/worktrees/` 底下時，會落在主 checkout 的 `.claude/bdd-archives/`，造成未追蹤檔案、且清理主目錄時會一起被刪；新版腳本會直接拒絕這種位置。
