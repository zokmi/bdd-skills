# 分組時核對共用與隔離條件

- **檔案與 Git**：唯讀測試可共享固定版本 checkout；會修改程式的組別使用獨立 worktree，或由主代理指定唯一寫入者序列修改。不得同時修改同一 .feature、MODULE.md、共用設定或操作同一 checkout 的 checkout／reset／merge／commit。情境編號由主代理預先分配，避免撞號。
- **服務**：不同 worktree 各自依 [loopback 隔離](worktree-loopback.md) 執行 preflight，不自行猜 IP。同一固定版本服務可供互不影響的組別共用，但指定唯一管理者；子代理不得自行重啟或停止共用服務。IP 與 worktree 隔離不代表資料庫隔離。
- **瀏覽器**：各 UI 組從受測工作區使用各自的 `playwright-cli -s=<名稱>`，分別開啟瀏覽器、操作、取證及關閉。每組獨立配置 session、profile 與可變登入狀態。只有一個可用 session 時，該組 UI 操作序列執行。worktree 的 session 須套用本輪 `chromiumArg` 並實際通過路由探測，缺少隔離證據時列「阻塞」。
- **資料與帳號**：每組使用可辨識且互不重疊的測試資料範圍，帳號角色符合情境；同帳號若有單一登入或全域設定也屬衝突。建立／刪除同一賽事、共用 seed、migration、清庫與全域設定不能並行；無法隔離時排依賴序列，其他獨立組可繼續。唯讀組若依賴被修改資料，也須等待資料穩定。清理僅限本組已確認的測試資料，不清除其他組或歸屬未知資料。
- **證據與紀錄**：不同單號沿用各自 `.bdd/<單號>-<主題>/`；同一單號拆組時可用該目錄下 `groups/<組別>/` 保存各組 REPORT.md、verification.json、masking.json 與保存核准驗證截圖的 evidence/，各組分別[撰寫報告](reporting.md)與[保存驗證紀錄](verification-record.md)。代理為目視判讀暫存的其他截圖，判讀後立即刪除、不列入輸出或封存。每個保留檔案只有一位寫入者，各輪必要 issue 證據保留不覆蓋。使用既有封存腳本時，以各組輸出目錄分別封存，不假設腳本會自動合併或遞迴辨識 groups。
