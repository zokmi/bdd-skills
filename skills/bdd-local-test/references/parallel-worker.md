# 實測組派工與結果

從本組 `assignment.json` 取得 `runId`、`groupId`、從 1 起算的 `attempt` 及 `instructions` 指向的需求、報告與工具。只執行已通過獨立範圍審核的項目。缺 PASS、需拆組或擴大範圍時回報主代理。

## 開始前

- 對照 `target.repo`、`target.workDir`、`target.head` 與 `target.serviceVersion`。有 `dirtyPaths` 時核對快照及雜湊。版本不符或 `dependsOn` 尚未就緒時，暫停受影響項目。
- UI／API／DB 情境及連庫工程檢查（含唯讀）均須核對 `environment.databaseTarget` 的主機／執行個體、庫名及讀寫範圍。`confirmationBasis` 須可追溯使用者對該目標的明確確認。只有 `writeAuthorized: true` 仍缺確認。缺確認、目標不符或缺合法帳密時回報阻塞。純工程組無資料庫操作時填 `databaseTarget: null`、`writeAuthorized: false`，並在 `confirmationBasis` 註明原因。未使用的瀏覽器與服務目標可填 `null`。
- 依 `dataScope`、`resources`、`permissions` 行事。資源 ID 不分大小寫須唯一，只由 owner 管理。`shared-read` 限唯讀，API 寫入另須授權資料範圍。歸屬未知的資料須保留。檔案、服務及外部操作各依 `editablePaths`、`manageServiceIds`、`externalActions` 與既有授權。結果只引用帳密來源，避免記入憑證、連線字串及個資。
- UI 使用本組 `browser.isolationId`、具名 CLI session、設定檔與有效埠。在隔離工作區先做[路由探測](playwright-session.md)，核對 UI／API 實際目標與版本。
- 依 `assertions` 記下操作與觀察。同一情境即使用多種手段仍回一筆，全部斷言都有證據才填 `passed`。核准的目視或交付圖須遮罩登記。診斷暫存圖判讀後刪除。

## 結果回傳

完成或停止 attempt 時，依[本組結果指引](parallel-worker-result.md)寫入逐項結果與證據，再交付可讀路徑。

## 收到停止要求時

依[實測組停止回覆](parallel-resource-release.md#實測組回覆)逐項確認資源、保存結果並回覆。
