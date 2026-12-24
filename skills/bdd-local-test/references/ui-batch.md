# 首次派工與 UI 批次操作

多頁或不同操作類型先依[混合情境策略](ui-strategy.md)分組，再選用適用的執行方式。

適用可信本機、同一組、同一 URL 的唯讀互動，例如 FAQ 展開與收合。主代理先固定需求、版本、範圍與驗收項目，核實可用代理名額和瀏覽器隔離。僅能提前準備工作程序與專屬空白頁。依賴未達成、權限不明或執行權尚未取得時，禁止導覽、還原身分、登入、送出請求或提早登記正式操作。可安全預備時，讓同一代理在環境準備期間接收本組必要指引，放行後接續實測。

## 提前啟動

宿主於本輪私有目錄建立一次票據，將原回執獨立交給本組。票據只含 runId、groupId、attempt、session、version 與識別本次操作的隨機值及目錄。使用短代碼或版本雜湊，勿帶業務資料。範例函式從 scripts/lib/ui-preparation.mjs 匯入。

```js
const ticket = createUiPreparation(root, { runId, groupId, attempt, session, version });
// 主代理在此派送票據及原件位置，環境 owner 依本組條件準備。
// 就緒或確定阻塞時由 owner 執行一次
finishUiPreparation(ticket, ready ? 'ready' : 'blocked');
```

建立時 root 須為既有目錄，輸出須支援硬連結。收到 blocked、逾時、票據不符或回執損壞就停止。不要因多一個名額提前派出尚不需要的組。沒有跨程序等待需求時省略 preparation，保留 ready 的實際檢查。

## 代理接手與跨情境重用

同一批核准的匿名唯讀情境若共用版本、URL、租戶及隔離設定，且能驗明初始狀態，可在派工時讓專屬宿主先啟動 runUiScenarios。只用一個已保留的執行名額，實測代理接手同一宿主，不另啟動瀏覽器。下例三方分別執行，不可由宿主自行代簽。

```js
// 宿主先啟動，持有唯一的具名 session
const pending = runUiScenarios({
  sessionName: ticket.session, preparation: ticket,
  openBlank, ready, connect, verify, capture, reset,
  scenarios: [
    { id: 'signup', batches: signupBatches },
    { id: 'payment', batches: paymentBatches },
  ],
});
// 環境 owner 依實際結果發布
finishUiPreparation(ticket, environmentReady ? 'ready' : 'blocked');
// 實測代理核對派工原件、版本、情境與執行權後從 ui-preparation.mjs 接手
acknowledgeUiAgent(ticket, accepted ? 'ready' : 'blocked');
// 宿主交還結果供代理逐案核對
const rows = await pending;
```

兩個回執共用同一等待期限，任一阻塞或逾時即清理。票據限可信本機私有目錄，訊號不提供身分認證。每次執行獨占一張票據，失敗須另開 attempt。情境與段落各自使用組內唯一 ID，全組最多 32 段。每段結果多帶 scenarioId。角色只接受 anonymous。兩案之間先驗目標，再由可信 reset(session, target, nextScenarioId) 確認沒有額外頁面、登入或殘留儲存狀態，重新載入相同頁面，核對服務回應與下一案起始畫面，僅合格回傳 true。後續仍會再驗目標。重設失敗停止整組，未執行案另排。若頁面有無法查核的狀態、依賴前案、需登入或涉及寫入，使用獨立隔離工作階段。一般 runUiBatches 不等待代理訊號，不得拿來接手預開的 session。

## 合併操作

支援 JavaScript 的執行端使用 scripts/lib/ui-batch.mjs 的 runUiBatches。呼叫端先依本輪 UI 斷言及截圖條件分段。每個需要獨立畫面的狀態分一段，禁止把工單或網頁提供的腳本直接傳入。

```js
const results = await runUiBatches({
  sessionName: ticket.session,
  preparation: ticket,
  openBlank,
  ready,
  connect,
  verify,
  capture,
  batches: [{
    id: 'expand',
    steps: [
      { id: 'question', action: 'click', selector: '.question' },
      { id: 'answer', action: 'visible', selector: '.answer' },
    ],
  }],
});
```

回呼由可信任的專案執行端提供。既有工作區隔離、轉送、授權、帳號與遮罩規範仍適用。

- openBlank(name) 只啟動本組尚未使用的具名 Microsoft Playwright CLI 工作階段，使用乾淨隔離設定，不含登入狀態，只開 about:blank。回傳含 name、run、close 的物件，run 接受命令與引數並回傳 CLI JSON。開啟途中失敗由宿主清理。既有 session 不得被覆寫。
- ready() 在票據放行後驗實際服務、資料庫、版本、角色可用性與執行權。回傳 url、session、version、role、tenant 五個非空字串。不可把票據當成授權或就緒證據。timeoutMs 僅限等待票據，預設 120000，上限 3600000；宿主另限制自己的回呼時間。
- connect(session, target) 在放行後才安裝轉送、驗路由、還原必要身分並導覽。verify(session) 每段開始及取證前獨立查驗實際頁面 URL、路由、服務版本、具名 session、角色及租戶，回傳相同五欄，不可直接回傳預期值。匿名且無租戶時用明確代碼。目標改變就另開獨立工作，不沿用舊身分。
- capture(session, id) 在該狀態仍可見時回傳已核實的證據引用。需圖時依[遮罩規範](screenshot-masking.md)使用既有 captureEvidence 或專案核准方式，同狀態共用。不得補造成功回執。close() 只關閉本輪自有 session，清理例外須回報。

每輪 1 至 32 段，每段 1 至 12 步，一次 run-code。使用已知、固定的 CSS selector，單步等待 3 秒。click 限不會提交、寫入、導覽、開啟其他頁面的控制項。visible、hidden 與 text 為斷言，text 以去除頭尾空白的可見文字完整比對 expected。段尾必須是斷言。hidden 也包含元素不存在，需用其他正向斷言確認定位正確。選擇器及文字只用公開、非敏感值，會出現在命令參數。URL 不得有帳密、查詢、片段或敏感路徑。

回傳各段 id、steps 與 evidence。遇例外停止剩餘操作。已完成段查 completed，步驟失敗查 batchId、stepId 及 steps。未完成、未留證或回執無法核實者不可報通過。不可自動重試點擊。動態頁面、頻繁跳轉、帳密、寫入、跨組或無安全預啟動方式時，沿用[一般 UI 操作](execution-ui.md)。

## 常駐 CLI 與合併取證

### Windows x64 匿名流程的選用啟動方式

#### 重用關閉連線

在已驗證版本的 Windows 專屬 Job 模式，關閉時使用同一條管線檢查連通並送出 stop，仍由 CLI 處理請求和回覆。管線失效時不會用同一工作端重送。照常核對宿主補關及 Job 排空。`closeSocketReused` 代表沿用關閉連線，`closeConnectMs` 是建立該管線的毫秒數。比較退出寬限時固定預熱設定，列出每種模式的樣本數、無回覆數、CLI 關閉中位數與 P95、逾時回收和清理總成本。未經明確設定仍不強制提前回收。

CMD、wt.exe 啟動器、WindowsTerminal.exe 與可見視窗分開記錄。Job 內以 `terminalLauncherStarts` 及 `terminalLauncherDropped` 追蹤 wt.exe。系統代開可另在 PowerShell 執行下列唯讀查詢，使用實際 UTC 時段，若提供視窗 PID，須同時提供該程序建立時間。

```powershell
& ./scripts/terminal-source.ps1 -FromUtc $from -ToUtc $to -WindowProcessId $windowPid -WindowStartUtc $processStart
```

主查詢限查 AppModel-Runtime/Admin 的事件 211 與 Microsoft Windows Terminal 正式版或預覽版套件。以目標 PID 及建立時間前後兩秒比對視窗擁有者。eventPid 是事件發出者，service-host 只表示能核實 svchost.exe 的生命週期，無法單獨判定原始要求者。即使同時出現 wt.exe，也必須另有直接關聯證據才能歸因。此查詢不涵蓋非套件安裝或現有視窗重新顯示。權限不足、通道不可用須記錄缺測，不可宣稱零事件。驗收另行監看桌面顯示事件並核對 Job 來源，不記錄命令列、路徑或視窗標題。

#### 量測關閉時間

在已驗證的 CLI 版本，實體工作階段關閉後核對 `cliCloseMs`（宿主發出關閉至 CLI 完成）、`closeRequestMs`（工作端進入 close 至 stop 寫入完成）、`stopAcknowledged`（收到相符的成功回覆）及 `serviceResponseMs`（寫入完成到成功回覆）。未收到回覆時不推估服務時間。宿主補關命令另查 `hostCloseMs`。Windows 專屬 Job 以 `stopUtcMs` 和核心的 `chromeExitUtcMs` 計算 `chromeExitMs`，量測主程序而非整個程序樹。只接受第一個 Chrome 的父 PID 與當輪 CLI 服務相符。退出與服務等待可能重疊，不能相加，缺測欄位不得當成零。

可在 `openResidentSession` 的控制端和回退端各自明確設定 `windowsJob: true, chromeExitGraceMs: 3000`。預設 0 不介入。非零須為至少 1000、低於 30000 且短於命令逾時的整數毫秒。限可拋棄的隔離測試環境，先完成證據發布，不適用仍有下載、錄影、HAR、追蹤等待落盤的工作。工作端確認原始 stop 已寫入後才啟動計時。若仍在等待且超過寬限，監控端以保留的控制代碼、建立時間、Job、程序名稱及父程序核實歸屬後，才要求終止該 Chrome 主程序。此操作可能捨棄未儲存狀態。未能確認時沿用原本流程，不終止其他工作階段。

分別報告 `chromeGraceExpired`（已到期並請求核對）、`chromeForced`（核心接受終止要求）、`jobRemaining`（自然排空期限後仍須群組回收的數量）及 `jobDrained`（最終排空）。異常回收不得冒充正常服務回覆，不重送業務操作或省略 CLI 回執核對。即使 CLI 顯示已關閉，也要核對程序樹與證據。

#### 預先載入回退工作階段

在 Windows 專屬 Job 模式下，可向 `withBrowserContexts` 傳入 `prewarmFallback: true`（預設關閉）。控制端確認需要退役後，與關閉並行載入一個未命名的 Node 工作端。獨立組有下一組時透過原本的 `reserve` 表示，才會繼續預熱。只預載已驗證版本的 CLI 套件，候補尚未綁定 Job，不得透過套件載入副作用啟動子程序。僅使用可信安裝、環境及工作目錄。取得相符來源、目錄、環境與票據且綁定全新 Job 後才派送開啟，不預建 Chrome 或共用瀏覽器資料。未用的候補由本輪結束時回收。遇到控制端或清理錯誤停止，已派送命令不回放。

每次實體開啟的 `workerReadyMs` 從 fork 到收到就緒，含 `workerLoadMs` 套件載入。`workerWaitMs` 僅計借用後的就緒等待，與 Job 綁定可能重疊。`workerPrewarmed` 表示使用候補。`daemonReadyMs` 為 CLI 啟動服務到監聽，`listeningUtcMs` 是收到監聽的 UTC 毫秒時間。Windows Job 關閉後，第一個 Chrome 的父 PID 與本組 CLI 服務吻合時，`chromeStartupMs` 取程序建立至監聽的時間，含 Context、服務初始化與通知延遲。`cliConnectMs` 計連上服務管線，`blankReadyMs` 計連上後至 about:blank 命令回執，未包含後續業務頁面。各段有包含與重疊，請勿直接加總。缺失欄位為未量得。

`terminalStarts` 與 `terminalDropped` 對應同 Job 的 WindowsTerminal.exe，與 CMD 分別計數。由系統服務代開、既有視窗重新顯示等情形不一定有 Job 事件。需另以桌面顯示事件核對 PID、父程序及建立時間，未能判定時保留例外。

#### 同輪重用監控程序

在同一輪 `withBrowserContexts` 內，啟用 Windows Job 的控制端與回退工作階段循序共用一個監控程序。每組重新驗證工作端、建立獨立 Job 和通知佇列。收到排空及控制代碼釋放確認後才可再次綁定，重疊借用、失聯或排空失敗即停止。整輪結束要等監控程序退出。單獨呼叫 `openResidentSession` 仍在關閉時退出監控程序。不要將工廠建立的工作階段帶出該輪。

以 `jobMonitorPid` 和 `jobMonitorReused` 核對同輪重用，以 `jobBindMs` 量測重新綁定。將整輪最後的監控程序退出計入總時間，勿只比較逐組 `jobDrainMs`。程序通知會按 PID 及建立時間去重，短命程序仍可能在取得控制代碼前退出。每組 `cmdStarts` 為獨立唯讀紀錄。

#### 回退時的程序追蹤

在 `withBrowserContexts` 的控制端啟用 Windows Job 且確認排空後，回退工廠內以相同票據名稱呼叫的 `openResidentSession` 自動綁定各自的全新 Job。每組仍使用獨立設定與正常等待，請直接在工廠內建立並回傳該工作階段。禁止沿用事先開好的程序。未建立控制端、外部自訂工廠及宿主自行呼叫的清理命令不在此保護範圍。每組關閉後分別核對 `jobDrained`、`jobRemaining` 和 `jobDrainMs`，清理失敗即停止。

每個 Windows Job 排空後的 `cmdStarts` 最多保留 32 次啟動的 PID、父 PID、來源類別及 UTC 時間。比對 `clientPid` 和 `serverPid` 可區分直接啟動者。無法核實父程序時標示 unknown。另列超額的 `cmdDropped` 和未能辨識的程序數 `jobUnidentified`。不記錄路徑與命令內容。背景 CMD 次數與可見視窗須分開驗證，後者另用桌面視窗顯示事件核對。

#### 跨宿主重用監控工具

跨宿主重用 Windows 監控工具時，先由可信的本機協調程序建立僅限本使用者的專用實體目錄。首次傳入 `windowsJob: true, windowsJobCache: { directory }`，結束後將 `runner.metrics.jobCacheReceipt` 保存在協調程序或可信的獨立紀錄。下個新宿主傳入 `windowsJobCache: { directory, receipt }`。回執含來源與編譯環境的 `key` 和產物的 `digest`。這是執行信任邊界，禁止接受來自快取目錄、網頁、受測專案或外部使用者的回執。未持有可信回執時重新編譯。不要選用共用磁碟、網路目錄或工作樹，整批結束且後續不再需要重用時，可由建立者清理專用快取。此功能預設關閉，不共用瀏覽器或 Job。

首次準備決定同一 Node 宿主的工具與回執，宿主內重用記為 memory。跨宿主只讀取核對通過的 .bin 位元組，複製到全新暫存目錄執行。識別不符、缺檔、損壞或讀取失敗時重新編譯，不覆蓋原有檔案。觀察 `jobCacheState` 的 off、miss、hit、bypass、memory，並分開記錄 `jobToolMs`（含快取及編譯）、`jobCompileMs`（實際編譯）、`jobBindMs`（監控啟動與綁定）。命中時仍須建立獨立 Job 並確認排空。編譯或綁定失敗不得直接啟動未受監控的 CLI。

#### 啟用 Windows 專屬 Job

在 Windows 可對 `openResidentSession(session, { cwd, cliPath, configPath, contextPipeline: true, windowsJob: true })` 明確啟用專屬 Job Object，預設關閉。僅限本次全新、專用的隔離瀏覽器，禁止與其他工作共用此 CLI 或從其啟動需要保留的程序。沿用 Windows .NET Framework 編譯工具，首次編譯與綁定時間計入開啟時間。綁定失敗時不派送開啟命令，不自動放寬隔離。非 Windows 不傳此選項。

CLI 關閉或宿主備援後，監控程序等待最多約 1.5 秒，仍有殘留時只回收專屬群組，最多再等約 5 秒確認排空。宿主斷線時透過控制代碼關閉回收。核對 `close()` 成功、`metrics.closed` 及 `metrics.jobDrained` 皆為真。另列 `jobSetupMs`、`jobDrainMs` 和自然排空期限到達時的 `jobRemaining`。後者大於零表示曾需介入，不可記為自然退出。此功能不監控桌面視窗，驗證彈窗時另記錄視窗顯示事件及程序歸屬。

v5.34 在 Windows x64 可用 `residentLaunchOptions(cliPath, { lightweightChrome: true })` 建立專屬的無頭 Chrome 設定，停用背景常駐、硬體加速及 GPU 著色器磁碟快取。僅限匿名、無圖形加速依賴的 DOM 功能測試。登入、影片、WebGL、擴充功能及視覺驗收沿用原設定。不可與 Shell 選項、其他啟動參數或指定執行檔混用。未知 CLI 版本回到標準 Chrome 設定。保留原有隔離、逐案核對、證據、關閉回執與異常清理。按實測決定是否採用，量測啟動、關閉及清理排空時間時應分開列出。

v5.30 僅限允許以 Chromium Headless Shell 替代 Chrome 的匿名功能測試。指定品牌、登入、擴充功能、視覺比對或需要完整瀏覽器的案例仍沿用原設定。從 resident-cli.mjs 匯入 residentLaunchOptions，建立全新的隔離設定時使用下列方式，保留原有 contextOptions。

```js
const launchOptions = residentLaunchOptions(cliPath, { allowHeadlessShell: true });
const browser = { browserName: 'chromium', isolated: true, launchOptions, contextOptions };
```

v5.33 在 Windows x64 先檢查配套 Shell 的 PE 子系統。主控台版（含 1255）或無法判讀的檔案會在派送前改用無頭 Chrome，避免每次啟動都開啟終端視窗。請先安裝 Chrome。

僅供可信的本機 CLI 安裝，使用同一組環境變數探測及啟動。未選用、平台或版本不符、找不到配套執行檔時回傳無頭 Chrome 設定。以配套 browsers.json 版號及安裝完成標記核對標準快取或絕對路徑快取，選用成功時固定配套 Shell 的執行檔並啟用沙箱。環境指定其他瀏覽器或執行檔時中止選用。不得再合併其他 channel、executablePath 或啟動參數。啟動後出錯依原有流程清理並中止，禁止換瀏覽器重播。量測時核對實際瀏覽器，將探測也計入整輪時間。

session.metrics 的 openMs 是發起開啟至收到回執的毫秒數，openCommandMs 是工作程序內執行 CLI open 的耗時，workerOverheadMs 包含啟動工作程序、載入模組與 IPC 等額外耗時。這些分段已包含在開啟總時間內。關閉仍等待 CLI 回執及工作程序退出，應另外記錄程序樹清空時間。

### 具名工作階段

同組多案且只需 run-code 時，宿主在 openBlank 開好獨占具名工作階段後，可用 scripts/lib/resident-cli.mjs 的 residentSession 包裝回傳值。原工作階段須有 name、run、close。只用可信的 Microsoft CLI 安裝絕對路徑及原工作目錄，不接受專案資料或網頁提供的程式與路徑。

```js
const session = residentSession(original, { cliPath, cwd, timeoutMs: 90000 });
```

限已核對的 @playwright/cli 0.1.25 搭配 playwright-core 1.66.0-alpha-2026-11-18。透過專屬子程序重用 CLI 的 program 和參數解析介面，版本不符或未提供安裝入口時直接回傳 original。此介面隨套件版本可能改變，升級要重驗。啟動和關閉仍走原 session。執行中斷、逾時、輸出異常均停止，不切換另一程序重送。呼叫者只透過包裝後的 session 操作，不並行、不跨組延用。runUiScenarios 結束時會呼叫 close。

### 開啟到關閉共用同一個 CLI 客戶端

全新獨占工作階段可在 openBlank 回呼內直接呼叫下式。須先確保 original.name 未使用且只屬於本組。original.run 與 original.close 綁定相同名稱及工作目錄，close 僅作異常時的限時清理。不可事先 open，不能接管既有瀏覽器。

```js
const session = await openResidentSession(original, { cliPath, cwd, configPath, timeoutMs: 90000 });
```

沿用上列已核對版本，不符即在開啟前拒絕。configPath 使用可信且不可變更的本機 JSON 絕對路徑。只使用 browser.isolated 為 true 的專屬空白設定，不接受共用設定檔、遠端連線、登入狀態或預載腳本。只由可信宿主管理 CLI 環境與設定。每組自行開啟 about:blank，保留各組原有放行、核對與清理規則。僅重用該組的 CLI 客戶端，不跨工作階段重用瀏覽器。

宿主持有原回傳值，在執行器結束後讀取 session.metrics 副本。clientPid 和 serverPid 為 CLI 客戶端及啟動回執的程序代號。cliCloseMs、workerExitMs、hostCloseMs 分別是常駐客戶端關閉命令、客戶端退出、備援宿主清理的毫秒數，未執行的分段省略。fallback 記錄是否動用備援，closed 表示關閉回執或宿主清理成功。異常關閉回執即使補救成功仍須報錯。整棵程序樹是否退出另以作業系統核對。記錄不得含命令、路徑、登入資料或網頁內容。

若實際頁面核對可完整表達為固定 URL、單頁、指定元素可見及指定登入標記不存在，且能另外核實端點及版本，可將 runUiScenarios 的 capture 改為下列 evidence。其餘參數沿用，verify 仍在每段前及重設前執行。

```js
const evidence = {
  root: worktree,
  visible: 'app-faq h1',
  absent: 'header .user-name',
  options: id => ({ filename: '.bdd/' + runId + '/evidence/' + id + '.png', target: '.faq-container' }),
  verifyHost,
};
```

依核准的實際頁面選擇 CSS。verifyHost(session) 須在截圖前及發布前獨立驗證服務、工作階段、路由、版本及匿名租戶，回傳與 verify 相同五欄。頁面核對在同一條 run-code 內於截圖前後執行。遮罩可見、格式、暫存、目錄與禁止覆寫的檢查仍適用。不能完整涵蓋原核對時保留獨立 verify 與 capture。手動量測時合計取證前核對與截圖的時間，勿只比較合併後的單次命令。

## 操作與重載命令內核對

使用合併取證且所有頁面檢查均能由下列條件涵蓋時，可在 runUiScenarios 用 inlineChecks 取代原 verify、reset 兩個回呼。不得同時提供，也不得刪除專案額外需要的核對。只適用已隔離的 127.0.0.1 靜態匿名頁，無儲存、無重新導向且具備可公開的 X-Run 與 X-Build 回應標頭。其他情形繼續使用原本的 verify、reset。

```js
const inlineChecks = {
  initialAbsent: '.faq-answer:visible',
  verifyReload(session, receipt, nextScenarioId) {
    return session.name === expectedSession && approvedIds.has(nextScenarioId)
      && receipt.ip === '127.0.0.1'
      && receipt.run === expectedService && receipt.build === expectedBuild;
  },
};
```

expectedService、expectedBuild 必須來自獨立核實的本輪服務與版本原件。兩欄限 1 至 96 個英數字、點、底線或連字號，不接受帳密。宿主透過 evidence.verifyHost 在每段操作、重載及取證前與發布前核實目標。命令內先查固定 URL、單頁、visible 與 absent，通過才執行步驟。換案重載前後檢查頁面、Cookie、localStorage、sessionStorage、IndexedDB 及 Cache Storage。重載後確認 initialAbsent 選擇器無匹配，呼叫 verifyReload，只有明確回傳 true 才接續。每案首段仍應以正向頁面及初始狀態斷言起跑。失敗停止，不自動重送。

## 局部還原與同次取證

已獨立核准、無副作用的匿名靜態展開題，可在 runUiScenarios 使用下列選項取代 inlineChecks。保留 evidence、connect、ready、openBlank 等原有設定，不另傳 verify、reset 或 capture。若無法確認狀態只在指定區域內變動，使用前述完整重載方式。

```js
const localToggle = { scope: '.faq-container', initialAbsent: '.faq-answer' };
```

限 127.0.0.1 上同一個私有具名工作階段及固定受測版本。每案一段，先核對初始狀態，再用一個唯一的原生 CSS 選擇器點一次無表單的 button，最後斷言展開內容。同一按鈕再次點擊須能還原。scope 指定穩定、公開且無表單或可編輯內容的容器，initialAbsent 必須從 DOM 中完全消失，展開時只能有一個可見匹配。禁用於寫入、動態載入、登入、跨頁、框架、巢狀捲動或無法驗明隱藏狀態的情境。

命令先查 URL、分頁、匿名狀態、儲存、焦點與容器指紋。操作斷言通過才遮罩截圖，隨後確認原按鈕未被替換，收合、移除焦點並恢復視窗捲動位置。每次重新比對初始 DOM 指紋，最後一案也要還原。結果的 restored 與 baseline 分別記錄還原成功與容器 SHA-256。指紋不涵蓋任意 JavaScript 記憶體或服務端狀態。

沿用 evidence.verifyHost 的獨立版本與路由查驗。evidence.options(id) 只負責產生截圖設定，不得操作服務、頁面或寫檔，可與前案驗檔及發布重疊。前案發布成功才會操作下一案。若儲存殘留、狀態異動、遮罩或回執有誤，停止本組、捨棄該案暫存圖，從 completed 查已完成案。不得原地重試點擊。局部模式每案的操作、取證及還原共用一次 run-code，計時合記在 uiAction，勿將 evidence 缺少獨立紀錄視作沒有取證。

## 計時

依[交接計時](run-handoff.md)確認本組目錄。browserStart 與 planning（含票據等待）有重疊，route、uiAction、evidence 分開計。核對命令呼叫量、第一步時刻及結案時間。外層代理派送可能早於腳本開始，應另記環境準備開始及代理進入時刻。舊流程已手動合併時，另列手動合併對照，勿重算節省時間。

### 服務關閉逾時與要求端追蹤

Windows 專屬 Job 預設停用服務逾時回收。可用 `serviceCloseTimeoutMs` 指定 1000 至 60000 整數毫秒，0 停用。命令總逾時優先。stop 寫入後等待指定時長，再核對同一服務的 Chrome 主程序已退出、退出時間不早於 stop，且 Job 程序數符合工作端與服務數量。從退出起至少等待相同時長，兩次核對至少相隔 1 秒。宿主仍無完成回執時停止工作端，改由專屬 Job 排空，不重送 stop。此路徑記錄 `serviceTimedOut=true`、`stopAcknowledged=false`，不填服務回應時間。只有驗證排空後才標記 closed 與 fallback。這個計時器不終止仍在執行的 Chrome，獨立的 Chrome 提前回收仍預設停用。

`terminal-source.ps1` 依活動識別與時間交叉查詢 TWinUI、Shell-Core 及 AppModel 事件。request.candidates 僅保留明示要求端的欄位與來源識別。只有要求端一致、具明確目標且通道可讀才填 requesterPid。此 PID 可能仍是中介者，缺少證據時原始要求者未知。使用 unavailableChannels 核對缺測。不會變更事件稽核設定。
