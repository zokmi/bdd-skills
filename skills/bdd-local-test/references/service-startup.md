# 服務管理者的本機環境準備

開始操作前讀取本 worktree 的 `.bdd/config.json`。優先使用內建轉送、createApi 與已啟用的 createDb。工具缺少情境能力時才寫本輪腳本。參閱[內建實測工具](test-kit.md)。

實測或派工前，依[環境與資料庫確認](environment-confirmation.md)核對清單、實際目標與授權範圍。

範圍審核與環境確認完成後，依[並行準備服務與測資](service-data-preparation.md)派工。下列環境準備由服務子代理負責，已核對的就緒資訊交給測資代理及適用的實測代理。

依核准清單查出所需服務的原始 URL、設定來源、啟動命令及適用的 proxy／SSR 上游。worktree 自動隔離，多專案主 checkout 加 `--isolate`。各組共用本輪服務管理者交付的 IP 與有效埠。整輪只需 API 時，管理者可用 `node bdd.mjs loopback-slot --ports <API 原埠>` 取得對應。純 API 組直接核對服務版本、真實身分及資料範圍；瀏覽器及路由探測僅在操作或必要前置需要 UI 時準備。

操作或必要前置涉及 UI 時，依[Playwright 工作階段](worktree-playwright.md)準備工具。一般主 checkout 使用專案的 localhost 設定，隔離工作區使用本輪具名 session。

- 依本輪有效埠啟動服務。需要前端時設定 API／proxy／SSR。隔離工作區的 UI 組在[路由探測](worktree-playwright.md#啟動專用-cli-工作階段)通過後，以同一 session 導覽。
- Node 專案若在 `npm run build` 時報埠號占用，檢查 `package.json` 的 `prebuild`、`build`、`postbuild` 及它們啟動的子程序。純建置可並行。啟動 dev server、preview 或 SSR 的命令須使用本輪有效埠；若流程可拆開，先完成 build，再以有效埠啟動提供建置產物的服務。建置時若會連到 API 或把 API URL 寫入產物，也要在建置程序中套用本輪 API 目標。
- 核對受測服務的實際監聽位址、程序歸屬、版本及 HTTP 回應。UI 有呼叫 API 時也須確認請求進入本輪版本。若需要另起服務，從包含本輪待測異動的工作區建置，避免測到舊版本。缺少上述證據時，相關情境列為阻塞。
- 報告記錄原 URL、原埠與有效埠、占用判定、實際 UI／API 網址及版本證據。清理時使用同一輪記錄的有效埠。
- 啟動失敗、缺帳號、缺資料庫權限 → 相關情境標「阻塞」並寫明原因，其餘能跑的照跑，不要整批放棄。
