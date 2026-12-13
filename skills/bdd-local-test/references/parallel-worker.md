# 實測組接單

按 `assignment.json` 的 `runId`、`groupId`、`attempt` 與 `instructions` 查本組原件。只做獨立範圍審核 PASS 項。缺核准、拆組或擴大範圍交主代理。

## 依序確認

1. 核對 `target` 的 repo、workDir、head、serviceVersion。有 `dirtyPaths` 加驗快照及雜湊。依資源 ID 與 owner 查本輪就緒證據。只有設定回執、證據失效或 `dependsOn` 未完成，通知主代理，僅暫停相依項。
2. UI／API／DB 與連庫工程項含唯讀均核對 `environment.databaseTarget` 的主機／執行個體、庫名及讀寫範圍。`confirmationBasis` 須有專用測試環境依據或明確授權。僅 `writeAuthorized: true` 不足。缺確認、目標不符或缺合法帳密記阻塞。純工程無 DB 時核對目標為 null、寫入為 false 及不適用依據。
3. 遵守 `dataScope`、`permissions` 及原授權。資源 ID 忽略大小寫仍須唯一，只由 owner 管理。`shared-read` 限唯讀，API 寫入須有對應範圍。保留歸屬未知資料。改檔、管服務、外部操作分別核對 `editablePaths`、`manageServiceIds`、`externalActions`。

按情境 ID 沿用本輪同角色已驗的租戶、可見性與狀態。角色變動或狀態可能改變時重驗。缺 ID 交 owner 依[授權](environment-confirmation.md#必要測資預設授權)查補，回傳 ID、狀態與新增依據。各組不另問或刪除。

## 開始與回傳

首案回報 ID、最後必要資源就緒紀錄及首次正式操作時刻（含時區）。依 `assertions` 只讀所需的[UI](execution-ui.md)、[API](test-kit-api.md)或[資料庫](test-kit-sql.md)手段。混合情境只回一筆，所有斷言有同版證據才通過。失敗附預期、實際、證據與疑因，共用變更交主代理協調。

紀錄只引帳密來源，排除憑證、連線字串與個資。交付圖遮罩登記，診斷圖判讀後刪除。完成或停止時寫[本組結果](parallel-worker-result.md)。收到停止要求另做[資源回覆](parallel-resource-release.md#實測組回覆)。
