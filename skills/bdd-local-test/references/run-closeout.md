# 從選測到整輪送審

主控使用已安裝的 `bdd`。本輪目錄須獨立，若放在受測工作樹內請使用 Git 忽略的目錄。下列命令以 R1 和既有 DIR 示範。

## 先核對範圍

```text
bdd run plan --dir DIR --run-id R1 --group daily --selection DIR/selection.json --preview
bdd run plan --dir DIR --run-id R1 --group daily --selection DIR/selection.json --assertions DIR/assertions.json --output DIR/approved-plan.json
bdd run plan --dir DIR --run-id R1 --preview
```

單組候選讀取同輪 batch 選測原件。純工程檢查沿用 engineeringChecks，可省略 `--assertions`。有情境時，斷言表須包含 runId、原始選測檔的 selectionSha256 和符合 v3 approved-plan 群組契約的 scenarios 陣列。缺表回傳 missing-assertions 與待補 ID，禁止推定斷言。輸出固定為新建的 approved-plan.json，須另交獨立審查。

已有多組計畫時直接用第三行，核對候選版本、選測、組別與派工缺口。審查前為 review-required。派工後 planned 只代表可讀取計畫，檢查 groups、dependsOn 和 gaps 再按 [調度流程](run-schedule.md) 決定下一步。沒有授權、觀察或資源證明時不可操作。

## 調度、執行與結案

1. 核准後由主控建立本輪派工及登記，查核 [環境、測資和執行清單](workflow-cli.md)。以 `bdd run schedule --dir DIR --run-id R1 --slots 1 --preview` 取得派工預覽。套用本次 token 後，工作端逐組 start，或沿用 session／pipeline 的領取及啟動流程。
2. 只執行已授權的批次，寫入中斷先回查。逐組保留 verification.json、REPORT.md、附件及 result.json。確認停止、釋放並更新觀察後，工作端仍用 `bdd run finish --dir DIR --run-id R1 --group daily --claim-id ID`。
3. 主控執行 `bdd run finish --dir DIR --run-id R1 --preview`。依 groups 與 cleanup 查看每案及待查項目。not-run 包含無法驗證的項目，數量不得視為成功。未結案、缺證、跨版本、未釋放或登記不一致時不發 token。
4. 核對草稿後用 `bdd run finish --dir DIR --run-id R1 --apply TOKEN`。重新檢查本輪計畫、觀察、登記、版本、結果及附件，僅新建 RUN-REPORT.md。原件變動須重新預覽，已有草稿不覆寫。每案 evidencePointer 指向該組該次 result.json 的 JSON Pointer。
5. 主控保留原件，另交獨立結果審查。eligibleForReview 僅代表結構可送審。命令不代替驗收、不自動清理、不對外回寫。用 `bdd run explain --dir DIR --run-id R1` 檢查執行耗時，另計預覽、保存草稿及人工審查時間。

預設唯讀，結束碼 0 表示請求成功，1 表示有待處理項目，2 表示選項、輸入或套用不成立。
