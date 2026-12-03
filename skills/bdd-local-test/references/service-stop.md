# 服務停止

**停止服務的共用條件**：最新一輪指定範圍 BDD 全部通過（通過數大於 0，失敗、阻塞、未執行皆為 0），本機結果與必要證據已保存、截圖驗證審核已通過（或已記錄不適用），該階段應辦的 issue 回寫與回讀已完成、獨立回覆內容審核取得 `PASS`（回寫不適用時記 `N/A` 與原因），且所有使用該資源的實測代理已釋放。開發回饋的局部通過不代表最終完整驗證；仍需立即接續測試或重啟時，記錄保留原因。

計數可依回執用 [`verification-round --part counts`](verification-round.md)核對，其餘停止條件仍須逐項確認。

主代理依[本輪截圖驗證審核](screenshot-review.md)在報告記錄逐張核對結果、暫存圖判讀或零截圖理由。

條件全部成立且已無待驗項目使用該資源時，主代理立即自動停止本輪 worktree 啟動的服務與登入／測試用 Chromium，保留工作區、瀏覽器 profile、非圖片報告及必要 issue 證據。需要詢問收尾模式時，依[收尾模式](closeout-mode.md)在停止判定與程序核對完成後詢問；應停止而未成功時保留程序資訊並回報。

**執行觸發點**：每輪保存驗證結果後先審核截圖。適用 issue 回寫時，待回覆內容審核通過，再判定上述停止條件。限定報告或不適用回寫時，記錄原因後即依本機條件處理。最終回覆前再核對埠與瀏覽器程序；無法取得主機程序資訊時回報阻塞，不把空白沙箱程序清單當作已停止。

一般 checkout 與隔離 worktree 都從啟動瀏覽器的工作目錄執行 `playwright-cli -s=<本輪 session 名稱> close`，逐一關閉本輪具名瀏覽器。確認各 session 已關閉後，再清理各組的 CLI 暫存目錄。

核准的驗證截圖保存在本輪 `evidence/`；需交付 issue 的截圖另依附件核對流程清理。其他供代理即時驗證的截圖另存暫存位置，讀取後立即刪除，不進入 `evidence/` 或封存。既有 `evidence.zip` 依[舊封存清理](archive-maintenance.md#清理工作區證據)處理。

**達成上述條件且在 worktree 裡測時，逐一停止本輪功能與整合 worktree 綁在各自 `127.0.0.N` 上的前後端服務**，
釋放埠號與記憶體（不必問使用者）。有任何失敗、阻塞或未執行就不停，保留給下一輪複測；一般主目錄（`isWorktree=false` 且未指定 `--isolate`）一律不停。明確以 `--isolate` 啟動的多專案主 checkout 屬於本輪隔離服務，清理時對同一工作區使用 `node bdd.mjs stop-slot-services --isolate`，仍須核對路徑歸屬，不能套用到使用者一般 localhost 服務。

1. 先核對背景工作確實屬於本輪 worktree 啟動的服務，再用可用的背景工作停止工具結束（例如 `run_in_background`／`TaskStop`）；不停止其他工作區或無法確認歸屬的背景工作。
2. 在每個本輪 worktree 的目錄內分別跑停止腳本，帶上該輪保存的 `effectivePorts`，收掉本輪殘留的子程序：
   ```bash
   node "<skill 目錄>/scripts/bdd.mjs" stop-slot-services --ports "<本輪有效埠，逗號分隔>"
   ```
   腳本只停「監聽在本 worktree 專屬 IP 上、且執行檔或命令列位於本 worktree 路徑下」的程序（連同 `dotnet run`／`npx` 等啟動器）；
   主目錄的 `127.0.0.1`、綁 `0.0.0.0`／`::` 的程序、路徑不在本 worktree 的程序都只列在 `skipped`，不會動。
   不確定時先加 `--dry-run` 看會停哪些。
3. 檢查退出碼與 JSON。若 `remaining` 有仍在監聽的埠、`remainingPids` 有仍在執行的目標、`terminationErrors` 記錄停止錯誤，或 `skipped` 有預期應停止的服務，回報具體原因並保留程序資訊。
4. 腳本也選取 `--user-data-dir` 解析後位於本 worktree 下的 Chrome／Chromium／Edge 主程序，連同子程序結束；不需它監聽服務埠。個人 profile、其他 worktree、只有頁面網址包含本 worktree 路徑者一律保留。以 `browsers` 核對選取清單，`--dry-run` 不執行停止。另核對本輪瀏覽器已退出，不能只看 `remaining` 的服務埠。
5. 在 `REPORT.md` 標題表格填「服務狀態」列，包含瀏覽器停止結果與保留原因。

[最終報告與收尾紀錄](closeout-report.md)
