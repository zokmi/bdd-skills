# DailyTask 登入後動態 UI 與授權新增實測

2026-12-28，Windows、Node 24.22.1、PowerShell 7、具名 Playwright CLI 與 Chrome。DailyTask 受測提交為 `60281bb9206b981d3fcaacfa8e813c37368c61e8`，Git 工作樹乾淨。BDD 使用 `feature/v6-cli` 工作樹的隔離安裝，套件版號仍為 5.43.0。

## 一輪的範圍

輪次 `DT-61646ed0` 及修正後複驗 `DT-76bbdcfc` 各自在全新 PostgreSQL 叢集執行專案安裝流程。服務核對 active 管理員及 schema 版本 3。以專案的 `dt_write` 建立兩筆單次任務，各以 `dt_read` 查回本人明細，再由實際 Next.js 今日頁面查詢當日清單。

兩筆 POST 各回 201，兩筆 GET 各回 200 且鍵與標題相符。兩次寫入均取得獨立查證回執。同一具名 Chrome 工作階段的兩段 DOM 驗證分別確認 `.planner` 出現 BatchTaskOne 和 BatchTaskTwo。服務停止後才結案。版本回執記錄工程檢查 1 項通過，沒有未提交變更。

[測試服務](../tools/dailytask-pilot/service.mjs)只供本機隔離測試。[資料庫轉接](../tools/dailytask-pilot/service-db.mjs)使用專案的一次性叢集，未連線到正式資料庫。宿主授權一次性挑戰後，瀏覽器使用隔離的 HttpOnly Cookie。轉接層為 Supabase SDK 初始化測試身分，只把狀態和讀取 RPC 導向本機。未走 GitHub OAuth 或遠端 PostgREST。

## 耗時

以 `bdd run init` 前至 `bdd run finish` 回傳的同一台機器時鐘為準。整輪 `profile.json` 由測試端依每次 CLI 呼叫的實際起訖和 `execute` 逐階段回執彙整，避免重複計入外層程序時間。以下為 `bdd run explain` 依區間聯集計得的結果。

| 項目 | 首次完整計時（秒） | 修正後複驗（秒） |
| --- | ---: | ---: |
| 服務準備及就緒核對，含建立測試資料庫 | 13.788 | 13.429 |
| 兩段登入後 UI，含建立及關閉瀏覽器 | 12.697 | 13.051 |
| 登記、調度預覽、領取、開始及執行預覽 | 11.239 | 11.194 |
| 兩筆 API 授權、寫入及逐筆查證 | 0.791 | 0.804 |
| 保存受測版本與證據 | 2.548 | 1.998 |
| 完成與釋放核對 | 1.624 | 1.564 |
| 未單獨歸類，含程序啟動、服務清理與原件整理 | 3.955 | 3.607 |
| **整輪** | **46.642** | **45.647** |

首次 Next.js 建置 175.32 秒，結案後的 `explain` 查詢分別為 1.64 秒及 1.42 秒，均不計入上表。末次 UI 驗證到結案分別為 5.23 秒及 4.66 秒，與上表重疊。兩輪均為單一工程組，缺少正式情境的核准、首案及跨代理交接事件，`explain` 標示 `partial`，未發生的區間保留空值。修正後的停止回執含未授權、拒絕與限流次數，這輪皆為零。

兩輪的 CLI 實作有調整，無法推算日常業務整體加速比例。建議優先驗證能否安全借用同版本的已核實服務，並合併同身分畫面斷言。API 寫入不到 2%，保留逐筆登記與查證。

## 複測方式

1. 使用可信的專案乾淨隔離副本和鎖檔依賴，採用專案瀏覽器測試的 web 建置設定、空白 base path、`https://auth.invalid` 和測試 publishable key。不得使用正式設定。確認 `out/app/today/index.html`、`tests/db/harness.ts`、提交及驗證環境。不得發布此輸出。
2. 依[登記規則](../skills/bdd-local-test/references/run-registry.md)核實本輪登記。限定 `DT_PILOT_ORIGIN` 為分配的隔離槽來源，另提供 `DT_PILOT_RUN`、`DT_PILOT_BUILD` 與只存在記憶體的高熵一次性 `DT_PILOT_GRANT`。以 `bdd env prepare` 及原生參數陣列從專案副本啟動上述測試服務，檢查 `/health`、PID、版本與資料庫。服務最多存活十五分鐘，結束時由持有者透過授權的 `POST /_bdd/stop` 釋放並核實程序結束。
3. 核准工程計畫與專用測試範圍，資料資源為 `data:daily:local:tasks`。以 `bdd run schedule` 預覽及領取，`bdd run start` 後更新 running 觀察。用[整合清單](../skills/bdd-local-test/references/workflow-cli.md)配置兩筆任務，第二筆用 task2 和 BatchTaskTwo。兩個宿主權杖由同一輪臨時授權供應，API 限 `/tasks`，UI 僅許 `dt_status` 和 `dt_read` 兩個唯讀 RPC。禁止將權杖寫入清單或日誌。
4. 執行 `bdd run execute` 的預覽和套用，均加 `--allow-write`。整輪另計時時省略 `--save-profile`，依[計時規格](../skills/bdd-local-test/references/run-profile.md)合併已量到的時段。用 `bdd verification --record --capture-revision` 加工程派工與檢查 ID 核實版本。保存結果與釋放回執後執行 `bdd run finish` 和 `bdd run explain`。重測另建全新拋棄式叢集，不對同一資料庫重送。
