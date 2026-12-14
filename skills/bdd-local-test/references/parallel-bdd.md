# 主代理分組與派工

一組也派實測子代理，審核不算實測。滿額分批等候，無工具或禁用記阻塞。寫入、整合及外部操作限原授權。

## 分組與派工

1. 固定批次或整單、來源條號與核准項。按[順序](execution-order.md)只備當批，先派核心與必要前置。階段回寫適用時須線上回覆審核 PASS 才進下一批。
2. 同 repo 同情境不拆組，混合手段逐斷言留證。依[隔離條件](parallel-isolation.md)指定唯一 owner。共用相容服務及穩定資料，連續寫入交同組，依賴讀者排後。共用瀏覽器或衝突操作序列執行。
3. 從同份[核准清單](parallel-bdd-contract.md#從核准清單產生派工)派工並核對整輪覆蓋。跨組依賴查[調度](parallel-scheduling.md) `--dispatch-order`，只派前置已核實組。派工表記分組理由、實際代理、attempt、契約位置。重驗另存 attempt，註明用途和採用輪次。

每組收 `assignment.json` 與[實測組指引](parallel-worker.md)絕對路徑。`instructions` 列所需 scripts、工作區、證據目錄與共用報告的絕對路徑，附核准清單、需求、截圖要求及環境確認原件位置。情境按 ID，共用服務或測資按 `resources[].id`、owner 與就緒段落引用。缺讀權由 owner 提供去敏證據。附首個核准情境所需測資 ID、狀態及待交接者。只依本組操作附[UI 操作](execution-ui.md)與 [UI 轉送](test-kit-ui.md)、[API](test-kit-api.md) 或 [SQL](test-kit-sql.md) 設定，帳密只列授權來源。

各組存證並交 `result.json`。情境增修由獨立唯讀代理 lint 及[審核](scenario-review.md)。主代理[追蹤與採納](parallel-followup.md)，停止時核對[釋放回執](parallel-resource-release.md)。
