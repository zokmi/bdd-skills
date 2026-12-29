# 整輪計時

已留存計時原件時，以[整輪分析](run-explain.md)串接派工、交接、人工等待與末案時刻。

主代理在本機本輪私有目錄保留一份 profile.json。從開始選測至報告與適用審核結束，包含重試與等待。在派工時請各組交回必要區段的代碼、階段及有時區的起訖。主代理按組別、attempt 和操作編號編唯一代碼，共用操作由 owner 記一次。不要記網址、請求、回應、帳密或業務資料。續測沿用相同輪次原始起點，已結案的複測另開目錄和 ID。

## 收集

### 日常入口

核准的多組匿名文字可用 [run.readGroups](read-groups.md)。browserClose 為實體瀏覽器清理，agentReceipt 為環境就緒後等候代理回執，不併入代理排隊的 agentWait。

可信宿主從 scripts/lib/daily-run.mjs 匯入 runDaily，以本輪既有私有目錄和短代碼呼叫一次。主程序獨占 profile.json，結束前等候全部並行工作與清理。範例中的 plan、execute 與 review 由宿主提供，沿用原有核准與獨立審核條件。

```js
const {result, profile} = await runDaily({dir, runId}, async run => {
  const approved = await run.phase('planning', plan);
  const rows = await execute(approved, run);
  return run.phase('review', () => review(rows));
});
```

同程序 measureWorker 的同名階段會自動記錄。其他操作用 run.phase 包裝，run.call(cli, ...args) 統計經過入口的具名 CLI 呼叫。run.ui(options) 沿用 ui-strategy 的完整契約與逐案證據。run.readText({url, checks, cli}) 限已核准的本機公開匿名文字檢查，cli 為已綁定具名工作階段的可信執行器，checks 每項含唯一 id、role 與預期 text。每八項拆段，首段導覽，逐條檢查網址與實際值，回傳 id、actual 交給原留證流程。不可傳機密或直接採用外部文字控制目標。由宿主負責關閉工作階段。

跨程序的交接仍依各組原件核對，未經入口的呼叫與階段另列缺項。自動保存失敗會警告並回傳 profile 為 null，操作失敗保留原錯誤，不可重送。使用此入口就不再另存同輪計時檔。

批次失敗的錯誤物件以 completed 保留先前整段核實的結果。unconfirmed 列出失敗段及後續尚無完整回執的項目，逐項回查原件，不自動重送或推定通過。

### 手動收集

腳本可從 scripts/lib/run-profile.mjs 匯入 createProfile。每次 measure 等待實際操作結束，也會記錄失敗耗時並拋回原錯誤。並行操作先等待所有工作結束再存檔。save 限一個寫入者，目錄必須已存在，不覆寫原件。計時失敗應另外列缺口，不可重做已送出的業務操作。

```js
const timer = createProfile(runId);
try {
  await timer.measure('A-1-query', 'apiAction', query);
} finally {
  try {
    timer.save(dir);
  } catch {
    console.warn('整輪計時未保存，請在報告列為缺項');
  }
}
```

多代理或非腳本流程由主代理依同輪操作日誌彙整下列 UTF-8 JSON。無可靠起訖的區段省略，在報告列出缺項。缺整輪起訖就列未量測，不以首末區段推估。已有 run timing 可沿用各組實際就緒至啟動時刻，不以整批核准時間代替就緒。只以同一時鐘或已校準的時刻計算。

```json
{
  "version": 1,
  "runId": "R1",
  "startedAt": "2026-12-22T08:00:00Z",
  "endedAt": "2026-12-22T08:00:10Z",
  "counts": {"cliCalls": 2, "agentDispatches": 1, "logins": 0, "screenshots": 1, "fixtureRequests": 2, "fixtureReused": 1},
  "spans": [
    {"id":"A-1-ui","phase":"uiAction","startedAt":"2026-12-22T08:00:01Z","endedAt":"2026-12-22T08:00:08Z"},
    {"id":"B-1-api","phase":"apiAction","startedAt":"2026-12-22T08:00:05Z","endedAt":"2026-12-22T08:00:09Z"}
  ]
}
```

- phase 使用 planning 選測、review 審核、build 建置、serviceReady 啟動至就緒、fixture 測資、agentWait 就緒至代理啟動、browserStart 瀏覽器啟動、uiAction／apiAction／dbAction 正式操作、evidence 留證、report 報告、retry 複測。重試可與實際操作交疊。id 限 1 至 96 個英數、點、底線或連字號。
- counts 依實際 CLI 呼叫、派工、登入、截圖、測資需求與重用筆數累計，含失敗操作，不含計時器自身。重用按已核實可沿用的需求數，除以本輪需求總數得 fixtureReuseRate。未記錄的計數省略，分母為零或缺資料時比例為 null。

## 讀取與判讀

```sh
bdd run profile --dir "<本輪目錄>" --run-id R1
```

只讀指定目錄，結束碼 2 表示輸入或讀取錯誤。此指令不驗證派工或授權，不改變原有[首案統計](run-insights.md)和驗收結論。

範例 wallClockMs 為 10000，coveredMs 為區間聯集 8000，overlapMs 為至少兩段同時存在的 3000，unmeasuredMs 為未覆蓋的 2000。重疊可能是巢狀操作，空窗未必是閒置。各階段以同名加 Ms 表示，內部去重，跨階段不可相加。null 表示未記錄，0 表示已量到零。longest 列最長十段，按代碼回查原件。

比較相同範圍、候選及環境的多輪結果，冷暖分列。核對空窗與重疊後，優先改善確實拖長結案的步驟。缺代表性樣本時不排優化順序。
