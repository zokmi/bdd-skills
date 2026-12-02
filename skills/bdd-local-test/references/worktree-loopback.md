# 在 git worktree 裡測：用 loopback IP 分流

本文件適用 `node scripts/bdd.mjs loopback-slot` 回傳 `isolated=true` 的工作區：worktree 自動隔離。多專案的主 checkout 在 `loopback-slot` 與清理用的 `stop-slot-services` 都加 `--isolate`。一般單專案主 checkout 沿用原 localhost 解析（可能是 IPv6）。啟動或沿用服務前先做[環境確認](environment-confirmation.md)。

多專案同時使用相同 port 時使用同一使用者的 `%USERPROFILE%/.bdd-loopback/registry-v1/` 共用登記與檔案鎖，在服務啟動前預約不同 IP；不使用可能因 sandbox 而不同的 TEMP。`preflight.registryPath` 必須指向相同登記檔。`BDD_LOOPBACK_REGISTRY_DIR` 僅供隔離測試 fixture 覆寫；正式多專案不可各自設成不同目錄。不同使用者、未使用此分配器的服務及綁全部 IP 的程序仍須核對占用；沒有共用登記存取權時先處理權限，不降級為 repo 私有分配。無法取得隔離 IP 時列為阻塞。其他工作區的服務維持運作。

## 啟動契約：隔離 IP 與本輪有效埠

啟動前在報告逐服務填寫：`repo/worktree → 原始 localhost URL（含協定與 port）→ 本輪實際監聽 port → 設定來源 → 本輪綁定 IP → 完整啟動命令（遮罩秘密）`。前端 dev-server port、API port、HTTPS port 與 proxy 的 upstream port 分別查證；以專案文件、生效 profile／環境覆寫及啟動日誌核對，不能套用文件中的示例數字。無法確認實際 port 時先阻塞。

原埠可用時沿用，被占用時自動分配臨時埠。`portMappings` 列出每個 `originalPort` 與 `effectivePort`，`effectivePorts` 供本輪啟動與清理，`occupied` 保留原埠占用證據。要求固定埠或已確認沿用本工作區原埠服務時，加 `--keep-original-ports`。同一工作區的測試輪次序列執行。若服務啟動時埠被搶占或自行換埠，停止本輪已啟動的自有服務，重新準備並更新全部啟動參數與測試網址，最多重試兩次。仍無法綁定時列為阻塞。

確認資料庫授權與上述啟動契約後，先檢查分配 IP 與原埠占用，以臨時參數啟動本輪所需服務，再核對實際監聽 IP、埠、PID、工作區及版本。純 API 組直接呼叫該 IP 與有效埠，保存實際請求結果。需要 UI 操作的組另外啟動帶 `chromiumArg` 的具名 CLI session，完成路由探測後導覽應用頁面，驗證 UI 與真實 API 請求。

多個隔離工作區同時實測時，各自綁一個 `127.0.0.N`，使用本輪有效埠。腳本第一次分配 slot，之後重用；worktree 的 slot 隨 Git 目錄移除，下次分配會清除失效登記。既有 slot 與其他 repo 登記衝突時停止，不偷偷換 IP；先確認並停止原服務，再受控清除失效 slot，重新 preflight。

前端換埠時使用有效埠導覽，並確認 API 接受本輪前端 Origin。API 換埠時，以本輪程序參數或環境覆寫前端 API URL、dev-server proxy、SSR 與直接 API 測試的目標。無法覆寫硬編碼網址或 Origin 限制時，將相關情境列為阻塞。維持專案設定檔、系統 hosts 及全域代理原狀。

<a id="啟動專用-cli-工作階段"></a>
<a id="手動驗證-cli-session-的-localhost-路由"></a>

## 準備 Playwright CLI 設定

UI 組依[準備設定](worktree-playwright.md#準備-playwright-cli-設定)、[啟動具名 session](worktree-playwright.md#啟動專用-cli-工作階段)及[手動路由探測](worktree-playwright.md#手動驗證-cli-session-的-localhost-路由)操作。

## 服務與 slot

Windows CLI 透過隨插件提供的 C# 原始碼存取系統檔案鎖、TCP 監聽表與程序身分。每個需要這些功能的 Node 程序會使用 Windows .NET Framework 編譯器建立暫存執行檔，正常退出後清理。新舊入口共用相同的 registry、slot 檔與鎖定順序。

若 Windows 或執行沙箱拒絕讀取 TCP 監聽表，preflight 會中止。請在能讀取該主機監聽資訊的環境重跑，確認既有監聽者後再啟動服務。

slot 分配先取得跨 repo 的共用登記鎖，再取得共用 Git 目錄的鎖，避免服務尚未監聽時跨專案同時分到同一 IP。既有 slot 重複、無效或與登記不一致時停止，不在服務可能仍運作時自動換 IP。分配鎖不代表服務、帳號或資料已隔離。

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

全通過後依[服務停止條件](service-stop.md)清理本輪服務。`develop` 推送、issue 更新與最終 BDD 封存確認後，依[收尾指引](closeout.md#7-3-保留報告並清理本機截圖)核對並移除本輪 worktree。有失敗或阻塞時保留供複測。不可清理其他 worktree 或使用者的服務。
