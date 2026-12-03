# 分階段工作流程

### 先決定驗證階段，再派工

有 BDD 驗收任務才依[品質閘門](quality-gate.md)選測。先定本批回饋或整單驗收，再依風險選 TARGETED／FULL。派工明列開發回饋或最終完整驗證及情境清單；最終完整驗證須在該版本跑完核准範圍。

| 交付狀態 | 在哪個版本做什麼 |
|---|---|
| 選擇合併 develop | 依[合併檢核](develop-merge.md)核對交付差異，從最新目標分支建立候選。既有 feature BDD 結果隨原報告保存，缺報告也可整合。候選完成後執行全單元測試或編譯，任一成功才依原授權推送同一 HEAD、核對遠端 SHA。 |
| 尚未選擇 | 先做開發回饋驗證。若授權更新 issue，階段回寫及獨立審核 PASS 後再跑所需回歸；不適用記 N/A 與原因。回歸通過、依[收尾模式](closeout-mode.md)處理服務後，詢問交付方式。 |
| 明確實測、只交報告 | 在功能工作區跑完指定範圍，交付審核通過的結果報告。 |
| 正式 feature 分支 | 在功能工作區完成指定範圍的驗證，通過[同版驗證閘門](closeout-mode.md)才轉換分支。 |

純合併、同步 develop 或解衝突免派 BDD。另有驗收要求時依指定版本、時機及範圍實測，`rerun`／`no-record` 適用於該驗收。整理既有報告沿用原輪、版本與證據；詢問分支後改為只留報告，記「暫停交付」並保留成果。

### 實測範圍審核

提交清單與版本，由獨立審核者依[實測範圍審核指引](execution-scope-review.md)確認本輪覆蓋。

### Issue 優先驗證與回寫

核心異動與必要前置先行，其餘核准項依[實測順序及階段回寫條件](execution-order.md)執行。授權回寫時逐階段核對同版證據與獨立審核結果。

### 每輪實測的執行模式判定

依[執行模式](execution-mode.md)核對分組、資源、報告與依賴。各階段按需選讀，腳本參數、輸出與錯誤處理以該階段指引為準。

1. **範圍與情境**　依[範圍及版本比對](workflow-and-scenarios.md)確認任務。寫 `.feature` 看[情境寫法](feature-guide.md)，維護模組看[模組情境集](modules.md)。完成[情境審核](scenario-review.md)後，若只要情境，交付未執行報告即結束。
2. **執行與複測**　依[本機實測](local-execution.md)逐情境留證、[記錄本輪結果與版本](verification-record.md)。worktree 先確認[隔離 IP 與服務](worktree-loopback.md)；操作或前置涉及 UI 再讀[Playwright 工作階段](worktree-playwright.md)。失敗依[修正與複測](fix-and-retest.md)處理。
3. **報告**　依[報告欄位與證據](reporting.md)撰寫，新報告用[完整範本](../assets/REPORT-template.md)，既有報告只查更新章節。最終實測後送[結果報告審核](result-report-review.md)，只要報告時通過即可交付。
4. **收尾**　授權回寫者在該階段 Issue 回覆內容審核 PASS 後依[停止條件](service-stop.md)處理服務與測試瀏覽器；回寫不適用者依本機條件。依已選模式收尾，回覆前核對程序及埠。處理截圖讀[遮罩指引](screenshot-masking.md)，封存或清理舊資料讀[封存指引](archive.md)。

建立 `.bdd` 輸出前用 `gitignore` 核對並補齊規則。切換 repo／worktree 或整合後重查。衝突依[忽略規則檢查](gitignore-preflight.md)，已追蹤產物依[遷移流程](tracked-output-migration.md)。
