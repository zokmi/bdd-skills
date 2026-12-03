# 在 git worktree 裡測：用 loopback IP 分流

本文件適用 `node scripts/bdd.mjs loopback-slot` 回傳 `isolated=true` 的工作區：worktree 自動隔離。多專案的主 checkout 在 `loopback-slot` 與清理用的 `stop-slot-services` 都加 `--isolate`。一般單專案主 checkout 沿用原 localhost 解析（可能是 IPv6）。啟動或沿用服務前先做[環境確認](environment-confirmation.md)。

多專案須共用同一登記檔。依[跨專案登記與權限](loopback-registry.md)核對 `preflight.registryPath` 與其他監聽者。無法取得隔離 IP 時阻塞，保留其他工作區的服務。

## 啟動契約：隔離 IP 與本輪有效埠

啟動前在報告逐服務填寫：`repo/worktree → 原始 localhost URL（含協定與 port）→ 本輪實際監聽 port → 設定來源 → 本輪綁定 IP → 完整啟動命令（遮罩秘密）`。前端 dev-server port、API port、HTTPS port 與 proxy 的 upstream port 分別查證；以專案文件、生效 profile／環境覆寫及啟動日誌核對，不能套用文件中的示例數字。無法確認實際 port 時先阻塞。

原埠可用時沿用，被占用時自動分配臨時埠。`portMappings` 列出每個 `originalPort` 與 `effectivePort`，`effectivePorts` 供本輪啟動與清理，`occupied` 保留原埠占用證據。要求固定埠或已確認沿用本工作區原埠服務時，加 `--keep-original-ports`。同一工作區的測試輪次序列執行。若服務啟動時埠被搶占或自行換埠，停止本輪已啟動的自有服務，重新準備並更新全部啟動參數與測試網址，最多重試兩次。仍無法綁定時列為阻塞。

確認資料庫授權與上述啟動契約後，先檢查分配 IP 與原埠占用，以臨時參數啟動本輪所需服務，再核對實際監聽 IP、埠、PID、工作區及版本。純 API 組直接呼叫該 IP 與有效埠，保存實際請求結果。需要 UI 操作的組另外啟動帶 `chromiumArg` 的具名 CLI session，完成路由探測後導覽應用頁面，驗證 UI 與真實 API 請求。

隔離工作區重用各自的 slot 與 `127.0.0.N`。既有 slot 衝突時依[登記與停用確認](loopback-registry.md)排查後重新 preflight。

前端換埠時使用有效埠導覽，並確認 API 接受本輪前端 Origin。API 換埠時，以本輪程序參數或環境覆寫前端 API URL、dev-server proxy、SSR 與直接 API 測試的目標。無法覆寫硬編碼網址或 Origin 限制時，將相關情境列為阻塞。維持專案設定檔、系統 hosts 及全域代理原狀。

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
4. 啟動後用該 `ip` 和有效埠檢查前後端 HTTP 回應與本輪版本；僅有監聽程序或首頁可連不足以證明正在測本輪程式。重建或重啟後再查一次。
5. `@UI` 使用已套用 `chromiumArg` 的具名 CLI session，以有效埠導覽並核對 API 的實際目標。無法驗證 session 隔離或無法確認實際目標時，相關 UI 情境列為阻塞。
6. `@API`／`curl` 直接打 `http://<ip>:<埠>`。若後端需驗 Origin，帶 `-H "Origin: http://localhost:<前端埠>"`。
7. 報告〈環境〉記錄實際的 `isWorktree`、隔離模式、slot、IP、原埠與有效埠、占用判定、實際 UI／API 網址及受測版本的確認方式。共用資料庫不會因 IP 分流而隔離；測試資料使用 `BDD-<單號>-` 前綴並盡量選不同建案或主檔，避免互相干擾。

全通過後依[服務停止條件](service-stop.md)清理本輪服務。`develop` 推送、issue 更新與最終 BDD 封存確認後，依[收尾指引](closeout-cleanup.md)核對並移除本輪 worktree。有失敗或阻塞時保留供複測。不可清理其他 worktree 或使用者的服務。
