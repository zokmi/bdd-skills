# 實際操作與 UI 證據

依[工作階段準備](worktree-playwright.md)開具名 CLI。UI 使用本組 `browser.isolationId`、具名 CLI session、設定檔與有效埠，隔離工作區先做[路由探測](playwright-session.md)，留下本組實際 UI／API 目標與版本證據。需登入時依[登入指引](authentication.md)核對帳號與角色。同情境相容操作可合用 `run-code`，保留每個斷言與失敗位置。

| 標籤 | 手段 | 證據 |
|------|------|------|
| `@UI` | 在受測工作區用同一個 `playwright-cli -s=<名稱>` 執行 `goto <受測網址>`、`snapshot`，再依最新畫面的元素 ref 執行 `fill`、`click` 等真實操作。用新的 `snapshot` 或 `run-code` 的 locator 斷言核對結果。共用 session 的操作依序執行 | 記錄實際操作、預期與觀察結果，依核准的清單保留截圖 |

- 在 `REPORT.md#<情境編號>` 記錄操作、預期與觀察。文字或狀態由 locator／快照核對。安排已授權的階段或最終 issue 回寫時，執行前依[逐條回覆驗收標準](issue-reply-criteria.md)標出各 UI 子條件的必附畫面，派工時一併交代。截圖在結果可見時用同一個已驗證 session 擷取，逐張確認遮罩並登記。同張圖對應多項斷言時，各段引用同一份 `evidence/<情境編號>_<簡短中文描述>.webp` 或 `.png` 並指出細節。含個資的診斷圖擷取時遮罩，判讀後立即刪除。[截圖遮罩](screenshot-masking.md)
- UI 逐一執行受測操作及斷言。localhost 導覽失敗時核對服務、有效埠、HTTPS、CLI 主機、session 及 `configPath`，再探測。仍失敗時記錄錯誤、排查與解除條件。
