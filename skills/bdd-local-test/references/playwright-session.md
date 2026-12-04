# 核對隔離工作區的 Playwright CLI session

以下使用本輪的 `prepared.json`。安裝、設定及一般主 checkout 流程見[工作階段準備](worktree-playwright.md)。

### 啟動專用 CLI 工作階段

從 owner 的[本輪就緒證據](service-startup.md#交付就緒資訊)核對監聽程序、版本、IP 與有效埠，再從本組受測 worktree 執行：

```sh
node "<skill 目錄>/scripts/bdd.mjs" cli-session ".bdd/.playwright-cli/<本輪-組別>/prepared.json"
```

命令開啟具名瀏覽器並從該 session 導覽隨機探測網址，核對請求後才載入指定的登入狀態。瀏覽器保持開啟。記下 `status=ready`、`session`、`probe.status=matched`、`isolationId`、IP 與探測埠。失敗時查安裝、權限、設定與本機路由後重試。仍無法驗證的 UI 記阻塞，獨立 API／DB 可繼續。

後續沿用同一目錄與 session，依專案協定導覽；需要 [HTTP(S) 轉送](test-kit-ui.md)時先安裝片段。

```sh
playwright-cli -s="<isolationId>" goto "http://localhost:<前端有效埠>/"
playwright-cli -s="<isolationId>" snapshot
```

用瀏覽器網路請求、服務日誌、程序與版本端點核對前端及 API 的 IP、埠和版本。Chromium resolver 只處理瀏覽器流量，proxy、SSR 與後端須另設本輪目標。記錄設定檔路徑、探測結果及專案設定前後 diff；任何一層無法核對時阻塞相關情境。

每個平行 UI 組驗證自己的登入及儲存狀態。共用已確認的服務版本與埠時，可複製設定並保留 resolver，各組使用私有絕對路徑 `outputDir` 與唯一名稱執行 `playwright-cli -s=<名稱> open --config="<該組設定檔>"`，再各自探測。共用 session 時序列操作；切換 worktree 或重啟瀏覽器後重新開啟並探測。

符合[停止條件](service-stop.md)時，由管理者執行 `playwright-cli -s=<名稱> close`，確認關閉再停本輪自有服務。程序退出後清理臨時設定，保留共用分配鎖。

### 手動驗證 CLI session 的 localhost 路由

1. 在受測 worktree 執行 `node "<skill 目錄>/scripts/bdd.mjs" cli-probe ".bdd/.playwright-cli/<本輪-組別>/prepared.json"`。探測器只監聽分配 IP 的臨時埠。
2. 收到 `status=ready` 後 60 秒內，從同一 worktree 的另一終端用實測 session 執行 `playwright-cli -s=<名稱> goto "<ready.url>"`，再用 `playwright-cli -s=<名稱> snapshot` 讀取頁面 JSON。
3. 比對頁面與探測器的 `status=matched`、`isolationId`、`ip`、`port` 及本輪 ready 資訊。探測器收到隨機路徑及 localhost Host 的 GET 後關閉，逾時以非零狀態退出。
