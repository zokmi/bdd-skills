# 主代理提供的觀察

`--dir` 指向 [parallel-plan](parallel-bdd-contract.md) 批次輸出的根目錄。按 `groups/<目錄>/coordination/attempt-<正整數>/assignment.json` 取每組最大 attempt，同層找 result.json。讀根目錄 approved-plan.json，缺少時沿用派工綁定的絕對路徑。請只使用可信的本機專案與派工檔。

用完整 status 的 SHA-256 核對獨立審核原件。原負責者確認後主代理才在根目錄寫 run-state.json。範例須換實值，時間帶時區，取最早失效期限。勿填憑證、個資或以查詢代審核。

```json
{
  "contractVersion": 1,
  "runId": "orders-R1",
  "approvedPlanSha256": "<審核通過清單的 SHA-256>",
  "review": "PASS",
  "observedAt": "2026-12-13T10:00:00+08:00",
  "validUntil": "2026-12-13T10:05:00+08:00",
  "groups": [{
    "groupId": "product",
    "attempt": 1,
    "assignmentSha256": "<派工原件的 SHA-256>",
    "activity": "idle",
    "stageReady": true,
    "authorized": true,
    "role": "buyer",
    "serviceVersion": "build-42",
    "readyResources": ["api", "product-P"],
    "preconditionsVerified": true
  }]
}
```

- 每組一筆。idle 限尚未開始且可派的 attempt。running 表示執行中。已完成填 completed 及 resultSha256，另有實際釋放證據才填 released 為 true。失聯或進度不明省略該組。每次狀態變動重核整份快照，勿延長舊觀察。
- stageReady 代表核准順序與適用的階段回寫都已放行。authorized 代表[實際環境與操作授權](environment-confirmation.md)已核實，不能擴大權限。role 和 serviceVersion 對應派工實值，不適用填 null。匿名角色明列 none。
- readyResources 只列已核實的資源 ID，須涵蓋該組全部資源。共用者沿用相同 ID 與 owner。preconditionsVerified 代表首案的租戶、角色、可見性、測資狀態及實際路由均已核實。服務就緒與設定回執須區分。未核實不得填 true。
- 快照為可信主代理的限時觀察，工具不驗證簽署人或即時探測。開始前仍須由唯一派工者重查目標及占用。兩個客戶端同時查詢可能取得相同建議。

已完成觀察若明列角色、服務版本、授權、階段或前置，須與實測派工相符。明確矛盾時保留證據但暫不放行依賴組，核對原件後再更新觀察。

瀏覽器資源一律獨占，工作階段名稱去除頭尾空白後比對。派工資源 ID 不可有頭尾空白，owner 必須有實值。

獨占寫入的 data 資源 ID 必須列入 dataScope。遇到 data-scope 時先核對授權與派工，不可自行擴大範圍。

並行前核對[共用登記](run-registry.md)。記錄耗時須在 claim 前補[前置時刻](run-clock.md)。
