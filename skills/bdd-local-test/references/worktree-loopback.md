# 在 git worktree 裡測：用 loopback IP 分流

`isolated=true` 適用以下流程。worktree 自動隔離，多專案主 checkout 準備與停止時均加 `--isolate`。一般主 checkout 沿用原 localhost（可能為 IPv6）。啟動或沿用服務前先做[環境與資料庫確認](environment-confirmation.md)。

## 啟動契約：隔離 IP 與本輪有效埠

逐服務核對 repo/worktree、原始 localhost URL（含協定與埠）、實際監聽位址及設定來源，前端、API、HTTPS 與 proxy upstream 分別確認。報告引用就緒證據，新啟動的服務加上遮罩後的啟動命令。無法確認的端點先阻塞相依情境。

## 服務與 slot

- **全輪純 API**　從受測根目錄執行 `node "<skill 目錄>/scripts/bdd.mjs" loopback-slot --ports "<所需原埠，逗號分隔>"`，保存 `slot`、`ip`、`occupied`、`portMappings`。
- **UI 或混合**　服務負責者從[本輪 CLI 準備回執](worktree-playwright.md#準備-playwright-cli-設定)取 IP、占用資訊與有效埠對應。服務就緒後，同一工作樹的其他 UI 組[從該 manifest 沿用端點](worktree-playwright.md#同一工作樹共用服務端點)，包括因占用而另配的有效埠。
- **分配異常**　多專案先核對共用 `preflight.registryPath` 與其他監聽者。Windows 無法讀 TCP 監聽表、slot 無效／重複／與登記不符時，依[登記排查](loopback-registry.md)處理。拿不到 IP 就阻塞，保留其他工作區的服務。

依 `occupied` 的位址、埠、PID 查占用者，按[服務沿用條件](service-startup.md#選擇本輪啟動方式)選定實際端點。借用其他 slot 的服務時，直接 API 呼叫或本組 proxy upstream 可指向其已核對的 IP／埠。瀏覽器的 localhost resolver 仍只指向本組 slot，須在實際呼叫鏈驗證可達。

新實例用 `portMappings` 分配的有效埠。例如同一 slot 的 API 已確認可沿用 5000，UI 的 4200 被其他程序占用，用 `--ports 4200,5000 --keep-port 5000` 保留 API，UI 取回傳的有效埠。`--keep-port` 可重複或以逗號分隔，所列原埠都須在 `--ports` 內。全數原埠均須保留時用 `--keep-original-ports`。固定埠無法沿用時阻塞。同工作區各輪序列執行。埠被搶占或服務自行換埠時，只重配受影響的自有服務及其呼叫端，最多重試兩次，仍失敗列阻塞。

## 綁定與查證

新啟動的服務只綁分配的 IP 與有效埠。Angular 用 `npx ng serve --host <ip> --port <有效埠>` 加原 SSL／configuration 參數。ASP.NET Core 可用 `ASPNETCORE_ENVIRONMENT=Development dotnet run --project <專案> --no-launch-profile --urls http://<ip>:<有效埠>`，IIS Express 無法綁定時改用 Kestrel。其他框架用其監聽參數，保留專案設定、系統 hosts 及全域代理。

前端換埠須確認 API 接受新 Origin。API 換埠則以本輪參數或環境調整前端 API URL、proxy、SSR 與直接 API 目標。硬編碼或 Origin 限制無法覆寫時阻塞相關情境。`@API` 直接呼叫選定的實際 IP／埠並留回應。後端驗 Origin 時傳前端實際來源，如 `-H "Origin: http://localhost:<前端埠>"`。

<a id="啟動專用-cli-工作階段"></a>
<a id="手動驗證-cli-session-的-localhost-路由"></a>

## 準備 Playwright CLI 設定

UI 組用套用本輪 `chromiumArg` 的[具名 CLI session](playwright-session.md#啟動專用-cli-工作階段)，手動啟動者做[手動探測](playwright-session.md#手動驗證-cli-session-的-localhost-路由)。以有效埠導覽，確認請求進入本輪 API。無法確認隔離、版本或實際目標時阻塞相關情境。

每次啟動或重建後核對監聽 IP／埠、PID、工作區、UI／API 回應與版本。依[就緒交接](service-startup.md#交付就緒資訊)記錄，加上 `isWorktree`、隔離模式及 slot。共用資料庫依[測資準備](service-data-preparation.md)沿用主檔，衝突寫入才隔離資料，自建測資用 `BDD-<單號>-` 前綴。

全過依[服務停止條件](service-stop.md)清理自有服務。失敗或阻塞時保留供複測。確認 develop 推送、issue 更新及最終 BDD 封存後，依[收尾條件](closeout-cleanup.md)處理本輪 worktree。
