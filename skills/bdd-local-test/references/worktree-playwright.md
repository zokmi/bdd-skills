# Worktree 的 Playwright CLI 工作階段

`@UI` 的前置套件為 Node.js 20 以上與 Microsoft 的 `@playwright/cli`。以 `npm install -g @playwright/cli@0.1.25` 安裝，再用 `playwright-cli --help` 確認命令可用。若 `open` 回報缺少瀏覽器，依錯誤訊息以 `playwright-cli install-browser <瀏覽器>` 安裝本輪設定使用的瀏覽器，再重試。[官方安裝與命令說明](https://github.com/microsoft/playwright-cli)

一般單專案主 checkout 沿用專案的 localhost 流程。在本輪暫存目錄建立 CLI 設定 JSON，將 `outputDir` 設為該組暫存目錄的絕對路徑，從受測 checkout 執行 `playwright-cli -s=<名稱> open --config="<設定檔>"`。每組將可能含個資的 snapshot 與日誌放在私有暫存目錄，僅將核准且已遮罩的證據收入報告或封存。收尾時清理本輪暫存。

隔離 worktree 或明確指定 `--isolate` 的主 checkout，先依[隔離 IP 與服務啟動契約](worktree-loopback.md)確認資料庫授權、服務原埠與設定來源，再依下列步驟準備。

此處「Chrome 導轉」指獨立瀏覽器程序的 `--host-resolver-rules` localhost 對應；它不會啟動 API、不改寫 port，也不是 HTTP 重新導向或假 API 回應。服務須由上述命令另行啟動；若使用既有啟動／導轉服務，先查證其真實命令、路由與程序歸屬，仍須滿足相同契約，不臆造工具。

## 準備 Playwright CLI 設定

從受測 worktree 根目錄執行。將原埠清單與本輪輸出目錄換成實際值。使用新的 prepared.json 保存這次準備結果，後續啟動、轉送與清理均以這份對應為準。若從舊版 Playwright MCP 流程升級，請在本輪以新的暫存目錄重新產生 CLI 的 `prepared.json`，再核對服務、session 與路由。

```sh
node "<skill 目錄>/scripts/bdd.mjs" prepare-worktree-cli --ports "<原埠號，逗號分隔>" --output-dir ".bdd/.playwright-cli/<本輪-組別>" --manifest ".bdd/.playwright-cli/<本輪-組別>/prepared.json" --brief
```

從精簡回執的 `occupied` 核對原埠占用與程序歸屬，依 `ip`、`portMappings` 和 `effectivePorts` 啟動本輪服務。`manifest` 指向完整準備結果，供後續 `cli-session` 與 `cli-probe` 讀取。`configPath` 是臨時 CLI 設定，`isolationId` 是本輪的 session 名稱。CLI 自動產生的 snapshot 和日誌存入此組暫存目錄，可能含畫面個資，請與本輪報告、遮罩證據和封存來源分開。`status=configuration-only` 時仍待啟動與探測。

多專案主 checkout 的準備命令加 `--isolate`。若 `playwright-cli` 不在 PATH，可在準備命令加 `--cli-path "<@playwright/cli 的 playwright-cli.js 絕對路徑>"`；後續直接操作瀏覽器時，以 `node "<同一 playwright-cli.js>"` 取代命令中的 `playwright-cli`。需要沿用已驗證的登入時，依[登入自動化](authentication.md)選擇私有狀態檔，並加 `--storage-state "<檔案>"`。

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
