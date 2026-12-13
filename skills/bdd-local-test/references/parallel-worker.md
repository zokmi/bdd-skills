# 實測組派工與結果

依本組 `assignment.json` 的 `runId`、`groupId`、`attempt` 和 `instructions` 定位原件。只執行獨立範圍審核 PASS 項，缺 PASS、拆組或擴大範圍交主代理。

## 開始前

測資 owner 核對派工權限與[補建範圍](environment-confirmation.md#必要測資預設授權)後直接查補，交付共用 ID、狀態與新增依據。保留決定由主代理統籌，各組不另問、不刪除、不擴權。

- 對照 `target.repo`、`target.workDir`、`target.head` 與 `target.serviceVersion`。有 `dirtyPaths` 時核對快照及雜湊。按 `resources[].id` 與 `owner` 讀 `instructions` 指向的本輪就緒證據，核對派工目標及版本。只收到設定回執、證據失效或 `dependsOn` 尚未就緒時，告知主代理並暫停相依項目。
- UI／API／DB 情境及連庫工程檢查（含唯讀）均須核對 `environment.databaseTarget` 的主機／執行個體、庫名及讀寫範圍。`confirmationBasis` 須可追溯專用測試環境的核實依據或使用者的明確授權。只有 `writeAuthorized: true` 仍缺確認。缺確認、目標不符或缺合法帳密時回報阻塞。純工程組無資料庫操作時填 `databaseTarget: null`、`writeAuthorized: false`，並在 `confirmationBasis` 註明原因。未使用的瀏覽器與服務目標可填 `null`。
- 依 `dataScope`、`resources`、`permissions` 行事。資源 ID 不分大小寫須唯一，只由 owner 管理。`shared-read` 限唯讀，API 寫入另須授權資料範圍。歸屬未知的資料須保留。檔案、服務及外部操作各依 `editablePaths`、`manageServiceIds`、`externalActions` 與既有授權。結果只引用帳密來源，避免記入憑證、連線字串及個資。
- 按情境 ID 沿用本輪同角色已驗的租戶、可見性與狀態。換角色或狀態可能變動時重查。缺 ID 交 owner，只暫停相依項。
- 只讀本組所需的[UI](execution-ui.md)、[API](test-kit-api.md)或[資料庫](test-kit-sql.md)手段，依 `assertions` 記下操作與觀察。同一情境即使用多種手段仍回一筆，全部斷言都有證據才填 `passed`。失敗附預期、實際、證據與疑似原因，變更共用資源前先交主代理協調。交付圖須遮罩登記。診斷圖判讀後刪除。

## 結果回傳

回報首案 ID、最後必要資源就緒紀錄與首次正式操作時刻（含時區）。完成或停止 attempt 時寫[逐項結果與證據](parallel-worker-result.md)，交可讀路徑。

## 收到停止要求時

依[實測組停止回覆](parallel-resource-release.md#實測組回覆)逐項確認資源、保存結果並回覆。
