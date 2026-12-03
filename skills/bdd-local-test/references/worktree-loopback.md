# 在 git worktree 裡測：用 loopback IP 分流

適用於 `isolated=true`。worktree 自動隔離，多專案主 checkout 的 `loopback-slot` 與 `stop-slot-services` 都加 `--isolate`。一般單專案主 checkout 沿用原 localhost（可能為 IPv6）。啟動或沿用服務前先做[環境確認](environment-confirmation.md)。

多專案先核對共用的 `preflight.registryPath` 與其他監聽者。隔離 IP 分配失敗時記阻塞並保留其他工作區服務。[登記與權限](loopback-registry.md)

## 啟動契約：隔離 IP 與本輪有效埠

啟動前在報告逐服務填寫：`repo/worktree → 原始 localhost URL（含協定與 port）→ 本輪實際監聽 port → 設定來源 → 本輪綁定 IP → 完整啟動命令（遮罩秘密）`。前端 dev-server port、API port、HTTPS port 與 proxy 的 upstream port 分別查證；以專案文件、生效 profile／環境覆寫及啟動日誌核對，不能套用文件中的示例數字。無法確認實際 port 時先阻塞。

原埠被占用會分配臨時埠。`portMappings` 對應 `originalPort` 與 `effectivePort`，`effectivePorts` 供啟動與清理，`occupied` 留存占用證據。須固定埠或已確認沿用原服務時加 `--keep-original-ports`。同一工作區各輪序列執行。埠被搶占或服務自行換埠時，停止本輪自有服務，重新準備並更新所有啟動參數與測試網址，最多重試兩次，仍失敗則記阻塞。

確認資料庫授權後再啟動。前端換埠時，確認 API 接受新 Origin。API 換埠時，以本輪程序參數或環境設定前端 API URL、dev-server proxy、SSR 與直接 API 呼叫的目標。保留專案設定、系統 hosts 與全域代理；硬編碼網址或 Origin 限制無法覆寫時，阻塞相關情境。

<a id="啟動專用-cli-工作階段"></a>
<a id="手動驗證-cli-session-的-localhost-路由"></a>

## 準備 Playwright CLI 設定

UI 組依[準備設定](worktree-playwright.md#準備-playwright-cli-設定)、[啟動具名 session](playwright-session.md#啟動專用-cli-工作階段)及[手動路由探測](playwright-session.md#手動驗證-cli-session-的-localhost-路由)操作。

## 服務與 slot

若 Windows preflight 無法取得 TCP 監聽表，或 slot 無效、重複、與登記不一致，依[鎖定與登記排查](loopback-registry.md)確認後再啟動。

1. 從專案文件確認本輪所有前後端原埠號，在受測 repo 根目錄執行：
   ```bash
   node "<skill 目錄>/scripts/bdd.mjs" loopback-slot --ports "<專案用到的埠，逗號分隔>"
   ```
   純 API 組保存本次回傳的 `slot`、`ip`、`occupied` 與 `portMappings`。UI 組以本輪 CLI 準備結果中的對應與 `chromiumArg` 為準。
2. 按 `occupied` 的位址、埠號、PID 確認原埠占用者。另起服務時使用分配的有效埠。指定固定埠且無法沿用服務時列為阻塞。
3. 服務只綁腳本給的 `ip`，使用本輪有效埠。例如：
   - ASP.NET Core：`ASPNETCORE_ENVIRONMENT=Development dotnet run --project <Api 專案> --no-launch-profile --urls http://<ip>:<有效埠>`。IIS Express 無法綁 `127.0.0.N` 時改用 Kestrel。
   - Angular：`npx ng serve --host <ip> --port <有效埠> [原本的 --ssl／--configuration]`。
   - 其他框架用其指定監聽位址的參數，不修改專案設定檔。
4. 核對實際監聽 IP、有效埠、PID、工作區、前後端 HTTP 回應與版本。重建或重啟後再查一次。
5. `@UI` 使用已套用 `chromiumArg` 的具名 CLI session，以有效埠導覽並核對 API 的實際目標。無法驗證 session 隔離或無法確認實際目標時，相關 UI 情境列為阻塞。
6. `@API`／`curl` 直接打 `http://<ip>:<有效埠>` 並保存實際回應。後端驗 Origin 時帶 `-H "Origin: http://localhost:<前端埠>"`。
7. 報告〈環境〉記錄實際的 `isWorktree`、隔離模式、slot、IP、原埠與有效埠、占用判定、實際 UI／API 網址及受測版本的確認方式。共用資料庫不會因 IP 分流而隔離；測試資料使用 `BDD-<單號>-` 前綴並盡量選不同建案或主檔，避免互相干擾。

全通過後依[服務停止條件](service-stop.md)清理本輪服務。`develop` 推送、issue 更新與最終 BDD 封存確認後，依[收尾指引](closeout-cleanup.md)核對並移除本輪 worktree。有失敗或阻塞時保留供複測。不可清理其他 worktree 或使用者的服務。
