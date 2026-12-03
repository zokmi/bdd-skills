# 追溯輪次快照與檔案版本

同單回饋可在記錄時明列 `--issue <單號>`。快照保存當時受測的 Git 可見工作檔與情境，使用 Git 的內容轉換規則，排除本輪驗證紀錄及 BDD 執行產物。本機引用位於 `refs/bdd/worktree-snapshots/`。用上一輪快照選測時，選測檔的 `base` 是受測的 Git tree，`baseHead` 是當時的 commit；記錄下一輪的提交範圍時，將 `baseHead` 傳給 `verification --record --base`。

若產品檔使用 `assume-unchanged`、`skip-worktree` 或子模組內仍有未提交的內容，工具會指出影響快照的路徑。請從可完整核對的 checkout 記錄，保留原工作區的修改。

以 `--base` 記錄時，受測檔案涵蓋逐次提交碰過的路徑、每次合併相對第一個父提交的變動，以及從共同祖先到受測 HEAD 的整合差異。改了又還原的檔案與改名前後的路徑都納入比對。以 `--commits` 指定清單時，每個合併以第一個父提交為比較基準，改名包含舊、新兩條路徑。`--check` 會核對既有 `fileScope: "commits"` 與缺少範圍標記的舊輪次。若發現漏記路徑或無法重建範圍，回傳 `rerun` 並列出原因，保留原始紀錄。

`verification.json` 的 `fileModes` 保存受測檔案與情境檔在 Git 中的類型及執行權限。即使檔案內容相同，移除腳本執行權限也會要求複測。比對舊輪次時，工具會從可取得的原受測 commit 讀取檔案模式。抽查改名或刪除前後的指定檔案時，依[輪次回執](verification-round.md)用 `--part files --path "<路徑>"` 核對實際記錄。

## 中斷後確認最後一輪

同一輸出資料夾有多個寫入者時，`verification --record` 會依序追加輪次。若程序中斷後回報 `verification.json.lock` 逾時，先確認所有寫入程序均已結束，將殘留鎖檔移到另一位置保留，再核對 `verification.json` 最後一輪，只重記尚未保存的結果。
