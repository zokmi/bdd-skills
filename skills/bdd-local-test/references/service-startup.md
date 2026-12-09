# 服務管理者的本機環境準備

只委託新增或修正受測專案的 Docker 設定時，依[Docker 設定](../../bdd-docker-config/SKILL.md)交付檔案與靜態檢查結果即完成。另有實測需求時，將設定變更納入本輪候選。

先完成[環境與資料庫確認](environment-confirmation.md)。範圍審核及環境確認通過後，由服務負責者依[服務與測資分工](service-data-preparation.md)準備本批所需端點。從受測 worktree 的 `.bdd/config.json` 取設定，優先用內建轉送、`createApi` 與已啟用的 `createDb`。[內建工具](test-kit.md)

## 選擇本輪啟動方式

按斷言與前置列出需要的 UI、API 或上游。先從已知端點、就緒紀錄或 slot 的占用資訊找執行中的實例，逐服務核對實際產物、設定、授權資料目標及呼叫路由。符合就沿用，即使跨組、批次或 worktree。候選 SHA 不同時，用該服務的產物雜湊或可追溯的建置輸入（含依賴及未提交異動）證明對應。熱重載服務的來源在使用期間也須固定。派工與結果填實際版本及網址。

例如只改 UI，兩版 UI 可連同一個經核對的 API。缺合用實例才啟動該服務。可序列驗兩版時，等各組釋放後由管理者切換自有實例。必須同時驗不同產物、相衝設定或隔離狀態時，才為受影響服務另開實例。借用程序由原管理者維護。

| 工作區與入口 | 準備方式 |
| --- | --- |
| 一般單專案主 checkout | 沿用專案 localhost。需要瀏覽器操作或前置才準備[一般具名 Playwright CLI session](worktree-playwright.md)。 |
| 隔離工作區，全輪純 API | 依[隔離服務與 slot](worktree-loopback.md#服務與-slot)一次取得原埠對應。核對服務版本、真實身分與資料範圍。 |
| 隔離工作區，有 UI 操作或前置 | 負責者取得並核對本輪 IP 與服務有效埠。同一工作樹共用這些服務時，各 UI 組[從負責者的 manifest 建立私有設定](worktree-playwright.md#同一工作樹共用服務端點)，以自己的具名 session [通過探測](playwright-session.md#啟動專用-cli-工作階段)後再導覽。 |

worktree 自動隔離，多專案主 checkout 加 `--isolate`。多組需要瀏覽器時[批次準備工作區](worktree-playwright.md#批次準備多個工作區)。新實例從包含本輪異動的工作區建置，依有效埠啟動，將 API／proxy／SSR 指向選定的實際端點。

## 交付就緒資訊

slot、preflight 或 CLI 準備回執提供預期設定。服務 owner 確認實際監聽、占埠程序歸屬、HTTP 回應及候選版本後才交付就緒。有 UI 呼叫 API 時也須確認請求進入本輪 API。

使用 Compose 時，將本輪主機 IP 與有效埠對回 Compose 專案、服務、容器 ID 與執行中的映像 ID，作為端點歸屬證據。

同輪每個服務以資源 ID 記一次原 URL／埠、實際網址／有效埠、程序及版本證據。標明借用或本輪自有，以及需另啟的原因。交接用資源 ID、owner 與可讀位置，單組可直接記於報告。網址與證據須移除憑證及個資。

複測時 owner 比對候選、程序與設定，確認端點仍提供該版。重建、重啟、更換目標或路由變動時，僅更新受影響服務及呼叫鏈的就緒證據，保留前次紀錄。證據缺漏或不符時暫停相依情境。

`npm run build` 報占埠時查 `prebuild`、`build`、`postbuild` 與子程序。純建置可並行。dev server、preview 或 SSR 用本輪埠，能拆時先 build 再啟動。建置會呼叫 API 或將 URL 寫入產物時，建置程序也須設定本輪 API 目標。
