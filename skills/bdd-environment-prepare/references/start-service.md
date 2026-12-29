# 自動選擇與指定啟動模式

連續多輪且原生服務已實作預熱介面時，可由擁有者使用[預熱調度](prewarm.md)提前準備下一輪。

由服務 owner 在受測 worktree 根目錄執行 `bdd env prepare`。用 `bdd --version` 核對已安裝版本，參數見 `bdd env prepare --help`。先按[共用規則](../../bdd-local-test/references/service-startup.md)核實服務身分、上游、版本及資料範圍。只盤點時不要啟動或探測。工具適用於單一 loopback HTTP(S) 服務。多服務先依[啟動指引](../../bdd-local-test/references/service-launch.md)處理相依、slot 和一次性工作。

1. 使用者指定的模式用 `--mode native|docker|podman|auto` 傳入，優先於 worktree 的 `.bdd/config.json` 中 `kit.startupMode`。未指定預設 `auto`。設定檔只存模式，啟動命令依專案指引核實後傳入。
2. 既有服務的 owner、版本、設定與路由已核實才帶 `--verified native|docker|podman|external`（擇一）。工具偵測端口並重新驗證回應。相容服務回傳 borrowed。未核實的埠若仍占用，每 250 毫秒重試，預設最多等待 10 秒。用 `--port-wait` 指定 0 至 300 整秒，0 代表立即報錯。逾時、模式不符或啟動前埠被重新占用時停止，不替換占用者。
3. 自動模式在空埠上依序選原生、Docker、Podman。提供全部適用候選的參數。未提供原生命令、缺執行檔或必要檔案、引擎或 Compose 不可用時記錄跳過原因。模式鎖定時不改走其他模式。有效設定不符、啟動或就緒失敗時回報阻塞，查明原因後重試。
4. `--probe` 於檢查完成後釋放這次啟動的服務。一般啟動保留服務，記錄輸出中的 mode、ownership、resource 與版本、設定雜湊和證據，依[停止規則](../../bdd-local-test/references/service-stop.md)核對 PID 或容器 ID 再釋放。不可停止借用服務。

## 只借用本輪已核實的服務

宿主須先獨立核對隔離槽、監聽程序或容器、版本、設定、資料庫與本次啟動的實例識別碼，再把公開識別資料傳給 `--reuse`。健康回應只能檢查這些欄位是否一致，無法單獨認證服務。不要從待驗的健康端點抄取預期值，也不要傳入憑證或連線字串。

```powershell
$identity = '{"runId":"R1","version":"daily-60281bb","databaseTarget":"daily","instance":"e764bf50-c570-40f3-aa6d-b6dc489cc8df"}'
bdd env prepare --url http://127.0.0.4:51234/health --verified native --expect ready --reuse $identity
```

- 只接受範例中的四個旗標，各一次。`--verified` 可為 `native`、`docker`、`podman` 或 `external`。網址限工作樹的 `http://127.0.0.N:port/health`，N 為 2～254，埠為 1024～65535。
- 身分 JSON 必須恰含範例的四個欄位且鍵名不重複。`runId`、`version`、`databaseTarget` 各限 1～96 個英數字、底線、句點或連字號。`instance` 是每次啟動重新產生的 UUID v4。
- 執行只送一次無憑證的 `GET /health`，限時 3 秒，標頭與本文各限 4096 位元組。須回傳 HTTP 200、`application/json`（可標示 UTF-8），內容恰為上述四個欄位與布林值 `"ready": true`。拒絕重導、設定 Cookie、重複鍵及身分不符的回應。
- 成功回執含 `ownership: "borrowed"`、`reused: true`、核對過的 `identity` 及計時，沒有 `resource`。失敗即結束，不重試、不啟動、不停止服務。未傳入 `--reuse` 時沿用一般啟動流程。

## 一般啟動範例

在 PowerShell 7 依受測專案替換參數，選擇一種啟動模式執行。原生命令用 JSON 陣列，直接執行前景程序，勿傳入密碼、shell 指令串或自行背景化的命令。重複 `--requires` 指明原生必要檔案。啟動器會從子程序環境移除 `BDD_API_TOKEN`、`BDD_FIXTURE_TOKEN` 與 `BDD_UI_TOKEN`。

```powershell
$service = @(
  '--dir', 'Project/frontend/organizer-portal',
  '--url', 'http://127.0.0.1:4201/', '--expect', '主辦方管理後台',
  '--path', '/main.js', '--path', '/login',
  '--native', '["node","node_modules/@angular/cli/bin/ng.js","serve","--host","127.0.0.1","--port","4201"]',
  '--requires', 'node_modules/@angular/cli/bin/ng.js',
  '--file', 'docker-compose.yml', '--project', 'bdd-organizer', '--service', 'organizer-dev'
)
bdd env prepare @service --probe
bdd env prepare @service --mode podman --probe
```

- `--dir` 為服務工作目錄。檔案與命令依此目錄解析。容器使用指定的本機引擎與專用 Compose project，先確認 context、映像來源及資料卷用途。先啟動引擎，Windows 使用 Podman 時核對 Machine、專用管道和 Compose provider。專案有修復腳本時先核實再執行。
- 依序重複 `--file` 傳入覆寫檔，預設 docker-compose.yml。容器內埠與網址不同時帶 `--target`。重用前核對專案名、服務名與掛載。工具透過選定引擎執行 Compose 設定檢查，只啟動無額外相依的服務。
- `--url` 使用明確的 127.x.x.x 和埠。主要回應需包含 `--expect`，其他 `--path` 同源且成功。此檢查無法證明登入、API 或業務驗收通過。
- 準備成功時結束碼為 0，標準輸出只有一份 JSON 回執。`status` 依序列出主端點與各 `--path` 的 HTTP 狀態碼。發生錯誤時結束碼為 1，從標準錯誤讀取原因。若停止失敗，先核對自有資源再處理。

## 負載與就緒時間

- 新啟動前每秒取樣整機 CPU，連續三次低於 `--cpu-limit`（預設 85%，0 停用）才啟動。最多等 `--cpu-wait` 秒（預設 300），超時不啟動。借用服務略過等待。引擎預檢與 CPU 等待各自計時。
- 預設啟動預算 300 秒，上限 900 秒。若只傳 `--timeout 60`，上限也為 60 秒。要允許延長則另傳 `--max-timeout 180`。從啟動時計算，包含 Compose up。第一次看到編譯開始，保留兩倍預算供編譯；編譯完成或首頁首次符合時，分別至少保留 60、45 秒，均不超過上限。重複訊息不續期。
- 工具讀取本輪容器日誌或原生 `--probe` 程序輸出，辨識 Angular 編譯階段。未辨識時沿用一般時限。容器退出或編譯失敗會中止。暫時 unhealthy 或次要端點失敗可在期限內重試。有健康檢查的容器須回報 healthy 才能通過。
- 回執的 `totalMs` 含預檢、連接埠重試等待 `portWaitMs` 和 `cpuWaitMs`，不含停止。從啟動到第一個符合的首頁為 `firstHttpMs`，全部通過為 `readyMs`。`checkMs` 為最後一次次要端點檢查耗時。`buildMs` 取自可辨識的編譯日誌，已包含在啟動時間內。

## 原生 Angular 單次啟動

`--native` 以 Node.js 啟動 Angular CLI 的 serve 命令並帶 `--probe` 時，工具加上 `--watch=false --live-reload=false`，回執標示 `singleBuild: true`。啟動期間每 3 秒探測一次，收到 Angular 的 Local 網址即喚醒。持續服務、`--hot-reload`、自訂 npm 命令及明指定監看或 HMR 參數均保留原命令。

診斷時先扣除 CPU 等待，依 `buildStartMs`、`buildEndMs`、`serverUrlMs` 比對 `firstHttpMs`，區分 CLI 載入、編譯、服務監聽與首頁回應。前三項是從啟動到工具收到對應日誌的毫秒數，缺少日誌時不提供。容器日誌可能延遲送達，不能將這些欄位當作容器內部的精確時間戳。`attempts` 記錄首頁探測次數，`failures` 統計拒絕連線、逾時、非成功 HTTP 及其他錯誤。

## Angular 編譯與熱更新

依實際選中的引擎決定掛載方式，無須手動加入 [Angular 覆寫檔](angular-probe.yaml)。只對本輪新啟動的容器生效。借用前由 owner 確認原服務符合需求。

| 需求 | Podman | Docker |
| --- | --- | --- |
| `--probe` 單次檢查 | 相容時自動複製到記憶體暫存區 | 原 Compose 掛載 |
| `--hot-reload` 或一般持續啟動 | 原 Compose 掛載 | 原 Compose 掛載 |
| `--probe --hot-reload` | 原掛載，探測後停止 | 原掛載，探測後停止 |

回執 `workspace` 為 `tmpfs` 或 `compose`。需要熱更新時指定 `--hot-reload`，並確認原命令已啟用檔案監看。要持續開發就省略 `--probe`。既有範例若仍傳入套件內的 angular-probe.yaml，工具會自行管理這份覆寫，其他 Compose 檔案順序不變。

自動暫存適用於 bsaila 這類 Angular 專案，使用官方 Node 映像、預設入口、明確的啟動命令與健康檢查、唯讀工作目錄 `/app`、可寫的 node_modules 與 .angular 資料卷。工具會核對基礎和合併設定。不符合條件時沿用原設定。暫存區只複製 src、angular.json、package.json、package-lock.json、tsconfig*.json 及存在的 proxy.conf.json 和 public。另有必要輸入時請用 `--hot-reload` 保留原掛載。先確認專用 project 可重建容器及 Compose 支援 start_interval。

```powershell
bdd env prepare @service --mode podman --cpu-limit 70 --probe
bdd env prepare @service --mode docker --cpu-limit 70 --probe
bdd env prepare @service --mode podman --hot-reload
```
