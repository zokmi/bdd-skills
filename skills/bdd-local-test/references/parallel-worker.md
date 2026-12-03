# 實測組派工與結果

收到派工後從本頁及本組 `assignment.json` 開始，開啟 `instructions` 指定的核准範圍、需求、報告、適用工具與前置材料。核對 `runId`、`groupId` 與從 1 起算的 `attempt`。每次複測保留先前 attempt。實測僅執行已通過獨立範圍審核的本組項目，缺少 PASS、額外需求或需拆組時回報主代理。

## 開始前

- 核對 `target.repo`、`workDir`、`head`、`serviceVersion` 與實際執行環境。`dirtyPaths` 非空時核對派工提供的快照／雜湊。候選版本或配置不符、`dependsOn` 前置組尚未就緒時，回報並暫停受影響項目。
- UI／API／DB 情境及會存取 DB 的工程檢查（含本機、唯讀）須核對 `databaseTarget` 的全部主機／執行個體、庫名與讀寫範圍，確認 `confirmationBasis` 可追溯本次使用者的明確回覆。只有「已確認」的報告或 `writeAuthorized=true` 不構成確認。缺少確認、實際目標不符或缺合法帳密時，停止相關實測並回報。純工程檢查若無需資料庫、瀏覽器或部署服務，對應目標可為 `null`。
- 遵守 `dataScope`、`resources` 與 `permissions`。資源只由 owner 管理。`shared-read` 資源不可修改，會寫入資料的 API 另須明確授權的 data 範圍。`writeAuthorized` 不授權清空歸屬未知的資料。只改 `editablePaths`、管理 `manageServiceIds` 及執行本輪既已授權的 `externalActions`。帳密從指定來源取得，密碼、token、完整連線字串與個資不得寫入派工或結果。
- UI 使用本組獨立的 `browser.isolationId`、`playwright-cli -s=<名稱>`、`configPath` 與有效埠，核對 UI／API 目標與版本。隔離工作區先完成本 session 的 localhost 路由探測。[具名工作階段與路由探測](playwright-session.md)
- 依每個情境的 `assertions` 走真實路徑，逐項記錄操作、預期及觀察。混合 UI／API／DB 的情境回報一筆，所有必要斷言都有證據才填 `passed`。需要目視或交付才截圖，核准保留的圖片需遮罩登記，診斷暫存圖在判讀後刪除。

## 結果回傳

完成或停止 attempt 時，依[寫入及交接本組結果](parallel-worker-result.md)保存本輪報告、驗證紀錄、結果與證據，回報派工身分與 `result.json` 的可讀位置。

## 收到停止要求時

依[實測組停止回覆](parallel-resource-release.md#實測組回覆)逐一核對資源、保存結果並回覆本次要求。
