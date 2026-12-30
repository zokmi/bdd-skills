# 解讀本輪耗時

跨版本冷暖量測與缺測檢查請用 [bdd run benchmark](run-benchmark.md)。單輪 explain 只能解釋本輪已有原件的區間。

```sh
bdd run explain --dir "<本輪目錄>" --run-id R1
```

主代理在同一份本輪私有目錄查詢，使用 1 至 96 個英數、點、連字號或底線作為輪次代碼。可只放 [profile.json](run-profile.md)，也可只查[派工與等待](run-insights.md)或[交接計時](run-handoff.md)。若有核准計畫、分組目錄或 run-state.json，會先依 [run status](run-query.md) 核對候選與派工。所有時刻須使用同一時鐘或已校準的時鐘。查詢不會建立派工、補登事件或重送操作。

## 查回原件

- `schemaVersion` 為 1。核對 `runId`、`approvedPlanSha256` 與 `sources`。沒有可核對的計畫時摘要為 `null`。計時紀錄本身不能證明版本、授權或驗收結果。
- `missingSources` 列缺少的來源，`missingIntervals` 列無法計算的時間差，`reasons` 和 `next` 提示核對方向。狀態 `partial` 仍可使用有根據的觀測。`measured` 只表示主要區間可計算且未發現阻塞或交接缺口，仍須查看各計數的缺值。
- `profile` 沿用整輪區段聯集。查 `counts.cliCalls`、`fixtureReuseRate`、`retryCount` 和 `retryMs`。每筆 retry 算一次，重疊的重試時間只算一次。沒有 retry 紀錄時次數與時間均為 `null`。`unmeasuredIntervals` 和 `unmeasuredRate` 只看 profile.json 區段未覆蓋的時段與占比。整輪為零毫秒時比例為 `null`。其他來源的時間可能重疊，勿相加或將空窗視為閒置。
- `timing.attempts` 按組別和 attempt 列就緒至首操作的 `waitMs`、最後必要前置 `lastPrerequisite` 及量測狀態。首案不明時查 `timing.firstGap`。若可能漏登更早操作，`timing.first` 只代表最早已知紀錄。無法以短代碼安全表示的識別值會省略為 `null`。
- `handoff.groups` 的 `source` 指向相對目錄，可回查 dispatch.json、事件及[批次送出與接收](handoff-batch.md)原件。按組別和 attempt 核對交接區間、失敗次數和 `gaps`。交接時刻不補入正式登記簿。
- `blockers` 列目前阻塞原因。已列入派工依賴的組別可查 `dependsOn`。請以登記簿和實際依賴核對原因，不能從目前阻塞或最長區段推論過去延誤的原因。

## 里程碑與人工等待

將選測開始至報告和適用審核完成的整輪起訖存入 profile.json。若有可回查的末案結束或人工等待時刻，可在相同目錄另存 UTF-8 的 milestones.json，限 64 KiB 普通檔案。只填已量到的欄位，時刻須含時區並落在本輪內。

```json
{
  "version": 1,
  "runId": "R1",
  "lastCaseAt": "2026-12-22T08:00:09Z",
  "humanWaits": [
    {"startedAt": "2026-12-22T08:00:01Z", "endedAt": "2026-12-22T08:00:02Z"}
  ]
}
```

`profile.humanWaitMs` 取人工等待區間聯集。已確認無等待才填空陣列。省略表示未量測。禁止以代理等待、審核或空窗推算人工等待。末案以最後一案實際結束為準，不能用最後一次工具呼叫或交接完成替代。

| intervals 欄位 | 起訖依據 |
| --- | --- |
| selectionToApprovalMs | profile.startedAt 至 timing.approvedAt |
| approvalToFirstMs | timing.firstMs，從核准至首案實際開始 |
| firstToLastMs | 已確認的首案開始至 lastCaseAt |
| lastToDeliveryMs | lastCaseAt 至 profile.endedAt |

以毫秒計，缺值為 `null`，實際量到零為 0。`clock-conflict` 表示跨來源時刻衝突，先核對原件與時鐘。結束碼 0 表示查詢成功，1 表示候選需重審，2 表示無可查原件、錯輪、輸入或讀取錯誤。勿為補齊計時而重新執行已送出的操作。
