# 主代理依就緒狀態批次領取

同一輪可把一次[流程預覽及套用](session-execute.md)放進調度管線，免去兩次 CLI 啟動。原生預熱佇列首輪還能用 `--prepare` 在登記後啟動服務。

多次調度可以直接用 `bdd run session --dir ./run-R1 --run-id R1`。主代理逐行送入 JSON，第一筆可用 `{"seq":1,"action":"schedule","slots":1}`。每收到一行成功回執再決定下一筆，確認後以遞增序號及同一名額帶回 `apply`。遇到中斷先查[執行權與復原狀態](run-recovery.md)，勿重送已發布的操作。

適用可信本機的[共用登記](run-registry.md)。所有參與者已接入、核准版本和[觀察快照](run-observation.md)有效，且主代理確有工作端可派時才套用。缺授權、版本不符或資源衝突的組不會入選。未接入時只回報人工核對。禁止另開登記規避占用。

若派工只包含工程檢查，可在受測儲存庫根目錄啟動 `bdd run session --dir ./run-R1 --run-id R1 --allow-record`。在本管線完成 `start`、更新 running 觀察、取得實測證據後，送入一行逐項結果。請以實際序號、組名、領取編號及完整工程清單取代範例值。

```json
{"seq":4,"action":"record","group":"daily","claimId":"本次領取編號","checks":[{"id":"daily-batch","status":"passed"}]}
```

狀態可用 `passed`、`failed`、`blocked`、`not-run`。記錄限該組首次建立 `verification.json`，等同指定 `verification --record --brief --capture-revision --base HEAD` 與原派工工程來源。成功後將回執的索引寫入結果，更新觀察並依規定結案。情境、混合派工、歷史版本及既有紀錄追加仍用[單步存證](verification-record.md)。禁止同一份結果走兩個入口。

若存證時已有其他寫入者取得檔案鎖，管線會立即停止，保留原鎖與登記。先核對既有結果和寫入者狀態，再決定後續處置。

## 先看本輪決策

```sh
bdd run schedule --dir "<派工根目錄>" --run-id R1 --slots 3 --preview
```

`--slots` 是本輪同時占用上限，含已領取、已開始、中斷待查及尚未釋放的組。省略 `--preview` 仍為唯讀。按核准順序選擇互不衝突的 `selected`。未選入的就緒組數見 `omitted`。有獨立組即可先跑，不等無關測資。

| stage | 主代理下一步 |
| --- | --- |
| dispatch | 核對組別、attempt、assignmentSha256、首項與可用工作端，再用本次 token 領取 |
| prepare | 按 needs 交給資源 owner 查補，同一資源只列一次。超過十項按 [needs](run-needs.md) 分頁 |
| wait | 等現有工作回報。即使已滿額也要查看 firstGap，優先核對待查寫入 |
| blocked | 按 firstGap 的原因和 action 補證或處理中斷 |
| manual、review-plan | 核對全體參與者或重審變動的候選，無可用 token |
| review-results | 各組均完成驗證，仍需彙總證據和獨立審核 |

## 僅主代理套用一次

```sh
bdd run schedule --dir "<派工根目錄>" --run-id R1 --slots 3 --apply "<本次預覽的 token>"
```

token 用於比對本次快照、計畫、名額與登記事件。它不授權業務操作。每組領取前重新核對授權、實際版本、依賴、資源與登記順序。工作端設有 `BDD_HANDOFF_DIR` 時不得套用。

- `claimed` 表示已逐組領取。主代理只將本次 `claims` 內各組的新 claimId 私下交給指定工作端。工作端核對本組原件後接續[調度](run-coordination.md)的 start，不得再 claim。未成功 start 禁止操作。寫入前仍須 begin-write 和查證。
- `partial` 或 `stopped` 回傳結束碼 1。停在 stoppedAt，先前成功的領取繼續占用。逐項核對登記與負責者，回執不明時依[復原](run-recovery.md)處理。不得盲目重派、從歷史紀錄取他人 claimId、逾時解鎖或自動重送寫入。
- 結束碼 2 含無效參數或過期預覽。核實原件後重做預覽。CLI 不會替代理啟動服務、建測資、執行業務或回寫工單。

每次資源就緒、交接、完成或中斷後更新觀察並再執行一次調度。若要合併讀取各組觀察與等待，使用[批次查詢](run-batch.md)。交付時以[整輪分析](run-explain.md)列出首案、末案和未量測區間。
