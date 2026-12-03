# 記錄本輪實測版本與結果

每輪都記錄，包括失敗、阻塞與未完成。v3 核准派工在受測 checkout 結束實測時執行，先記錄實際 HEAD 與未提交內容雜湊，再切換版本或清理測資。

```bash
node "<skill 目錄>/scripts/bdd.mjs" verification --record --brief --capture-revision --dir "<輸出資料夾>" --base "<本輪基準 commit>" --passed N --failed N --blocked N --not-run N --changed-scenarios "<本批調整的 .feature>::<實測編號>" --regression-scenarios "<回歸的 .feature>::<實測編號>,<實測編號>" --note "<回饋批次與本輪實測範圍>"
```

- **版本**　本輪範圍若非 `<基準>..HEAD`（指定 commit 或 cherry-pick 等），用 `--commits <sha1>,<sha2>` 明列。同單回饋可加 `--issue <單號>`；依上批快照選測時，把選測檔的 `baseHead` 傳給 `--base`。
- **計數**　四項均為非負安全整數，合計本輪清單的情境及工程檢查。`--changed-scenarios`、`--regression-scenarios` 接受 repo 相對路徑（全檔）或 `<路徑>::<編號>,<編號>`。多項用 `;` 分隔，整串加引號。跨批同檔只列實測編號。
- **情境版本**　開發回饋可測未提交 Feature，報告記實際版本與差異。正式證據須能從 Git 還原時，先提交情境檔，再依該版核准清單實測；封存從受測 commit 取回檔案。
- **工程檢查**　在受派 checkout 加 `--engineering-assignment assignment.json --engineering-check CLI-01 --engineering-check DB-02`，列出本輪回報的每個 ID，含阻塞、未執行。純工程組省略兩個情境參數。工具核對派工 repo、工作目錄、受測 HEAD，以 `engineeringChecks` 記 ID、`engineeringSources` 記來源路徑。即使 `--base HEAD` 也記來源版本、模式、工作區異動及刪除。只有 ID 或缺來源版本時，`--check` 要求複測。
- **回執**　`--brief` 回 `head`、四項 `result`、受測路徑的 `dirtyPathCount`、`verificationPath` 與零起算的 `roundIndex`。省略時輸出完整輪次。可依回執[選讀單輪或 commit 清單](verification-round.md)。下批將完整 verification.json 傳給 `quality-plan --previous-verification`；跨 checkout 沿用 `worktreeSnapshot` 須能讀取對應本機 Git 物件及引用。
- **未提交異動**　受測檔有異動會記入 `dirtyPaths`，後續判 `rerun`。`--capture-revision` 的 `dirtySha256` 涵蓋整個 checkout 的 Git 可見異動，乾淨時為 `null`，範圍外異動也須複測。正式結案先提交受測異動再跑。Git tree、改名、刪除、模式、舊紀錄與不完整快照依[快照與檔案版本](verification-snapshot-details.md)追溯。

同目錄寫入會依序追加輪次。`verification.json.lock` 逾時先[確認最後一輪](verification-snapshot-details.md#中斷後確認最後一輪)再補記。
