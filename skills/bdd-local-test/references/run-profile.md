# 整輪計時

主代理在本機本輪私有目錄保留一份 profile.json。從開始選測至報告與適用審核結束，包含重試與等待。在派工時請各組交回必要區段的代碼、階段及有時區的起訖。主代理按組別、attempt 和操作編號編唯一代碼，共用操作由 owner 記一次。不要記網址、請求、回應、帳密或業務資料。續測沿用相同輪次原始起點，已結案的複測另開目錄和 ID。

## 收集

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
node "<skill>/scripts/bdd.mjs" run profile --dir "<本輪目錄>" --run-id R1
```

只讀指定目錄，結束碼 2 表示輸入或讀取錯誤。此指令不驗證派工或授權，不改變原有[首案統計](run-insights.md)和驗收結論。

範例 wallClockMs 為 10000，coveredMs 為區間聯集 8000，overlapMs 為至少兩段同時存在的 3000，unmeasuredMs 為未覆蓋的 2000。重疊可能是巢狀操作，空窗未必是閒置。各階段以同名加 Ms 表示，內部去重，跨階段不可相加。null 表示未記錄，0 表示已量到零。longest 列最長十段，按代碼回查原件。

比較相同範圍、候選及環境的多輪結果，冷暖分列。核對空窗與重疊後，優先改善確實拖長結案的步驟。缺代表性樣本時不排優化順序。
