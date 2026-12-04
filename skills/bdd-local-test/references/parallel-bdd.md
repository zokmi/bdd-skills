# 子代理同時執行多組 BDD

主代理每輪依 `SKILL.md` 定驗證階段。實測一組也派子代理，兩組以上可獨立且有名額就並行。共享瀏覽器、同筆資料或服務有衝突的組序列執行，其餘照常並行。名額不足分批等待，無工具或禁用則停止實測、記具體阻塞。情境審核不計實測。

各組沿用已確認的環境、資料、權限與收尾範圍。資料寫入、issue 更新、整合依原授權，跨組依賴及再拆組名額由主代理統籌。

## 分組與派工

1. **選批次**　列階段、本批回饋或整單、來源註記／條號及核准情境。開發回饋限修正與必要回歸。純合併 develop 依[合併檢核](develop-merge.md)。按[實測順序](execution-order.md)先派核心異動與必要前置，並行與提前備料限當批。完成後才派下一批，若適用階段回寫須先取得線上回覆獨立審核 PASS，不適用記原因。
2. **分負責者**　按模組、依賴、資源衝突分組。同 repo 每個情境完整交一組，不同驗證手段列該情境的斷言。須重驗時記用途、另開 attempt 保存結果，彙總選定採用的 attempt。
3. **交契約**　從同一份[核准清單](parallel-bdd-contract.md#從核准清單產生派工)產生派工，派前核對整輪覆蓋，收尾依同一清單彙總。主代理的派工表記錄下列欄位。

| 欄位 | 每組必填 |
| --- | --- |
| 組別、範圍 | 唯一組別 ID、代理、原始需求、模組 .feature 路徑、情境 ID 與 changed／regression 分類。 |
| 版本、資源 | repo、工作目錄、HEAD、未提交異動、服務版本、UI／API 網址、瀏覽器、帳號角色、資料識別及服務管理者。 |
| 權限、依賴 | 獨立輸出目錄、可改檔案、前置依賴及禁止共用的資源。 |

各代理取本組 `assignment.json` 和[實測組指引](parallel-worker.md)的絕對路徑，附核准清單、截圖要求、需求、環境確認依據、情境與資源原件位置。無法讀取才附內容。`instructions` 列 scripts 絕對路徑、工作區、證據目錄及適用的 preflight JSON／slot IP／有效埠。按斷言附[UI 轉送](test-kit-ui.md)、[API](test-kit-api.md) 前綴與 profile、[SQL](test-kit-sql.md) DB 開關或其組合。帳密只列授權環境或參數來源。

實測組逐項驗證、存證、寫本組 `result.json`。增修情境先 lint，交未參與撰寫或執行的唯讀代理[審核](scenario-review.md)。[停止確認](parallel-resource-release.md)另交 `resource-release.json`，核對 runId／groupId／attempt 與停止要求的 requestId。

## 並行準備服務與測資

依[服務與測資準備](service-data-preparation.md)派工並交接就緒資訊。

## 序列執行時提前準備測資

依[序列備料](service-data-preparation.md#序列執行時提前準備測資)核對前置及可提前建立的資料。

## 隔離與共用資源

依[隔離條件](parallel-isolation.md)指定各組服務、帳號、資料與證據負責者。

## 失敗、修正與版本變動

依[修正與複測](parallel-rerun.md)核對唯一寫入者、共用資源停用確認及重派範圍。

## 回報與收尾

依[派工後追蹤與收尾](parallel-followup.md)追至結果或具體阻塞，核對採納、複測與獨立審核。
