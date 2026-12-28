---
name: bdd-scenario-audit
description: 唯讀檢核 BDD／Gherkin／Feature 文件的業務邏輯與 UI 流程覆蓋、斷言、標籤及模組規範。適用既有文件盤點或情境變更後的獨立複審。
---

# BDD 情境合規檢查

依[設計覆蓋檢查](../bdd-local-test/references/design-check.md)交接情境缺口與待測 ID。

交[審核結果](../bdd-local-test/references/review-result.md)及[失敗明細](../bdd-local-test/references/review-failure.md)。

已受派的獨立審核者直接依[審核清單](references/reviewer.md)執行 lint，逐項核對業務與 UI 承諾的斷言。主代理負責以下交接與修正。

1. 既有文件稽核，或一組 Feature 新增、修改、刪除、改名、整併及影響歸屬／規則的 `MODULE.md` 變更完成時，派未參與撰寫的唯讀子代理。外部編輯在代理下次接續異動時補審。
2. 提供 repo、範圍、需求來源或缺件、候選版本與審核清單。盤點可用當前版；變更審查附基準、已暫存／未暫存差異、未追蹤的新 Feature、刪改前位置及同功能相關檔。
3. 合格的獨立情境審核者可合併派工，分別記錄兩項結論。僅在候選內容、需求、範圍及規則相同時沿用結果。無獨立審核者時記 `待確認／阻塞` 及原因。
4. 依授權修正後，由獨立審核者對新候選重跑 lint 並複審原發現。補標只結清缺標，漏驗須補斷言，缺件須取得依據。仍有必修或待確認時保留材料並暫停實測。結論記入本輪報告〈情境審核〉或對話，另存報告依使用者要求。
