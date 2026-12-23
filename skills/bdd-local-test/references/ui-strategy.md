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

### 獨立瀏覽器預開

預設循序執行。需要觀察耗時時傳入可寫入的空陣列 lifecycle。只有已核准相鄰工作可獨立準備、資源允許兩個具名瀏覽器同時存在，且宿主可保證前案結束前完全不接觸受測服務時，才可指定 preopen 為 true。

```js
const lifecycle = [];
const receipts = await runUiStrategies({ scenarios, profiles, prepare, lifecycle, preopen: true });
```

僅同來源、版本、租戶及隔離槽的相鄰匿名組可預開。前組 connect 成功後，下一組可先 prepare、取得專屬票據並 openBlank。這兩個回呼須可並行、限時並自行清理建立失敗的資源。只能建立獨立設定的全新具名 about:blank，不能提前取得業務資料、還原登入或送請求。每組 session 只透過 name、run、close 操作。不得依賴包裝前的物件身分。前組關閉成功後才會執行下一組 ready 和 connect。仍需核對本組就緒與代理回執。前組失敗會等待預開組清理，附加錯誤見 preopenError。依賴前案、無法隔離或資源不足時關閉預開。

每組記錄 groupId、strategy、openMs（建立空白工作階段）、waitMs（ready 等前組放行）、readyMs（宿主就緒核對）、connectMs（導覽）、verifyMs（宿主核對）、commands 與 commandMs（run 次數與累積時間）、closeMs（關閉）及 closed（確認關閉）。單位為毫秒，零也可能表示未執行。命令時間可包含在導覽、核對中，預開可能與前組操作重疊，不能相加推算總耗時。整輪須另用單調時鐘量測。回執等待、宿主準備及取證寫檔未單獨計時。
