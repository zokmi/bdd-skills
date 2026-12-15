# 建立核准清單與送審表

交[審核結果](review-result.md)及[失敗明細](review-failure.md)。

新核准清單使用 v3，空集合用 `[]`。未知或不適用的值用 `null` 並說明原因。憑證僅提供已授權的取得位置，檔案中不得包含密碼、token、完整連線字串或個資。

送審、建立派工與派工前檢查都會從受測工作區核對 `feature` 與情境編號。`verification --record` 也會核對明列的 `<檔案>::<編號>`；使用歷史 `--head` 時讀取該 commit 的情境檔。請使用標在情境標題上的編號。若工具無法辨識標題，請依情境格式核對並修正；只出現在註解、步驟或文件字串的文字不能當作情境。

規劃時將本輪所有實測組、情境及逐項斷言寫入本機 `approved-plan.json`。每個情境指定一個負責組，`repo` 填該組受測工作區的絕對路徑。對同一情境採用多種驗證手段時，每個可判定的結果各寫一筆斷言。同單回饋使用 `scope: "batch"`，將本批 `quality-plan --run-id … --output …` 回傳的引用原樣放入 `selections`。各組共用同一個 `runId`，每個受測候選提供對應的選測檔。整單驗收或無單號的獨立任務使用 `scope: "non-batch"` 並省略 `selections`。[單組核准清單範例](../assets/examples/approved-plan.json)

1. 對每個受測 checkout 根目錄執行 `--revision`，將回傳的完整物件填入對應組別的 `revision`。`head` 為實際 commit，乾淨工作區的 `dirtySha256` 為 `null`；有異動時，此值涵蓋 Git 暫存區、工作樹變更與未被忽略的未追蹤檔。將本輪清單、派工檔及報告放在既有 Git 忽略的執行輸出目錄或 checkout 外，避免這些檔案本身改變受審內容。
2. 以 `--report --output` 核對選測檔 SHA-256、批次、受測版本、Feature 路徑與情境 ID，將完整逐項表寫入本輪新檔。主代理用工具把該檔原文插入 `REPORT.md` 的[預計驗證項目](../assets/REPORT-template.md#預計驗證項目)，交接用 JSON 回執中的 `reportPath` 與 `approvedPlan`。獨立審核者讀完整表格、清單原檔、選取理由與適用的工程檢查，記錄 PASS 對應的清單路徑及 SHA-256。候選版本、未提交內容或範圍變更時，重新擷取版本、另存新清單並複審。省略 `--output` 時，表格會印至 stdout。

```sh
node "<skill 目錄>/scripts/bdd.mjs" parallel-plan --revision "<受測 checkout 根目錄>"
node "<skill 目錄>/scripts/bdd.mjs" parallel-plan --plan "<本輪>/approved-plan.json" --report --output "<本輪>/review-table.md"
```

清單通過獨立審核後，依[從核准清單產生派工](parallel-bdd-contract.md#從核准清單產生派工)準備各組模板並核對派工回執。
