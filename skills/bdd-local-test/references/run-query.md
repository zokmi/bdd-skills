# M1 本輪唯讀查詢

主代理在已核准的本機派工目錄查進度。未接入快照的舊輪依原件人工確認，不把 unknown 當作閒置。指令不建目錄、不派工、不啟動服務、不查寫業務資料，也不取得執行權。

```sh
node "<skill 目錄>/scripts/bdd.mjs" run status --dir "<派工根目錄>" --run-id "<本輪 ID>" --brief
node "<skill 目錄>/scripts/bdd.mjs" run next --dir "<派工根目錄>" --run-id "<本輪 ID>" --group "<組別>"
```

- `--dir` 指向 [parallel-plan](parallel-bdd-contract.md) 批次輸出的根目錄。按 `groups/<目錄>/coordination/attempt-<正整數>/assignment.json` 取每組最大 attempt，同層找 result.json。讀根目錄 approved-plan.json，缺少時沿用派工綁定的絕對路徑。請只使用可信的本機專案與派工檔。
- status 省略 `--brief` 可查各組原因、雜湊與結果計數。兩種查詢皆可加 `--group`，只篩選輸出，counts 仍統計全輪組數。next 依核准組別順序取一組的第一個情境，純工程組取第一個檢查。無可派項回 `next: null`。不越過整組 dependsOn，不推測組內執行游標。
- 結束碼 0 表示查詢完成，仍須看狀態。1 表示需重審或派工契約不符，2 表示輸入、檔案、身分或查詢一致性錯誤。任何一種都不能作為整輪通過證明。

## 主代理提供的觀察

先用完整 status 取得各檔 SHA-256，與獨立審核原件核對。只有原負責者確認現況才由主代理在本輪根目錄另存 run-state.json。下例各值須替換為本輪實值，時間帶時區，期限取所有觀察中最早失效時刻。勿抄用假雜湊、填入憑證、個資或把查詢輸出直接當審核。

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

## 接手處理

| status | 下一步 |
|---|---|
| ready | 依 item 核對首案再派工。若首案不需整組資源，應在送審前拆組。 |
| running | 向原 agent 追蹤，不重派。 |
| waiting | 依 reason 補授權、角色、服務版本、必要資源或前置。dependency 等 owner 組交付，resource-conflict 或 browser-conflict 等原組確認釋放。 |
| unknown | 找回派工原件或更新觀察。候選變動重新送審。舊版清單保留原件，禁止推定就緒。 |
| unverified / incomplete | 查結果、驗證紀錄與證據，再依[採納規則](parallel-summary.md)處理。部分通過不解除整組依賴。 |
| completed | 已通過該組結構檢查並核實完成。整輪仍需彙總及獨立審核。 |

跨客戶端接手用 `run resume --preview` 查看建議。需要取得執行權或處理 interrupted 時，依[M2 本機並行調度與續測](run-coordination.md)操作。

已完成觀察若明列角色、服務版本、授權、階段或前置，須與實測派工相符。明確矛盾時保留證據但暫不放行依賴組，核對原件後再更新觀察。

status --brief、主代理精簡摘要及無就緒項的 next 依序優先顯示待查寫入、中斷、其他缺口。同級依核准順序，仍有可執行組時 next 優先列該組。

`run next --brief` 保留 runId、核准雜湊、下一組 attempt、派工雜湊、首項類型與 ID，省略全輪計數和檔案路徑。無就緒項時查看 reason、action 與 group 的等待對象。需要原件路徑或接手編號時再查完整狀態。仍需核對原件與執行權。

瀏覽器資源一律獨占，工作階段名稱去除頭尾空白後比對。派工資源 ID 不可有頭尾空白，owner 必須有實值。

獨占寫入的 data 資源 ID 必須列入 dataScope。遇到 data-scope 時先核對授權與派工，不可自行擴大範圍。
