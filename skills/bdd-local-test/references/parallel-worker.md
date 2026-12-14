# 實測組接單

依 assignment.json 的 runId、groupId、attempt、instructions 查本組原件。僅做獨立審核 PASS 項。缺核准、拆組或擴範交主代理。

1. 驗 target 的 repo、workDir、head、serviceVersion。有 dirtyPaths 加驗快照及雜湊。按資源 ID 向 owner 查本輪就緒證據。只有設定回執、證據失效或 dependsOn 未完成，只停相依項並通知主代理。
2. UI／API／DB 與連庫工程項含唯讀均驗 environment.databaseTarget 的主機／執行個體、庫名及讀寫範圍。confirmationBasis 須證明專用測試環境或明確授權，僅 writeAuthorized 為 true 不足。未確認、目標不符或缺合法帳密即阻塞。無 DB 純工程驗目標 null、寫入 false 及不適用依據。
3. 遵守 dataScope、permissions 與原授權。資源 ID 不分大小寫須唯一，限 owner 管理。shared-read 唯讀，API 寫入須符合範圍。保留歸屬未知資料。改檔、管服務、外部操作分驗 editablePaths、manageServiceIds、externalActions。

按情境 ID 沿用本輪同角色已驗租戶、可見性與狀態。換角色或狀態可能變動即重驗。缺 ID 交 owner 依[授權](environment-confirmation.md#必要測資預設授權)查補並回 ID、狀態、依據。各組不另問或刪除。

首案回報 ID、最後必要資源就緒紀錄及首次正式操作時刻（含時區）。按 assertions 選讀[UI](execution-ui.md)、[API](test-kit-api.md)或[DB](test-kit-sql.md)。混合情境一筆，全部斷言有同版證據才通過。失敗、模擬、已知缺陷或情境有誤查[異常](execution-exceptions.md)，共用變更交主代理。

帳密只引來源，排除憑證、連線字串與個資。交付圖遮罩登記，診斷圖判讀後刪。完成或停止寫[結果](parallel-worker-result.md)。收到停止要求另做[資源回覆](parallel-resource-release.md#實測組回覆)。
