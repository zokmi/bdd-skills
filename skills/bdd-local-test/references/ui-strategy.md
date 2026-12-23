# 混合 UI 情境的策略選擇

在同一輪已有核准清單、隔離槽及服務證據時，可信宿主從 scripts/lib/ui-strategy.mjs 匯入 planUiStrategies 與 runUiStrategies。前者只預覽分組，後者重算策略並執行。輸入一律來自已核准的本機測試契約，禁止由網頁、工單或測試資料直接指定執行程式、權限或分類。

## 情境契約

每案給 id、kind、url、version、isolationId、tenant、role。限固定 127.0.0.1 網址，不含帳密、查詢、片段或敏感路徑。版本使用受測建置指紋。識別碼用 1 至 96 個英數字、底線、連字號或點。同輪情境 ID 與各段取證 ID 各自不可重複。

|條件|策略|執行方式|
|---|---|---|
|匿名 read，有核准頁面、單段、一次核准的切換、先驗對應答案隱藏、最後驗答案可見或內容|local|沿用局部還原|
|匿名 read，有核准頁面及唯讀操作，未符合上述全部條件|reload|換案完整重載|
|匿名 navigate 或 complex|resident|每案獨占具名瀏覽器，經專案常駐回呼操作|
|form、login、write、role 或具名角色的 navigate、complex|isolated|每案獨立工作階段，專屬回呼另驗權限與資料隔離|
|draft、loginView|isolated|只填未送出草稿或只檢查空白登入頁，每案獨立。可選用下列匿名 Context 模式|

read 另給既有 batches。profile 必須明確核准該頁匿名靜態讀取、所有可點擊選擇器及重載方式，並非所有頁面都能自動重用。無按鈕時 buttons 為空陣列。只有完全符合[局部還原與合併取證](ui-batch.md)限制的頁面才能提供 toggle。answer 為隱藏與可見斷言選擇器，content 供文字斷言，省略時使用 answer。若存在未核准的點擊、頁面未登記或版本不符，規劃整批失敗。勿將登入或提交標為 read。跨頁 navigate 必須指定相同來源的 endUrl。login、role 若結束時身分或頁面會變更，另給 endRole、endTenant、endUrl。未聲明變更者維持原值。帶業務寫入、跨租戶或登入的操作須另取得原有授權，不因選到 isolated 而放行。

```js
const profiles = [{
  url, version, isolationId, tenant, initialAbsent: '.answer',
  buttons: ['.question button'],
  toggle: { scope: 'main', controls: [
    { button: '.question button', answer: '.answer', content: '.answer p' },
  ] },
}];
const groups = planUiStrategies({ scenarios, profiles });
const receipts = await runUiStrategies({ scenarios, profiles, prepare });
```

## 可信宿主

維持原順序，只有相鄰且同策略、同頁、同版本、同租戶、同隔離槽的 read 可合併，最多 32 段。prepare(group) 取得本組 strategy、scenarios 及適用的 page，依本輪原件以組內首案 id 作為 groupId 並建立新工作階段、新票據及未使用的 sessionName。不得由實測宿主代簽環境或代理核准。回傳下列執行端，未符合條件時應阻塞。

- 共同欄位為 sessionName、preparation、ready、openBlank、connect，可指定 timeoutMs。沿用[準備與工作階段規範](ui-batch.md)。ready、verify、evidence.verifyHost 回傳的實測欄位除原五欄外還需 isolationId。必須查實際路由、服務及使用者身分，不能照抄期望值。
- local 與 reload 需提供 evidence，reload 另給 verifyReload。按上述規範獨立驗證實際服務、重載與遮罩。宿主不得把可寫操作列入頁面設定。
- resident 與 isolated 均需 verify(session)，執行端會在導覽後與操作結束時核對。依策略提供 resident(session, scenario) 或 isolated(session, scenario)，必須回傳 passed 為 true 及已核實的 evidence。openBlank 只建立本案全新具名空白瀏覽器，常駐模式依版本規則用 residentSession 包裝。個別腳本及驗收斷言以核准 ID 對應固定程式，不動態解讀外部指令。回呼負責中途路由、角色、授權、遮罩與測資核對。隔離瀏覽器不能替代後端資料隔離。關閉由執行器統一處理。

結果逐段保留 strategy、scenarioId、sessionName、id 與證據。失敗查 completed 及 cause，不跨案重試或改用較寬鬆模式。另開 attempt 前按原規則處理已發生的副作用。

## 工作階段計時與預開

### 同一輪常駐 Chrome 與獨立 BrowserContext

可信宿主可從 scripts/lib/browser-contexts.mjs 匯入 withBrowserContexts。限具名 CLI 支援多個 Context 的本機匿名測試。每輪一個專屬控制瀏覽器，控制頁始終保持空白。每組仍要有獨立票據、唯一邏輯名稱與證據目錄。記錄控制瀏覽器名稱及各組對照，不可將邏輯名稱直接當成 CLI 名稱操作。

```js
const rows = await withBrowserContexts({ openBrowser, viewport }, pool =>
  runUiStrategies({
    scenarios, profiles, lifecycle, preopen: false,
    async prepare(group) {
      const host = await prepareGroup(group);
      return { ...host, openBlank: name => {
        if (name !== host.sessionName) throw Error('工作階段不符');
        return pool.open(group, host.preparation, n => host.openBlank(n));
      }};
    },
  })
);
```

openBrowser 用 [openResidentSession](ui-batch.md) 建立新的具名隔離 Chrome，名稱須與所有組別不同。viewport 提供 width、height，裝置比例固定 1，停用 Service Worker 與下載。Context 不繼承控制頁路由、權限或其他設定，須由 connect 在首次命令內確認空白、安裝本組路由及核實服務。只接受可信且經核准的固定 run-code 函式，禁止動態外部程式。控制程序與受測網站須可信，BrowserContext 不能提供程序層安全邊界。

只允許同輪、同來源、同版本、同租戶、同隔離槽的匿名 read、navigate、draft、loginView。後兩者禁止真實登入、輸入機密或送出。涉及實際登入、表單送出、寫入、切換角色、跨範圍或未核准類型時先回收常駐程序，剩餘工作使用 v5.27 獨立瀏覽器。嚴禁多組並行借用或搭配預開。每次借用可由 mode 識別 context 或 standalone。

首次在空白頁建立 Context 並驗證能力。建立失敗只有在原程序確認關閉後才回退。控制程序本身啟動失敗、清理失敗、已放行的操作或回執異常都中止，禁止回放。後續組第一次命令內才建立新 Context，故建立成本記在首次命令。每次命令核對借用識別與唯一頁面，關閉時等待 Context 消失。每輪計時必須含最終控制瀏覽器關閉。不可沿用上輪 Context、Cookie 或 storageState。

### 隔離控制頁的命令管線

v5.33 可在 withBrowserContexts 的 openBrowser 回呼呼叫 `openResidentSession(original, { cliPath, cwd, configPath, contextPipeline: true })`。僅供已核准的匿名本機測試，且控制頁須全程空白。不得用於情境本身所在的頁面、登入、寫入、既有工作階段或獨立回退瀏覽器。原設定有自訂 settle 或環境另指定等待時不得啟用。

鎖定版本的 CLI 預設在每次 run-code 完成後等待控制頁 500 毫秒。管線只在本次專屬子程序設定 PLAYWRIGHT_MCP_TIMEOUT_SETTLE 為 0。情境操作在另一個 Context，須自行明確等候導覽、可見元素與業務狀態，逐案核對身分、遮罩、還原與回執。若依賴固定等待或未核實操作完成，應保持原設定。

管線循序傳遞識別碼與 CLI 原始 JSON，宿主只接收當次回執。命令失敗不可重送。session.metrics 的 runCodeCount 僅計成功的 run-code。roundTripMs 包含工作端 cliMs、宿主外層核對解析 parseMs、工作端其他處理與 ipcMs。ipcMs 由往返扣除工作端時間及解析時間估算，含排程，不能當成純網路時間。這些累計毫秒數不含 open 與 close，亦不記載命令、頁面或回執原文。

### 逐案合併核對與取證

v5.32 的匿名共用組可於宿主設定 `evidence.combine: true`。重載組僅在該段不含點擊時把斷言及截圖放入同一條命令，回執按原順序逐步核對。含點擊時仍分開執行。重載回執及換案檢查照舊。局部重設組保留單案獨立命令及還原指紋。合併後若超出命令長度限制，請事前拆段或關閉選項，執行失敗不可重播。

專屬組僅限匿名 draft、loginView、navigate。原 verify 的末次頁面核對若完全等同於固定終點 URL、單頁、可見標題與無登入標記，可在宿主另提供 `finalEvidence: { root, visible, absent, options, verifyHost }`。visible 與 absent 指定終點的 CSS，options 依情境 ID 回傳取證設定。此時操作回呼自行核對業務斷言，只回傳 `{ passed: true }`。執行器保留操作前 verify，改由最後取證命令在截圖前後檢查頁面，宿主 verifyHost 在命令前與發布前核對實際服務及身分。它須能在 Context 已關閉後執行。有額外核對要求時沿用原流程。登入、寫入及角色切換不得使用此選項。

選用時 evidence.timing 記錄毫秒數。prepareMs 是設定、暫存與前置核對，commandMs 包含往返和同命令的操作、還原或關閉，publishMs 是回執與檔案核對至發布。shotMs 為遮罩截圖呼叫，checkMs 為截圖前後頁面檢查與遮罩準備，兩者已在 commandMs 內。比較兩版請固定相同工作範圍，不將合併命令時間全算為截圖。取證回執的隨機識別、步驟或宿主核對不符，一律中止且不發布該案。

### 首案準備與 CLI 預熱

v5.31 可在已核准的匿名流程以選用參數並行啟動。宿主須先確認本輪範圍、唯一控制名稱、可信設定和瀏覽器類型。openBrowser 只開啟全新隔離的空白控制頁，啟動失敗需自行收尾。prepareFirst 獨立核對版本、建置產物與本機服務，失敗要拋錯，回傳值僅供宿主使用。兩者都要有期限，不得相互等待或操作情境頁面。

```js
await withBrowserContexts({ openBrowser, viewport, combineClose: true, prepareFirst },
  async (pool, verified, timing) => {
    recordWarmup(timing);
    return runVerifiedGroups(pool, verified);
  });
```

兩邊皆成功才會呼叫宿主。每組仍須核對票據、範圍與 Context 能力，不能略過首案檢查。準備失敗時等候控制端就緒後回收，預熱失敗中止，禁止重送。未傳 prepareFirst 時維持首次借用才開啟。timing 的 openMs 與 prepareMs 分別記錄控制頁啟動與準備耗時，overlapMs 是重疊時間，waitMs 是準備完成後等待控制頁的時間，單位皆為毫秒。首組 lifecycle.openMs 不含提前預熱時間，整輪應從預熱前計到最終關閉。

### 合併最後命令與預建空白 Context

v5.29 可明確指定 `withBrowserContexts({openBrowser,viewport,combineClose:true},use)`。保留前述核准條件與 `preopen:false`。已確認下一組也適用同範圍的匿名模式時，呼叫 `pool.open(group,ticket,fallback,true)`。第四參數只准備一個未綁定的空白頁，不得載入下一組資料、送出請求或代簽票據。最後一組省略第四參數。借用時仍會核對票據與範圍，收到 prepared 為 true 的執行端會在首次命令前再次驗證空白頁與 Cookie。

啟用後 Context 執行端另提供 `finish('run-code', source)`。它在同一條命令內完成最後操作、驗證並關閉本組 Context、按需建立下一個空白 Context，再回傳操作結果。每次借用最多一次，完成後仍須依約呼叫 close 釋放借用權。若宿主包裝 session，須一併轉送 finish。local 與 reload 最後一段自動整併取證，限 verifyHost 只核實宿主資訊且不需再操作已關閉頁面。專屬組可在 verify 的最後一個命令使用下列方式。

```js
async function verify(session, { final = false } = {}) {
  const reply = final && session.finish
    ? await session.finish('run-code', approvedCheck)
    : await session.run('run-code', approvedCheck);
  return verifyReceipt(reply);
}
```

只有確認上一組已關閉、預建失敗且沒有殘留 Context 才會先回收程序，後續改用獨立工作階段。其他操作或回執異常中止且不回放。若宿主不使用 finish，沿用逐次關閉。計時時 finish 包含釋放及預建成本，closeMs 不能單獨表示實際關閉耗時。總耗時須涵蓋最終控制瀏覽器回收。

### 獨立瀏覽器預開

預設循序執行。需要觀察耗時時傳入可寫入的空陣列 lifecycle。只有已核准相鄰工作可獨立準備、資源允許兩個具名瀏覽器同時存在，且宿主可保證前案結束前完全不接觸受測服務時，才可指定 preopen 為 true。

```js
const lifecycle = [];
const receipts = await runUiStrategies({ scenarios, profiles, prepare, lifecycle, preopen: true });
```

僅同來源、版本、租戶及隔離槽的相鄰匿名組可預開。前組 connect 成功後，下一組可先 prepare、取得專屬票據並 openBlank。這兩個回呼須可並行、限時並自行清理建立失敗的資源。只能建立獨立設定的全新具名 about:blank，不能提前取得業務資料、還原登入或送請求。每組 session 只透過 name、run、close 操作。不得依賴包裝前的物件身分。前組關閉成功後才會執行下一組 ready 和 connect。仍需核對本組就緒與代理回執。前組失敗會等待預開組清理，附加錯誤見 preopenError。依賴前案、無法隔離或資源不足時關閉預開。

每組記錄 groupId、strategy、openMs（建立空白工作階段）、waitMs（ready 等前組放行）、readyMs（宿主就緒核對）、connectMs（導覽）、verifyMs（宿主核對）、commands 與 commandMs（run 次數與累積時間）、closeMs（關閉）及 closed（確認關閉）。單位為毫秒，零也可能表示未執行。命令時間可包含在導覽、核對中，預開可能與前組操作重疊，不能相加推算總耗時。整輪須另用單調時鐘量測。回執等待、宿主準備及取證寫檔未單獨計時。
