# 補齊服務與啟動相依

僅處理已核實的缺口，先依[啟動方式](service-startup.md)確認權限、服務及路由。

1. 有容器服務時先依[Docker 設定驗證](../../bdd-docker-config/references/compose-bdd.md#啟動前檢查)核對本輪有效設定。送審時可先靜態解析，取得 slot 後用實際 IP、有效埠及同一組參數複核。Compose 檔、環境輸入、profile 或路由變動才重驗。共用服務由 owner 驗一次。多服務在同一次檢查用 `--startup-order --wait-conditions` 確認首案相依與放行條件。已核實可共用且就緒的服務加 `--ready-service <名稱>`，啟動中的服務等原 owner 通知。一次性前置須核對本輪目標、版本、成功退出及產物仍有效，才用 `--completed-service <名稱>`。只派待辦加 `--pending-only`，依 `pendingOrder` 補缺。實際啟動前核對 Compose 是否會連帶重跑已完成工作。不可因另一條相依鏈較慢就延後已就緒的首案。
2. 設定缺漏或錯誤時依[Docker 設定](../../bdd-docker-config/SKILL.md)在修改範圍內補齊或修復，重新檢查，候選有變依變更範圍重審。依[啟動模式](../../bdd-environment-prepare/references/start-service.md)處理缺少的工具或引擎。只有 Dockerfile 時核對建置與執行參數後使用選定的容器引擎。

| 工作區與入口 | 準備方式 |
| --- | --- |
| 一般單專案主 checkout | 沿用專案 localhost。需要瀏覽器操作或前置才準備[一般具名 Playwright CLI session](worktree-playwright.md)。 |
| 隔離工作區，全輪純 API | 依[隔離服務與 slot](worktree-loopback.md#服務與-slot)一次取得原埠對應。核對服務版本、真實身分與資料範圍。 |
| 隔離工作區，有 UI 操作或前置 | 負責者取得並核對本輪 IP 與服務有效埠。同一工作樹共用這些服務時，各 UI 組[從負責者的 manifest 建立私有設定](playwright-shared.md)，以自己的具名 session [通過探測](playwright-session.md#啟動專用-cli-工作階段)後再導覽。 |

worktree 自動隔離，多專案主 checkout 加 `--isolate`。多組需要瀏覽器時[批次準備工作區](playwright-batch.md)。

## 補齊缺少的服務

1. 先排各組首案必需的端點。已有相容實例正在啟動時，向同一資源的 owner 接續就緒通知。某組前置齊備就交付，後續情境才用到的服務不擋首案。
2. 需新實例時先核對現有產物或映像 ID。建置輸入須涵蓋工作樹異動、依賴鎖檔、工具鏈、平台及寫入產物的環境值與 API URL。可追溯且相符就直接啟動。僅同名 tag 或同 HEAD 無法證明相符。
3. 缺產物才從本輪工作區建置。同輸入由一位 owner 建一次，其他組等同一份產物。多個實例僅執行期參數不同可分用該產物，各按有效埠及實際 API／proxy／SSR 目標啟動。獨立建置避免共寫輸出目錄。

4. 範圍與環境確認通過後，只對缺少的服務使用已驗證的 Compose 選項執行 `up -d <必要服務>`。先用 `--dependencies` 核對額外服務及實際相依圖，防止一併啟動已有共用實例的 DB 或 API。所有相依服務已驗明且路由已指向它們時才用 `--no-deps`。既有容器、掛載與資料卷不得被意外替換。

`npm run build` 報占埠時查 `prebuild`、`build`、`postbuild` 與子程序。純建置可並行。dev server、preview 或 SSR 用本輪埠，能拆時先 build 再啟動。建置會呼叫 API 或將 URL 寫入產物時，建置程序也須設定本輪 API 目標。

依[就緒交接](service-readiness.md#交付就緒資訊)查證實例。
