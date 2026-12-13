# 分階段工作流程

### 先決定驗證階段，再派工

有 BDD 驗收任務才依[品質閘門](quality-gate.md)選測。先定本批回饋或整單驗收，再依風險選 TARGETED／FULL。FAST 僅限純文件白名單，記略過理由。派工明列開發回饋或最終完整驗證及情境清單；最終完整驗證須在該版本跑完核准範圍。

| 交付狀態 | 在哪個版本做什麼 |
|---|---|
| 選擇合併 develop | 依[合併檢核](develop-merge.md)核對交付差異，從最新目標分支建立候選。既有 feature BDD 結果隨原報告保存，缺報告也可整合。候選完成後執行全單元測試或編譯，任一成功才依原授權推送同一 HEAD、核對遠端 SHA。 |
| 尚未選擇 | 先做開發回饋驗證。若授權更新 issue，階段回寫及獨立審核 PASS 後再跑所需回歸；不適用記 N/A 與原因。依[收尾模式](closeout-mode.md)處理服務，保留現有分支，不詢問交付方式。 |
| 明確實測、只交報告 | 在功能工作區跑完指定範圍，交付審核通過的結果報告。 |
| 正式 feature 分支 | 在功能工作區完成指定範圍的驗證，通過[同版驗證閘門](closeout-mode.md)才轉換分支。 |

純合併、同步 develop 或解衝突免派 BDD。另有驗收要求時依指定版本、時機及範圍實測，`rerun`／`no-record` 適用於該驗收。整理既有報告沿用原輪、版本與證據。只留報告時保留成果。

建立 `.bdd` 輸出前用 `gitignore` 核對並補齊規則。切換 repo／worktree 或整合後重查。衝突依[忽略規則檢查](gitignore-preflight.md)，已追蹤產物依[遷移流程](tracked-output-migration.md)。

按[範圍及版本](workflow-and-scenarios.md)固定候選，依[實測順序](execution-order.md)標明核心、前置及回歸。提交清單與版本供[獨立審核](execution-scope-review.md)。通過後按[執行模式](execution-mode.md)分組。隔離 worktree 先確認[IP 與服務](worktree-loopback.md)。

完成後依[報告](reporting.md)與[結果審核](result-report-review.md)交付。只交報告者審核通過即交付，不回寫。依[收尾條件](report-closeout.md)核對回寫、服務、瀏覽器與埠。
