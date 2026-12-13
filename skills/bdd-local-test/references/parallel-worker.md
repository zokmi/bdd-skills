# 實測組派工與結果

從本組 `assignment.json` 取得 `runId`、`groupId`、從 1 起算的 `attempt` 及 `instructions` 指向的需求、報告與工具。只執行已通過獨立範圍審核的項目。缺 PASS、需拆組或擴大範圍時回報主代理。

## 開始前

擔任測資 owner 時，核對下列派工權限與[自動補建範圍](environment-confirmation.md#必要測資預設授權)後直接查缺補建，不再向使用者逐筆請示。交付實際 ID 與狀態，其他組沿用。回報新增 ID 和建立依據，由主代理統一詢問保留意願，各組不自行詢問或刪除。不得自行擴大 `dataScope`。

- 對照 `target.repo`、`target.workDir`、`target.head` 與 `target.serviceVersion`。有 `dirtyPaths` 時核對快照及雜湊。按 `resources[].id` 與 `owner` 讀 `instructions` 指向的本輪就緒證據，核對派工目標及版本。只收到設定回執、證據失效或 `dependsOn` 尚未就緒時，告知主代理並暫停相依項目。
- UI／API／DB 情境及連庫工程檢查（含唯讀）均須核對 `environment.databaseTarget` 的主機／執行個體、庫名及讀寫範圍。`confirmationBasis` 須可追溯專用測試環境的核實依據或使用者的明確授權。只有 `writeAuthorized: true` 仍缺確認。缺確認、目標不符或缺合法帳密時回報阻塞。純工程組無資料庫操作時填 `databaseTarget: null`、`writeAuthorized: false`，並在 `confirmationBasis` 註明原因。未使用的瀏覽器與服務目標可填 `null`。
- 依 `dataScope`、`resources`、`permissions` 行事。資源 ID 不分大小寫須唯一，只由 owner 管理。`shared-read` 限唯讀，API 寫入另須授權資料範圍。歸屬未知的資料須保留。檔案、服務及外部操作各依 `editablePaths`、`manageServiceIds`、`externalActions` 與既有授權。結果只引用帳密來源，避免記入憑證、連線字串及個資。
- 依本組情境 ID 讀交接段落。本輪已有以自己角色核實租戶、可見性及所需狀態的有效觀察時直接沿用，換角色或狀態可能改變才重查。缺 ID 交 owner 查補，僅暫停相依項目。UI 使用本組 `browser.isolationId`、具名 CLI session、設定檔與有效埠，隔離工作區先做[路由探測](playwright-session.md)，留下本組實際 UI／API 目標與版本證據。
- 依 `assertions` 記下操作與觀察。同一情境即使用多種手段仍回一筆，全部斷言都有證據才填 `passed`。核准的目視或交付圖須遮罩登記。診斷暫存圖判讀後刪除。

## 結果回傳

開始本組首個核准情境時，以既有實測紀錄或進度訊息回報情境 ID、最後一項必要資源的就緒紀錄，以及首個正式操作的實際時刻（含時區）。完成或停止 attempt 時，依[本組結果指引](parallel-worker-result.md)寫入逐項結果與證據，再交付可讀路徑。

## 收到停止要求時

依[實測組停止回覆](parallel-resource-release.md#實測組回覆)逐項確認資源、保存結果並回覆。
