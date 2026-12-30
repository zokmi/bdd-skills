# 比較兩個版本的實測耗時

主控用已安裝的全域 CLI 執行唯讀比較。量測程式與審核者負責原始時間、受測版本、證據真實性及可比性。此命令只分析清單與指定的本機原件，無須啟動受測服務。

```sh
bdd run benchmark --file benchmark.json
```

標準輸出是一份 JSON。結束碼 0 表示六格數值均達建議門檻，1 表示樣本不完整或門檻未達，2 表示參數、輸入或工程原件無效。即使結束碼為 0 仍須獨立驗收。回執的 inputSha256 可用於核對本次清單。

## 正式量測

以下用一筆合成樣本示範格式。請以實際量測值及 SHA-256 取代示意值。保留清單和原始回執，失敗及阻塞也列入。無法量測的數值必須填 null。

```json
{
  "version": 1,
  "baseline": { "version": "6.0.0", "skillsSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
  "candidate": { "version": "6.0.0", "skillsSha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
  "samples": [
    {
      "runId": "R1",
      "workload": "api",
      "mode": "cold",
      "skillsSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "startedAt": "2026-01-01T00:00:00.000Z",
      "conditionsSha256": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
      "coverageSha256": "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
      "evidenceSha256": "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
      "status": "passed",
      "totalMs": 10000,
      "firstMs": 3200,
      "humanWaitMs": 1000,
      "cliCalls": 5,
      "agentDispatches": 2
    }
  ]
}
```

- 各版本填插件版號與程式指紋。M4 改以 v6.0.0 當基準。開發版可能沿用相同版號，必須以不同的 skillsSha256 識別。在同一台主機對 skills 目錄下所有一般檔案的相對路徑用 / 分隔，依字元碼排序，逐檔將原始位元組的小寫 SHA-256、兩個空白、相對路徑及 LF 組成 UTF-8 清單，再取 SHA-256。
- workload 使用 api（小型 API 複測）、ui（登入及取證）或 shared（跨組共用測資）。mode 使用 cold（無可用服務與產物）或 warm（已確認可重用的服務與版本）。每格兩版按 startedAt 交替、互不重疊且相同輪數，每版至少 20 輪。
- 每格固定比較條件。conditionsSha256 對已核定的同機、業務候選、初始資料、服務狀態、代理名額及量測起訖定義取雜湊。coverageSha256 對相同情境、斷言與必要證據清單取雜湊。evidenceSha256 對每輪獨立結果與原件索引取雜湊。上述三項由量測端提供，命令檢查格式、相等性和重複取樣，無法憑雜湊證明上游原件完整或實際條件一致。
- status 使用 passed、failed、blocked 或 not-run。totalMs 為從選測開始至交付的外部時間，包含人工等待。firstMs 為核准至首案，可核對 bdd run explain 的 intervals.approvalToFirstMs。humanWaitMs 為人工等待區間聯集。cliCalls 與 agentDispatches 含主控及工作端，均為非負整數。只知道部分時間或呼叫次數時保留 null。
- cells 逐格列出原始狀態計數、各指標已測及缺測筆數和還差幾輪。P50、P95 取排序後第 ceil(樣本數 × 百分位) 筆。含實際量到的失敗及阻塞。若缺值、失敗、阻塞、未跑、條件不一致或配對不足，該格為 incomplete，差異留空。缺測優先於未達標，須逐格查看。
- deltaPercent 為開發版相對基準的百分比變動，負數表示降低。整輪 P50 至少降低 20%，暖啟動首案 P50 至少降低 30%，冷啟動整輪 P95 上升不得超過 5%。門檻用原始整數判斷。met 與 missed 僅指效能指標。

## DailyTask 工程觀察

同一清單可附 pilots 陣列。只觀察兩個版本時令 samples 為空陣列，仍要填兩版指紋。每項填 runId 與 folder，例如 {"runId":"R1","folder":"baseline/new2a"}。限清單目錄下的一層或兩層實體目錄，名稱只用英數、底線及連字號。清單及每份原件上限各為 8 MiB。

使用既有工程量測目錄中的 meta.json、wall.json、approved-plan.json、execute.json、explain.json、close-save.json 與 RUN-REPORT.md。核對輪次、受測版本、計畫、逐筆 API 建立及讀回、兩項 UI 結果、結案回執及草稿雜湊。原件另交獨立審核。每版按是否重用瀏覽器各限一筆，兩版必須有相同的建置、測試服務、載入及登入次數。

throughGroupMs 從初始化至單組完成，throughDraftMs 至整輪草稿保存。差異取後者。未計入前置選測與送審等待，不能用於推算正式冷暖門檻。工程結果單列於 pilots，無法抵銷任何正式缺測。
