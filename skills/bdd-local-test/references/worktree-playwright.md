# 具名 Playwright CLI 工作階段

Node.js 20+。同機同執行檔共用路徑與 `--version` 核對，環境或路徑變動重驗。缺少或版本不符才執行 `npm install -g @playwright/cli@0.1.25`。

Windows 腳本用 `scripts/lib/worktree-cli.mjs` 的 `runPlaywrightCli`，免另開 PowerShell。

桌面預設 `browser.contextOptions` 為 `{"viewport":{"width":1920,"height":1080},"deviceScaleFactor":1}`，情境指定優先。

- 一般單專案主 checkout 沿用 localhost。各組設定 `outputDir` 為私有暫存目錄的絕對路徑，在受測 checkout 執行 `playwright-cli -s=<名稱> open --config="<設定檔>"`。
- 隔離 worktree 或多專案主 checkout 依[隔離設定與探測](playwright-isolated.md)處理。設定回執不代表服務已就緒，須核對實際路由與版本。

只有 `open` 回報缺瀏覽器才依訊息執行 `playwright-cli install-browser <瀏覽器>` 後重試。快照與日誌可能含個資，收尾清理。報告與封存只收核准且遮罩的證據。
