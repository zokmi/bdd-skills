# 子代理同時執行多組 BDD

主代理每輪依 `SKILL.md` 定驗證階段。實測一組也派子代理，有名額時可並行共用穩定資料與相容服務。使用同一瀏覽器或會互相影響的讀寫與服務變更時，排相依順序。名額不足分批等待，無工具或禁用則停止實測、記具體阻塞。情境審核不計實測。

各組沿用已確認的環境、資料、權限與收尾範圍。資料寫入、issue 更新、整合依原授權，跨組依賴及再拆組名額由主代理統籌。

## 分組與派工

1. **選批次**　列階段、本批回饋或整單、來源註記／條號及核准情境。開發回饋限修正與必要回歸。純合併 develop 依[合併檢核](develop-merge.md)。按[實測順序](execution-order.md)先派核心異動與必要前置，並行與提前備料限當批。完成後才派下一批，若適用階段回寫須先取得線上回覆獨立審核 PASS，不適用記原因。
2. **分負責者**　按模組、依賴、資源衝突分組。先讓相容情境共用測資，把同筆資料的連續寫入交給同一組，依賴該結果的讀者排在寫入後。同 repo 每個情境完整交一組，不同驗證手段列該情境的斷言。須重驗時記用途、另開 attempt 保存結果，彙總選定採用的 attempt。
3. **交契約**　從同一份[核准清單](parallel-bdd-contract.md#從核准清單產生派工)產生派工，派前核對整輪覆蓋。存在跨組依賴時，批次建立加 `--dispatch-order`，先派可獨立執行的組別。中斷續派按已核實的交付與執行狀態用 `--ready-only`，等待中不重派。需定位前置時查[依賴調度](parallel-scheduling.md)。收尾依同一清單彙總。派工表按組別與 attempt 記分組依據、實際代理與 `assignment.json` 位置。情境、版本、資源、權限與依賴直接引用該契約。在既有交接紀錄標明[本組首個情境的測資與狀態](service-data-preparation.md#並行準備服務與測資)。

各代理取本組 `assignment.json` 和[實測組指引](parallel-worker.md)的絕對路徑。`instructions` 列所需 scripts、工作區、證據目錄與共用報告的絕對路徑，附核准清單、需求、截圖要求及環境確認原件位置。本組情境用 ID 定位，共用服務或測資用 `resources[].id`、owner 與就緒段落定位。缺讀取權時由 owner 交付去敏的可讀證據。依本組操作附[UI 操作](execution-ui.md)與 [UI 轉送](test-kit-ui.md)、[API](test-kit-api.md) 或 [SQL](test-kit-sql.md) 設定，帳密只列授權來源。

實測組逐項驗證、存證、寫本組 `result.json`。增修情境交未參與撰寫或執行的唯讀代理執行 lint 與[審核](scenario-review.md)。[停止確認](parallel-resource-release.md)另交 `resource-release.json`，核對 runId／groupId／attempt 與停止要求的 requestId。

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
