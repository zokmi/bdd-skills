# UI 操作與斷言

先[選設定，單頁版面腳本用 prepare](project-ui.md)，缺口用[共用腳本](ui-actions.md)。同類列按[代表列與續跑](ui-first-row.md)執行。

依[工作階段準備](worktree-playwright.md)使用本組 browser.isolationId、具名 Microsoft Playwright CLI、設定檔與有效埠。隔離工作區先做[路由探測](playwright-session.md)，留實際 UI／API 目標及版本。需登入才查[帳號與角色](authentication.md)。

1. 依核准清單確認截圖要求。需圖或已授權 issue 回寫時，操作前讀[附圖](execution-screenshots.md)。診斷圖擷取時遮罩個資，判讀後即刪。
2. 在受測工作區以同一 `playwright-cli -s=<名稱>` 執行 `goto <受測網址>`、`snapshot`，按最新 ref 執行 `fill`、`click` 等真實操作。共用 session 依序操作。
3. 用新 snapshot 或 run-code locator 逐項驗文字、狀態，外觀須[量測](ui-style-verification.md)。同頁唯讀可[分批](ui-batch.md)，保留各斷言及失敗位置。在 `REPORT.md#<情境編號>` 記操作、預期、觀察。

localhost 導覽失敗先驗服務、有效埠、HTTPS、CLI 主機、session 與 configPath 再探測。仍失敗記錯誤、排查及解除條件。
