# 記錄本輪實測版本與結果

**每一輪都要記錄驗證紀錄**（沒跑完、有失敗也要記，結果統計照實填）。使用 v3 核准清單的派工，在該輪實測結束時從受測工作區執行以下指令，再切換版本或清理測資。這會在該輪保存實際 checkout 的 HEAD 與未提交內容雜湊。

```bash
node "<skill 目錄>/scripts/bdd.mjs" verification --record --brief --capture-revision --dir "<輸出資料夾>" --base "<本輪基準 commit>" --passed N --failed N --blocked N --not-run N --changed-scenarios "<本批調整的 .feature>::<實測編號>" --regression-scenarios "<回歸的 .feature>::<實測編號>,<實測編號>" --note "<回饋批次與本輪實測範圍>"
```

範圍不是 `<基準>..HEAD`（例如使用者指定了 commit、或在別的分支上 cherry-pick 過來的一串）時，
改用 `--commits <sha1>,<sha2>` 明列。

四項計數合計本輪實測清單的情境與工程檢查，各為非負安全整數。純工程組省略範例的兩個情境參數，改用下方的派工文件與工程檢查 ID。

`--changed-scenarios`／`--regression-scenarios` 每項是「`<repo 相對路徑>`」（取檔內全部情境）或「`<路徑>::<編號>,<編號>`」；多項以 `;` 分隔，整串加引號。
同一檔案混有前批情境時，明列本輪實際測過的編號。選測與開發回饋可使用尚未提交的情境檔，報告標明這次實際讀取的版本及差異。需要可從 Git 還原的正式證據時，先將情境檔納入候選 commit，再依該版本的核准清單驗證本輪選入的編號。封存會從該受測 commit 取回情境。

本輪若執行工程檢查，在受派 checkout 執行 `verification --record` 時帶入派工文件與本輪回報的每個 ID（含阻塞及未執行項目），例如 `--engineering-assignment assignment.json --engineering-check CLI-01 --engineering-check DB-02`。工具核對派工的 repo、工作目錄與受測 HEAD，在 `engineeringChecks` 保存 ID，並將每個 ID 對應的來源路徑保存在 `engineeringSources`。即使 `--base HEAD` 的提交範圍為空，這些路徑仍會記錄 Git 檔案版本、模式與工作區異動，已刪除的路徑也會納入。後續以 `--check` 比對時，只有 ID 或缺少來源檔案版本的輪次會要求複測。

完整輪次保存在 `verificationPath` 指向的 verification.json，`roundIndex` 是此次寫入的索引（從 0 起）。下一批將該檔傳給 `quality-plan --previous-verification`。從其他 checkout 重用 `worktreeSnapshot` 時須能讀取對應的本機 Git 物件及引用。

`--brief` 回傳受測 `head`、四項 `result` 計數、受測路徑中有異動的 `dirtyPathCount` 及輪次位置。加上 `--capture-revision` 時，`dirtySha256` 反映整個 checkout 的 Git 可見異動，乾淨時為 `null`。需要明細時，依[回執選讀單輪或 commit 清單](verification-round.md)。省略 `--brief` 會輸出完整輪次。

同單回饋可在記錄時明列 `--issue <單號>`。快照保存當時受測的 Git 可見工作檔與情境，使用 Git 的內容轉換規則，排除本輪驗證紀錄及 BDD 執行產物。本機引用位於 `refs/bdd/worktree-snapshots/`。用上一輪快照選測時，選測檔的 `base` 是受測的 Git tree，`baseHead` 是當時的 commit；記錄下一輪的提交範圍時，將 `baseHead` 傳給 `verification --record --base`。

若產品檔使用 `assume-unchanged`、`skip-worktree` 或子模組內仍有未提交的內容，工具會指出影響快照的路徑。請從可完整核對的 checkout 記錄，保留原工作區的修改。

以 `--base` 記錄時，受測檔案涵蓋逐次提交碰過的路徑、每次合併相對第一個父提交的變動，以及從共同祖先到受測 HEAD 的整合差異。改了又還原的檔案與改名前後的路徑都納入比對。以 `--commits` 指定清單時，每個合併以第一個父提交為比較基準，改名包含舊、新兩條路徑。`--check` 會核對既有 `fileScope: "commits"` 與缺少範圍標記的舊輪次。若發現漏記路徑或無法重建範圍，回傳 `rerun` 並列出原因，保留原始紀錄。

`verification.json` 的 `fileModes` 保存受測檔案與情境檔在 Git 中的類型及執行權限。即使檔案內容相同，移除腳本執行權限也會要求複測。比對舊輪次時，工具會從可取得的原受測 commit 讀取檔案模式。抽查改名或刪除前後的指定檔案時，依[輪次回執](verification-round.md)用 `--part files --path "<路徑>"` 核對實際記錄。

記錄前工作區若有受測檔案的未提交異動，腳本會記在 `dirtyPaths`，
該輪之後的比對會判 `rerun`。加上 `--capture-revision` 時，若實測快照包含 Git 可見的未提交內容，即使異動落在列出的路徑之外也須複測。 正式結案的那一輪應在受測異動都 commit 之後再跑。

同一輸出資料夾有多個寫入者時，`verification --record` 會依序追加輪次。若程序中斷後回報 `verification.json.lock` 逾時，先確認所有寫入程序均已結束，將殘留鎖檔移到另一位置保留，再核對 `verification.json` 最後一輪，只重記尚未保存的結果。
