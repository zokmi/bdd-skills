# 核對隔離工作區的 Playwright CLI session

已取得隔離工作區本輪的 `prepared.json`、具名 session 與有效埠時，依下列步驟核對路由。尚未準備工具、設定或服務時，先依[工作階段準備](worktree-playwright.md)完成適用前置；一般主 checkout 的 localhost 流程也見該頁。

### 啟動專用 CLI 工作階段

服務已綁在本輪 IP 與有效埠、已核對監聽程序與版本後，從同一 worktree 執行：

```sh
node "<skill 目錄>/scripts/bdd.mjs" cli-session ".bdd/.playwright-cli/<本輪-組別>/prepared.json"
```

入口開啟具名瀏覽器，從該 session 導覽探測網址，確認導覽成功，並核對探測器收到本輪請求。指定登入狀態檔時，探測成功後才載入。命令返回時保留已驗證的瀏覽器；記下 `status=ready`、`session`、`probe.status=matched`、`isolationId`、IP 與探測埠。啟動或探測失敗時，核對 CLI 與瀏覽器安裝、執行權限、設定及本機路由，修正後重試。無法驗證路由則將相關 UI 情境列為阻塞，可獨立執行的 API／DB 繼續。

從同一工作目錄執行後續命令，每次都傳入同一個 session 名稱。若情境需要[瀏覽器 HTTP(S) 轉送](test-kit-ui.md)，先執行該片段，再導覽受測網址。

```sh
playwright-cli -s="<isolationId>" goto "http://localhost:<前端有效埠>/"
playwright-cli -s="<isolationId>" snapshot
```

依專案實際協定導覽。以服務存取紀錄、程序資訊、版本端點及瀏覽器網路請求核對前端與 API 到達的 IP、有效埠與版本。Chromium resolver 只作用於瀏覽器，dev-server proxy、SSR 或後端程序發出的請求另以本輪啟動參數／環境覆寫指向所屬服務。任何一層無法核對時，將相關情境列為阻塞。記錄本輪設定檔路徑與驗證結果，並以專案檔案的前後 diff 核對原始設定。

並行 UI 組各自使用具名 session，先驗證彼此的登入與儲存狀態獨立。若多組共用本輪同一個已確認版本的服務與埠對應，可複製本輪 CLI 設定、保留 resolver，將各組 `outputDir` 設為各自暫存目錄的絕對路徑。各組以不同的 `-s=<組別唯一名稱>` 執行 `open --config="<該組設定檔>"`，並為每個實際操作的 session 分別完成下方探測。共用 session 時依序操作；切換 worktree 或重啟瀏覽器後，重新以該 worktree 的設定開啟並探測。

符合[服務停止條件](service-stop.md)時，由管理者以 `playwright-cli -s=<名稱> close` 關閉本輪具名 session，確認關閉後再停止本輪自有服務。臨時設定在使用程序退出後清理，保留共用分配鎖檔。

### 手動驗證 CLI session 的 localhost 路由

在一個終端執行 `node "<skill 目錄>/scripts/bdd.mjs" cli-probe ".bdd/.playwright-cli/<本輪-組別>/prepared.json"`。探測器只綁本輪分配的 IP，由系統選擇臨時埠。看到 `status=ready` 後，在 60 秒內從同一 worktree 的另一個終端，以即將實測的 `playwright-cli -s=<名稱> goto "<ready.url>"` 導覽。用 `playwright-cli -s=<名稱> snapshot` 核對頁面的 JSON，並比對探測器收到的 `status=matched`、`isolationId`、`ip`、`port`。兩方須與本輪 `ready` 資訊相符。探測器在收到帶有本輪隨機路徑及 localhost Host 的 GET 後關閉，逾時以非零狀態退出。
