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

## 多輪共用一個 CLI 程序

主控可用 `bdd run pipeline --rounds 2 --queue JSON --closeout`，視需要加上原有工作流程及授權參數。佇列為 2 至 8 筆 `{dir,runId,approvedPlanSha256}`，每輪一組。摘要取自已審核的計畫，須為 64 位小寫十六進位。未指定 `--closeout` 時沿用原佇列與群組結案流程。

每行送出一個 JSON 物件，先核對回執的 runId、seq、code 及結果，才送下一行。以下為不含工作流程時的範例。請以本輪回執取代示意值，並在 dispatch 後完成已授權操作、存證、釋放及更新觀察。

```jsonl
{"runId":"R1","seq":1,"action":"init"}
{"runId":"R1","seq":2,"action":"plan"}
{"runId":"R1","seq":3,"action":"schedule","slots":1}
{"runId":"R1","seq":4,"action":"dispatch","slots":1,"group":"daily","apply":"調度預覽權杖"}
{"runId":"R1","seq":5,"action":"finish","group":"daily","claimId":"領取碼"}
{"runId":"R1","seq":6,"action":"closeout"}
{"runId":"R1","seq":7,"action":"closeout","apply":"本輪整輪預覽權杖"}
```

- init 後完成派工登記。搭配預熱時首輪插入 prepare，驗明服務後才送 plan。搭配工作清單時在 dispatch 後插入 execute 預覽與套用，依需要加入 record，各封包依序編號。
- plan 沿用計畫重驗，僅接受核准摘要相符且唯一組別 ready。schedule 重新核對，dispatch 仍需帶回調度預覽權杖。
- 群組 finish 後卸下本輪授權並回傳分析。主控核對 closeout 的草稿、清理狀態及 eligibleForReview，再以同輪 result.token 確認保存。套用重新驗證所有原件，收到 draft-saved 才可用下一輪的 runId 從序號 1 開始。失敗或中斷先查回已完成的登記及草稿，禁止盲目重送。
- profile 記到群組 finish，包含 plan。整輪耗時另以外層時鐘量至草稿保存，保留預覽和保存分項。兩輪共用一次啟動，事前選測與獨立審查另計。
