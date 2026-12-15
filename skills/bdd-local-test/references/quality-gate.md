# 品質閘門

交[審核結果](review-result.md)及[失敗明細](review-failure.md)。

已指定 BDD 驗收才選測。純 develop 合併在整合候選跑[全單元測試或編譯](develop-merge.md)。PR 或版本差異本身也不觸發 BDD。

## 選測範圍

先跑專案靜態檢查，審同一份 diff 的錯誤路徑、權限、資料完整性、依賴與回歸。報告記 findings、嚴重度、檔案行號與風險依據。確認工作區未漂移再產出。

- **同單回饋派工**依[本批選測](quality-gate-batch.md)直接以 `--issue`、`--run-id`、`--output` 保存候選選測檔，交路徑與雜湊。有工程斷言時讀[工程檢查](quality-gate-engineering.md)。
- **整單或無單號**依[整單與模組](quality-gate-issue.md)選測。檢視計畫用下式，預覽寫到 Git 已忽略目錄或工作區外的新檔，依回執[選讀缺口或受派項目](quality-plan-preview.md)。

```sh
node "<skill 目錄>/scripts/bdd.mjs" quality-plan --repo <工作區> --base <基準> --review-risk MEDIUM --review-reason "<局部影響依據>" --static-passed --impact-complete --preview-output "<新預覽檔>" --brief
```

上例假設局部影響已界定。只有靜態檢查通過才加 `--static-passed`。查完模組依賴、共用程式、route、endpoint、資料表讀寫、已知失敗與工程路徑才加 `--impact-complete`。外溢或相依未確認先列 BLOCKED，範圍外必要回歸記入報告。

- LOW 須確認行為不變。FAST 限純文件白名單，記略過理由。
- MEDIUM 適用局部異動，如收據小數格式。TARGETED 補受影響 P0、各類必測項與必要回歸。[選取判準](scenario-priority.md)
- 授權、Schema、交易、資料完整性、核心依賴、安全、扣款或結算行為改變時，依系統性風險選 HIGH 並說明。PR 候選、Release、明確全套／全模組傳 `--full`。FULL 加列各類技術驗證。

## 派工、證據與結果

核對候選版本與工作區，以 Feature 雜湊及情境行號追溯，展開 Background、Outline 與範例列。對 `requiresFullFeature` 逐檔讀全文，用 `unindexedScenarios` 的行號／編號與映射計畫的 `incompleteFeatures` 找缺口。固定各項操作、斷言、清理、證據與隔離條件後依同一計畫派工。

同輪可共用已確認的服務、API 連線、唯讀初始化、解析結果及同版步驟。批次仍逐項斷言，遵守資料庫授權與並行資源契約。UI 用 Playwright CLI、locator、條件等待、隔離 Context 及核准截圖。即時 UI／API／DB、HIGH 與 FULL 需當輪證據，Git 比對供追溯。

待執行計畫為 `PENDING`。報告用 PASSED、FAILED、SKIPPED、BLOCKED、TIMEOUT。必要情境未完成或缺證據，閘門不通過。每輪記 diff、風險與 findings、選入／略過理由、逐項狀態與證據、耗時、各工具呼叫數、Token（未知須註明）、剩餘風險及合併建議。維護插件批次操作時依[同集基準與 Hook 驗證](quality-gate-benchmark.md)計算效率，另列縮減選測比例。
