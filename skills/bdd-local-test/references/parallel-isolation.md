# 分組時核對共用與隔離條件

- **檔案與 Git**：唯讀測試可共享固定版本 checkout；會修改程式的組別使用獨立 worktree，或由主代理指定唯一寫入者序列修改。不得同時修改同一 .feature、MODULE.md、共用設定或操作同一 checkout 的 checkout／reset／merge／commit。情境編號由主代理預先分配，避免撞號。
- **服務**　各 worktree 依[隔離規則](worktree-loopback.md)確認實際路由。優先共用[已驗證相容的執行中服務](service-startup.md)，由唯一管理者協調使用與釋放。每組仍須核對資料庫目標。
- **瀏覽器**：各 UI 組從受測工作區使用各自的 `playwright-cli -s=<名稱>`，分別開啟瀏覽器、操作、取證及關閉。每組獨立配置 session、profile 與可變登入狀態。只有一個可用 session 時，該組 UI 操作序列執行。worktree 的 session 須套用本輪 `chromiumArg` 並實際通過路由探測，缺少隔離證據時列「阻塞」。
- **資料與帳號**　各組可同時讀取已授權且狀態穩定的同筆主檔。前後狀態相容時依序用同一筆；並行時只隔離會互相影響的資料，例如各自修改的明細。單一登入、全域設定、seed 或 migration 會影響讀寫者時也須協調順序。共用資料由 owner 在最後使用者釋放後依[測資清理範圍](service-data-preparation.md)處理。
- **證據與紀錄**：不同單號沿用各自 `.bdd/<單號>-<主題>/`；同一單號拆組時可用該目錄下 `groups/<組別>/` 保存各組 REPORT.md、verification.json、masking.json 與保存核准驗證截圖的 evidence/，各組分別[撰寫報告](reporting.md)與[保存驗證紀錄](verification-record.md)。代理為目視判讀暫存的其他截圖，判讀後立即刪除、不列入輸出或封存。每個保留檔案只有一位寫入者，各輪必要 issue 證據保留不覆蓋。使用既有封存腳本時，以各組輸出目錄分別封存，不假設腳本會自動合併或遞迴辨識 groups。
