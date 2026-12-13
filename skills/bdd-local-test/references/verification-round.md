# 依回執選讀驗證輪次

在本機以同一份回執的 `verificationPath`、零起算的 `roundIndex` 與受測 SHA 選輪，只交付所需的 stdout。寫入回執取 `head`，含 `commitExceptions` 的比對回執取 `recorded.head`。

```sh
node "<skill 目錄>/scripts/bdd.mjs" verification-round --file "<verificationPath>" --index "<roundIndex>" --head "<受測 SHA>" --part counts
```

| 交接目的 | `--part` 與可選篩選 | 回傳內容 |
| --- | --- | --- |
| 判斷原件規模 | `inventory` | 全輪提交、檔案、異動路徑、工程項與來源筆數、不同 Feature 數、情境列數及 ID 出現次數。舊輪缺欄位則省略。ID 次數可能重複，實測結果另查 `counts`。 |
| 只核對計數 | `counts` | 原輪次的 `result`（通過／失敗／阻塞／未執行）。舊輪缺計數時不得判全通過。 |
| 填版本表 | `result` | 時間、repo、分支、基準、四項計數、異動路徑、受測快照 `revision` 及備註。 |
| 交接或排查上批快照 | `snapshot` | repo、紀錄時間、原始 `worktreeSnapshot`（HEAD、tree、單號、輸出目錄、本機 ref）。由後續選測核對 Git 物件與引用。 |
| 列提交或還原對照 | `commit-subjects` 只取 `sha`、`subject`，`commits` 取原始欄位。皆可加 `--commit "<完整 SHA>"` | 依原序保留符合的每筆提交，含重複 SHA。接受 40 或 64 位。 |
| 核對情境 | `scenarios`，可加 `--path "<原紀錄 Feature 路徑>"` | 單檔可重複加 `--scenario ID`，多檔用 `--feature-path a.feature --scenario A --feature-path b.feature --scenario B` 各自限定 ID，依原序保留命中列的角色、完整 ID 清單與版本。同列命中多次只列一次。 |
| 核對檔案 | `files`，可加 `--path "<原紀錄的 repo 相對路徑>"` | 版本、模式、範圍、`base`、`baseRef`、異動路徑。篩選時只列所選檔案的原雜湊、模式與異動狀態，已記錄刪除保留 `null`。 |
| 核對工程項目 | `engineering`，可加 `--check "<ID>"` | 原順序的檢查 ID 及來源。 |

各投影附 `roundIndex`、`head`，舊輪未記的欄位維持省略。`--commit`、`--path`、`--check` 均可依表中投影重複指定。任何指定值未記錄、輪次索引或 HEAD 不符，整批以退出碼 2 停止。需要完整單輪才省略 `--part` 或選 `round`。

同輪查多項時重複指定 `--part`，只讀一次原件並合併欄位。例如 `--part counts --part scenarios --path 訂單.feature --part engineering --check DB-01` 一次核對計數、指定情境與工程來源，也能併查提交。任一篩選落空時整批不輸出。

`round` 單獨使用，`commits` 與 `commit-subjects` 擇一。同時篩選兩類路徑可用 `--part scenarios --feature-path 訂單.feature --scenario ORD-02 --part files --file-path tool.sh`，兩個路徑選項各可重複，未篩選的投影保留全部資料。不可混用 `--path`。用 `--path` 時只選 `files` 或 `scenarios` 其中一種。篩選 `files` 並加選 `result` 時，共用的 `dirtyPaths` 只列指定檔案。

## 還原精簡比對

`--compact-rerun` 的 `rerun` 回執以 `verificationPath`、`roundIndex`、`recorded.head` 及 `roundSha256` 定位原輪。雜湊取自解析後 `JSON.stringify(round)` 的 UTF-8 內容，後續追加輪次仍可讀。

```sh
node "<skill 目錄>/scripts/bdd.mjs" verification-round --expand-rerun "<精簡比對回執.json>"
```

- **完整同步表**　依原序輸出 `source`、`target`、`status`、`subject`。`commitMatches.missing` 列零起算索引，`patch`、`subject` 列 `[索引, 目標 SHA]`。其餘為 `same`，兩端均為原 SHA。重複 SHA 依位置保留。
- **只查例外**　加 `--exceptions-only`，只回上述三類例外及各自在原清單的 `index`，保留原順序與標題。原輪索引、HEAD、雜湊不符，或例外索引重複、越界時，以退出碼 2 停止，重新取得對應紀錄。

持有重跑回執 `roundSha256` 時，加 `--round-sha256 <原輪雜湊>`。先驗整輪才選讀明細，即使 HEAD 未變也能攔截內容異動。此值與整份 verification.json 的檔案雜湊不同。

核對工程來源版本時，使用 `--part engineering --check DB-01 --part files --source-files`。可重複指定檢查 ID，依原輪來源自動選取檔案、模式和異動紀錄。舊輪缺來源時先單查 engineering，不猜測路徑。

`--part scenarios` 可加一次 `--role changed` 或 `--role regression`。只按角色查無符合列時回空陣列。指定的路徑與 ID 必須全部在該角色命中，否則整次查詢失敗。

只核對版本用 `--part commit-shas`，回傳 `commits` 完整 SHA 字串陣列，保留原順序與重複列。可重複 `--commit` 限定範圍，與 `commits`、`commit-subjects` 三擇一。
