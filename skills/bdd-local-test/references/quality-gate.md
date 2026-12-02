# 品質閘門

本節用於已指定的 BDD 驗收。僅合併 develop 時直接在整合候選執行[全單元測試或編譯](develop-merge.md)，不以合併、PR 或版本差異自動啟動 BDD 選測。

每組相關變更完成後先執行專案靜態檢查，再閱讀同一份 Diff，檢查錯誤路徑、權限、資料完整性、依賴和回歸。將 findings、嚴重度、檔案行號及風險依據寫入本輪報告。確認工作區沒有漂移後，傳入已核對的基準及 Review 結論。

```sh
node "<skill 目錄>/scripts/bdd.mjs" quality-plan --repo <工作區> --base <基準> --review-risk MEDIUM --review-reason "<依據>" --static-passed --impact-complete
```

逐情境審查大型計畫時可加 `--compact`。用 `--preview-output <新檔> --brief` 取得狀態與數量，再依需要查詢明細。審核者用 `--section requires-full-feature` 取得須讀全文的路徑。[選測預覽查詢](quality-plan-preview.md)

- 只有靜態檢查通過才傳入 `--static-passed`。PR 候選、Release 或明確要求全套／全模組驗證時傳入 `--full`。
- LOW 須確認執行行為不變。第一版只有純文件白名單可走 FAST。MEDIUM 為可界定的局部行為異動。實際改變認證授權、Schema、交易、資料完整性、核心依賴、安全或付款結算時，依系統性風險選 HIGH 並記錄依據。例如調整收據顯示的小數位可只驗證格式與直接使用者；若變更實際扣款金額或結算規則，應提升為 HIGH。本批與哪些情境相依尚未核對時，先以 BLOCKED 補齊映射。
- 核對模組依賴、共用程式、route、endpoint、資料表讀寫及已知失敗紀錄。確認已涵蓋所有受影響的業務模組，以及本批工程檢查所對應的路徑，再傳入 `--impact-complete`。如有外溢、映射缺漏或不確定，省略該參數。明確要求範圍以外的必要回歸須列在報告。

## 選測範圍

- 單號預設採[本次回饋批次](quality-gate-batch.md)。本批有工程檢查時，加讀[工程檢查](quality-gate-engineering.md)。
- 明確要求整單驗收或未指定單號時，依[整單與模組選測](quality-gate-issue.md)決定情境。

## 派工、證據與結果

- 計畫的 Feature 雜湊與 Scenario 行號供追溯。派工前核對候選版本及工作區、展開 Background、Outline 和範例列，固定操作、斷言、清理、證據及隔離條件。一次解析並以同一份計畫執行。索引無法完整列舉的檔案會標出 `requiresFullFeature`，例如情境編號後的標題無法辨認時，`unindexedScenarios` 列出行號與編號。映射計畫在 `incompleteFeatures` 列出這些檔案。執行者須核對全文，把索引未能列出的情境與斷言補入派工清單。
- 按 [情境等級與必測範圍](scenario-priority.md) 核對腳本候選清單。TARGETED 補入受影響的 P0、各變更類型必測項及必要回歸。FULL 加列各變更類型所需的技術驗證。
- `PENDING` 是計畫狀態。完成報告使用 PASSED、FAILED、SKIPPED、BLOCKED、TIMEOUT。必要情境缺證據或未完成時閘門不通過。FAST 略過記錄理由。
- 同輪共用已確認的服務、API 連線及唯讀初始化。UI 採 locator 與條件等待，保持 Context 狀態隔離並依證據要求取圖。批次唯讀驗證仍保留逐項斷言。遵守既有資料庫授權與並行資源契約。
- 同輪可重用解析結果及版本一致的步驟。Git 比對結果只供追溯。即時 UI、API、DB 及 HIGH 或 FULL 需要當輪證據。
- 每輪記錄 Diff 摘要、風險與 findings、選取和略過理由、各情境狀態與證據、耗時、各工具呼叫數及 Token。資料不可取得時記為未知。分開呈現同集執行效率與選擇縮減比例，記錄剩餘風險及合併建議。

維護插件的批次操作指引時，依[同集基準與 Claude Code Hook 驗證](quality-gate-benchmark.md)核對效能與斷言。
