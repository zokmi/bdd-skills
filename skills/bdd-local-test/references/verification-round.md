# 依回執選讀驗證輪次

從同一份回執取得 `verificationPath`、零起算的 `roundIndex` 與受測 SHA。寫入回執使用 `head`，含 `commitExceptions` 的比對回執使用 `recorded.head`。在本機執行下列命令，只將 stdout 的結果交給接手者。

```sh
node "<skill 目錄>/scripts/bdd.mjs" verification-round --file "<verificationPath>" --index "<roundIndex>" --head "<受測 SHA>" --part commits
```

只核對四項通過、失敗、阻塞與未執行計數時，用 `--part counts` 取得原輪次的 `result`、`roundIndex` 與 `head`。舊紀錄沒有 `result` 時維持省略，不能判定全通過。

填寫版本表時用 `--part result` 讀取該輪時間、repo、分支、基準、四項計數、異動路徑、受測版本快照資訊（`revision`）與備註。

交接上批快照或排查快照不可讀時，用 `--part snapshot` 取得該輪的 repo、紀錄時間與原始 `worktreeSnapshot`（含受測 HEAD、tree、單號、輸出目錄與本機 ref）。舊輪缺少快照時維持省略；實際 Git 物件與引用由後續選測核對。

報告只列 SHA 與標題時，`--part commit-subjects` 依原順序回傳每筆提交的 `sha`、`subject`，重複的提交也保留。舊輪次缺少的欄位維持省略。

抽查提交時可用 `--part commit-subjects --commit "<完整 SHA>"`，需要原始欄位時用 `--part commits`。可重複指定 `--commit`，支援 40 或 64 位 SHA，保留紀錄內每筆符合項目的順序。任一 SHA 找不到時以結束碼 2 停止。

`commits` 保留該輪每筆 commit 的原始順序及欄位，供還原例外對照。`--part scenarios` 讀取情境；只核對特定 Feature 時可重複加 `--path "<原紀錄 Feature 路徑>"`，依原序保留每個符合項目的角色、ID 與版本，任何指定路徑未記錄時整批停止。`files` 讀取檔案版本、模式、範圍、比較基準（`base` 與 `baseRef`）及異動路徑，`engineering` 讀取工程檢查 ID 與來源。抽查特定工程項目時用 `--part engineering --check "<ID>"`，可重複指定。各欄仍依紀錄順序，任何 ID 未登記就停止。舊輪次缺少來源時仍保留原狀。各投影均附 `roundIndex` 與 `head`，舊紀錄缺少的欄位維持省略。抽查個別檔案時，在 `--part files` 後逐次加入 `--path "<原紀錄的 repo 相對路徑>"`。只輸出所選檔案的原雜湊、模式與異動狀態，已記錄的刪除值保留 `null`；任一路徑未記錄時整批停止。省略 `--part` 或指定 `round` 可取得完整單輪。索引或 HEAD 不符時命令以結束碼 2 停止。

## 還原精簡比對

`--compact-rerun` 的 `rerun` 回執以 `verificationPath`、`roundIndex`、`recorded.head` 和 `roundSha256` 識別受測輪次。雜湊取自解析 JSON 後該輪 `JSON.stringify(round)` 的 UTF-8 內容。後續追加輪次仍可讀取原輪。索引、HEAD 或雜湊無法核對時，停止還原並重新取得對應紀錄。

`commitMatches.missing` 列缺少對應的索引。`patch` 與 `subject` 各列 `[索引, 目標 SHA]`。其餘索引代表 `same`，來源與目標均為原 SHA。每個索引指向原清單的一筆，重複的 SHA 也依位置保留。需要完整明細時可執行以下命令。

```sh
node "<skill 目錄>/scripts/bdd.mjs" verification-round --expand-rerun "<精簡比對回執.json>"
```

排查 `missing`、`subject` 與 `patch` 的原提交標題和位置時，在上述命令加 `--exceptions-only`。輸出只包含這些例外，附原輪次的零起算 `index`，按原順序排列。完整同步對照表沿用上述命令。

回傳依原清單排序的 `source`、`target`、`status` 與 `subject`。回執與原輪次不符、對照索引重複或越界時，以結束碼 2 停止。
