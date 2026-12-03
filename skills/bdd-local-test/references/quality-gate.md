# 品質閘門

已指定 BDD 驗收時使用。僅合併 develop 直接在整合候選跑[全單元測試或編譯](develop-merge.md)；合併、PR 或版本差異本身不觸發 BDD。

每組相關變更先跑專案靜態檢查，再審同一份 diff 的錯誤路徑、權限、資料完整性、依賴與回歸。在本輪報告記 findings、嚴重度、檔案行號及風險依據。確認工作區未漂移後產生計畫。

```sh
node "<skill 目錄>/scripts/bdd.mjs" quality-plan --repo <工作區> --base <基準> --review-risk MEDIUM --review-reason "<依據>" --static-passed --impact-complete
```

- `--static-passed` 僅限靜態檢查通過。`--impact-complete` 須查過模組依賴、共用程式、route、endpoint、資料表讀寫及已知失敗，涵蓋受影響模組與工程檢查路徑；有外溢或不確定就省略。範圍外必要回歸記入報告。
- LOW 須確認行為不變，FAST 限純文件白名單。MEDIUM 適用可界定的局部異動，例如收據小數格式。實際改變授權、Schema、交易、資料完整性、核心依賴、安全、扣款或結算時依系統性風險選 HIGH 並記依據。相依範圍未核對先列 BLOCKED。PR 候選、Release 或明確全套／全模組要求傳 `--full`。
- 逐情境閱讀用 `--compact`。抽查用 `--preview-output <新檔> --brief`，再用 `--section requires-full-feature` 取須讀全文的路徑。[選測預覽查詢](quality-plan-preview.md)

## 選測範圍

有單號預設按[本次回饋批次](quality-gate-batch.md)；有工程檢查再讀[工程檢查](quality-gate-engineering.md)。明確整單驗收或未指定單號依[整單與模組選測](quality-gate-issue.md)。

## 派工、證據與結果

- 以 Feature 雜湊與 Scenario 行號追溯。核對候選版本與工作區，展開 Background、Outline 和範例列；一次固定操作、斷言、清理、證據與隔離條件，依同一計畫派工。`requiresFullFeature` 須讀全文補足情境及斷言；標題無法辨認時，`unindexedScenarios` 列行號與編號，映射計畫的 `incompleteFeatures` 列檔案。
- 依[情境等級與必測範圍](scenario-priority.md)補足 TARGETED 的受影響 P0、各變更類型必測項與必要回歸；FULL 加列各類技術驗證。FAST 記略過理由。
- 計畫狀態 `PENDING`。報告用 PASSED、FAILED、SKIPPED、BLOCKED、TIMEOUT。必要情境未完成或缺證據，閘門不通過。
- 同輪可共用已確認的服務、API 連線、唯讀初始化、解析結果及版本一致的步驟。批次仍逐項斷言，遵守資料庫授權與並行資源契約。UI 用 locator、條件等待、隔離 Context 與核准截圖。Git 比對供追溯，即時 UI／API／DB、HIGH 與 FULL 都需當輪證據。
- 每輪記 diff、風險與 findings、選取及略過理由、各情境狀態與證據、耗時、各工具呼叫數及 Token（未知就標明）、剩餘風險與合併建議。同集效率與縮減選測比例分開計。

維護插件批次操作時依[同集基準與 Claude Code Hook 驗證](quality-gate-benchmark.md)核對效能與斷言。
