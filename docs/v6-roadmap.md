# BDD Skills v6｜縮短實測時間，統一 CLI

開發基準為 v5.43.0（c790474）。以下功能已接入開發分支，效能門檻仍待代表性整輪實測。

| 已實作 | 用途 |
| --- | --- |
| [bdd run explain](../skills/bdd-local-test/references/run-explain.md) | 串接整輪、首案、末案、人工等待與交接原件 |
| [bdd run benchmark](../skills/bdd-local-test/references/run-benchmark.md) | 交替量測兩版的六格冷暖分布、門檻與缺測，另列 DailyTask 工程觀察 |
| [bdd run batch](../skills/bdd-local-test/references/run-batch.md) | 一次載入同輪快照，逐筆回報六種唯讀查詢 |
| [bdd run schedule](../skills/bdd-local-test/references/run-schedule.md) | 核對剩餘容量與相依條件，預覽後批次領取，變動時停止 |
| [bdd run session](v6-reuse.md) | 在同一個 CLI 程序逐次登記、調度、開始與結案，每次重驗登記與觀察 |
| [bdd run session --allow-record](v6-db-timing.md) | 沿用調度程序保存工程版本證據。DailyTask 以獨立叢集提前準備下一輪，逐輪重新安裝與核對角色 |
| [bdd run session --workflow](../skills/bdd-local-test/references/session-execute.md) | 將預覽與一次套用放入同一調度程序，限定已核實的借用服務。寫入須指定 `--allow-write` 且由本管線開始派工 |
| [bdd run session --workflow … --prepare](v6-load-timing.md) | 同一程序登記及啟動原生預熱佇列的首輪。核對擁有權後，執行時仍重新驗明首輪身分 |
| [bdd env prepare --prewarm](../skills/bdd-environment-prepare/references/prewarm.md) | 原生服務可接入 2 至 8 輪的預熱佇列，每次只提前準備下一輪的隔離資源 |
| [bdd env prepare --prewarm-policy](../skills/bdd-environment-prepare/references/prewarm.md) | 預設 `ready` 於就緒時預熱。選用 `staged` 在本輪安裝前預熱。若要避開 UI 的執行時段，使用 `handoff` 且等 UI 結束才要求接續 |
| [bdd env prepare --reuse、UI visit](v6-reuse.md) | 以單次健康查詢核實服務實例，同身分跨文件沿用具名登入 |
| [bdd run prepare、execute](../skills/bdd-local-test/references/workflow-cli.md) | 先驗清單，再按指定階段核實服務、查補主檔、執行 GET 或經授權的 POST 與回查，支援匿名靜態及登入後動態 UI |

以本機安裝的 bdd、PowerShell 7（Windows）、具名 Playwright CLI 和 Chrome 執行整合驗證。設定 `BDD_V6_WORKFLOW_LIVE=1` 後執行 `node --test skills/bdd-local-test/tests/workflow-cli.test.mjs`，結束後取消設定。使用暫存目錄及 loopback 模擬服務，核對逐段狀態、測資只建立一次及 explain 的四段計時。

已安裝本分支的 bdd 後，設環境變數 `BDD_V6_PILOT=1`，執行 `node --test --test-name-pattern "v6 pilot" skills/bdd-local-test/tests/run-query.test.mjs`。試跑在暫存目錄建立獨立候選、觀察與登記，交替比較三個單獨查詢及一次批次，逐項核對輸出，再驗證調度與分析。Windows 包含 PowerShell 7 啟動。這是 CLI 整合案例，不能用於宣稱整輪業務驗收達標。

## 版本目標

[DailyTask 新舊對照](v6-reuse-timing.md)以同一份建置及專用資料庫分別比較單次、兩次導覽與已預熱環境。兩次導覽的四輪冷啟動測試，整輪平均從 53.59 秒降至 31.35 秒，限該工程負載。

[瀏覽器與 CLI 啟動實測](v6-speed-timing.md)以兩版均預熱下一輪的條件，比較具名 Playwright CLI、同管線預覽及套用。分開列出冷啟動、接續輪和兩輪合計的耗時。

[冷啟動及預熱時機實測](v6-load-timing.md)使用同一份 DailyTask 建置，對照合併冷啟動與延後預熱。另量測建叢集和首輪 UI 的重疊時間、接續輪等待時間及兩輪外部牆鐘。

[PostgreSQL 冷啟動與首次載入](v6-jitter-timing.md)分開量測 Chrome 開啟、授權及每份文件可見的時間。DailyTask 三對測試中提早預熱縮小部分階段波動，兩輪平均耗時仍增加，維持 `ready` 預設。

讓同一輪實測從選測到交付一律使用唯一的 `bdd` 入口操作。代理只需取得本輪可執行項目、阻塞原因與下一步。優先縮短核准到首案、最後一組完成到交付，以及整輪經過時間。保留情境覆蓋、角色隔離、證據和獨立審核。

## 有哪些時間可以省

| 觀測 | 結果 | 對 v6 的意義 |
| --- | --- | --- |
| [v5 商品查詢](v5-roadmap.md)，Windows 各 3 輪 | 就緒到查詢中位數從 52.155 降至 3.332 秒，首頁請求到下個指令從 48.107 降至 0.092 秒 | 優先檢查仍經外層程序的路徑。已走共用執行器的流程不可重算這筆收益 |
| [品質閘門](../skills/bdd-local-test/references/quality-gate-benchmark.md)，同一訂單、6 項斷言，各 3 輪 | 5 次呼叫改為 3 次，中位數從 11.538 降至 7.464 秒，減少 35.3% | 同角色、同資源且能逐項回報的操作適合批次 |
| 本次 Windows、Node 24.22.1、v5.43.0 工作區微測 | 獨立程序 P50／P95 為 495.6／738.9 ms，同程序為 1.2／8.9 ms | 頻繁讀取同一輪資料值得合併。尚未量到代理、瀏覽器、服務或正式業務耗時 |

微測以暫存目錄存放 version 1、runId R1、起訖相隔 1 秒、spans 為空的 profile.json。依序用 spawnSync 啟動 Node 執行 v5.43.0 舊入口 和同程序呼叫 runCli，參數皆為 `run profile --dir <暫存目錄> --run-id R1`。各先跑 1 次，再交替取 20 次，以 performance.now 計時，逐次比對 JSON。前者含程序及管線，後者在記憶體接收輸出。這是暖機後的簡單查詢成本，未模擬常駐服務通訊。

三組數據範圍不同，不能相加。[DailyTask 實測](v6-dailytask.md)另以已建置的業務專案驗證，從建立登記到結案分別為 46.64 秒和 45.65 秒，包含啟動新資料庫、兩次授權新增和登入後畫面驗證。跨組派工與人工審核仍需另外量測。

## 後續介面提案

v6.0.0 已提供 [M3 選測與整輪結案](../skills/bdd-local-test/references/run-closeout.md)。plan 可由單組選測原件建立待審候選，也可核對既有多組派工。工作端逐組 finish 後，主控使用整輪預覽，明示套用才產生待審草稿。獨立審核、清理及外部回寫各自確認。

DailyTask `60281bb9` 的 M3 工程驗證使用兩個獨立 PostgreSQL 叢集，每輪兩筆授權寫入、兩次逐筆查回、一次登入與兩次文件載入。選測候選產生各 580、699 ms，另外計時。從初始化至整輪草稿保存，首輪 49.233 秒、預熱接續輪 20.064 秒。外層合計 71.780 秒，含一個 pipeline、兩次 plan 重查、兩次預覽及兩次套用，不含事前選測與獨立審查。兩輪的預熱條件不同，單一樣本組無法比較版本效能。

Windows 共取得 658 次快照，觀測到 368 筆程序，包含 12 筆 cmd。受測程序樹未觀測到可見視窗，兩個埠與受測程序均無殘留。最大取樣間隔 304 ms，仍可能漏記短命程序。

v6 移除舊版的腳本入口。使用者、代理與自動化一律透過 `bdd` 操作，禁止直接啟動腳本。從信任的插件根目錄執行 `npm install -g . --ignore-scripts`，以 `bdd --version` 核對插件版本。找不到命令或版本不符時須停止並修復安裝。以下為同一輪的目標操作範例。各命令可以單獨重跑查詢，會改變狀態的命令須核對當前版本。

~~~sh
bdd run plan --dir <dir> --run-id R1
bdd run prepare --dir <dir> --run-id R1 --file prepare.json --preview
bdd run prepare --dir <dir> --run-id R1 --file prepare.json --apply <token>
bdd run next --dir <dir> --run-id R1 --brief
bdd run explain --dir <dir> --run-id R1
bdd run finish --dir <dir> --run-id R1 --preview
~~~

| 操作 | CLI 負責 | 代理與審核者負責 |
| --- | --- | --- |
| plan | 整合選測、缺口、依賴、候選與計畫摘要 | 解釋業務風險、確認範圍並獨立審核 |
| prepare | 預覽服務與測資差異，套用前重驗核准、目標及授權。共用資源由同一 owner 準備一次，每組獨立回報就緒 | 處理無法判定的歸屬、授權和缺口 |
| next | 擴充既有 next，一次提供可領取組別、前置證據引用、阻塞原因及交接參數 | 依空缺派工，工作端完成領取後才操作 |
| explain | 整合 profile、timing、handoff，列出影響首案及結案的區間、缺值和原件 | 核對原因，缺事件時保留未知 |
| finish | 核對每案結果與證據，產出報告草稿、待審及待清理項目 | 判讀驗收、獨立審核，另依授權回寫和清理 |

保留 `bdd env`、`bdd fixture`、`bdd ui`、`bdd api`、`bdd db`、`bdd evidence` 等細部操作入口供單步除錯。逐一接到既有腳本，未提供自動化的專案操作回傳明確待辦。保留具名 Playwright CLI。Skill 持續維護業務判讀、權限和審核規則。

### 執行契約

- 將參數解析、核心函式、輸出分離。流程命令直接組合函式，避免每一步再啟動一次 Node。先做單次程序內的批次，跨輪常駐服務待量測後再評估。
- JSON 回執含 schemaVersion、runId、候選識別、狀態、下一步、原因、耗時與證據引用。沿用既有命令結束碼，區分命令成功與驗收通過。跨程序交接只傳必要代碼，避免帳密與原始業務資料進入計時紀錄。
- 沿用 [派工契約](../skills/bdd-local-test/references/run-coordination.md) 與 [復原流程](../skills/bdd-local-test/references/run-recovery.md)。就緒即派，勿等待無關組。批次逐項保留成敗，已送出但結果未知的寫入先回查，禁止盲目重送。候選變更停止沿用核准。
- 既有子命令盡量保留參數、JSON 與退出碼。CI 檢查指引與評測不得引用舊入口，並從插件外驗證安裝、版本、說明及非零結束碼。原件格式不相容時停止並核對狀態，避免重複執行。

## 里程碑與驗收

1. **M1 先量整輪。** 用 [profile](../skills/bdd-local-test/references/run-profile.md)、[timing](../skills/bdd-local-test/references/run-insights.md) 和 [批次交接](../skills/bdd-local-test/references/handoff-batch.md) 做唯讀 explain。分列選測至核准、核准至首案、各組就緒至首操作、首案至末案、末案至交付。並行區間取聯集，只有依賴可追溯才歸因。另列 CLI 次數、重試、測資重用、人工等待與未量測比例。
2. **M2 合併高頻操作。** 先交付統一入口、next 與 prepare。用兩組驗證商品查詢可在建單組備料完成前開始，共用服務只啟動一次。依 M1 結果挑選第一批 UI 或 API 操作。驗證錯誤斷言仍能定位單案，切換角色不共用登入狀態。
3. **M3 串接收尾與版本檢查。** 完成 plan、finish 與其餘命令轉接。驗證漏證、部分失敗、寫入後斷線、跨端續測、候選變更及版本不符時停止。缺證不得全過，斷線回查只見一筆寫入，未授權不得回寫。

4. **M4 核對跨版效能與缺測。** 以已發布的 v6.0.0 為新基準，和開發版交替量測。使用 [bdd run benchmark](../skills/bdd-local-test/references/run-benchmark.md) 分開檢視正式樣本與工程取樣。
   [bdd run pipeline --closeout](../skills/bdd-local-test/references/run-closeout.md#多輪共用一個-cli-程序) 可將每輪計畫重驗、整輪預覽與保存放回同一個程序。兩輪啟動次數從 7 次降至 1 次，逐輪保留確認權杖、重驗及獨立審查。

同機、同業務候選、相同情境與資料初始狀態、相同代理名額。小型 API 複測、含登入取證的 UI、跨組共用測資各分冷暖，每版每格至少 20 輪。冷啟動無可用服務與產物，暖啟動需核實可重用的服務與版本。保留每輪原始時間，分列 P50、P95、阻塞、失敗與缺測。人工等待列入總時間並單列，不能將缺測填零。

建議 M1 取得基線後確認門檻。暖啟動首案 P50 降低 30%，整輪 P50 降低 20%，冷啟動整輪 P95 增幅不超過 5%。同步比較呼叫與代理往返次數。情境、斷言及證據完整性不得下降，阻塞與失敗不得因排除樣本而隱藏。若只改善查詢微測，不能宣稱整輪加速。
