# 主代理派工與複核

主代理備契約、採納結果。實測組只收[本組指引](parallel-worker.md)、派工與必要材料。獨立審核者取本輪清單、版本、斷言表及[情境](scenario-reviewer.md)或[範圍](execution-scope-review.md)指引。

## 從核准清單產生派工

先核對[核准清單與送審表](approved-plan-review.md)的版本、情境、選測檔及 PASS 紀錄。已有派工直接複核。新建才依[欄位](parallel-assignment.md)備 template.json，省略由工具產生的 scenarios、engineeringChecks、approvedPlan。按需選[批次建立](dispatch-batch.md)或[單組建立](dispatch-single.md)。

清單 v3，結果 v2，派工與停止確認 v1，均用 UTF-8 JSON。空集合用 `[]`，未知或不適用填 `null` 並註明原因。範例換本輪實值。帳密只引來源，勿記密碼、token、完整連線字串或個資。

## 派工前核對

在受測環境以本輪清單執行，每組只傳採用的 attempt，重複 `--assignment` 覆蓋全組。

```sh
node "<skill 目錄>/scripts/bdd.mjs" parallel-plan --brief --plan "<本輪>/approved-plan.json" --assignment "<組>/coordination/attempt-1/assignment.json"
```

工作區版本核對完成、結束碼 0、issueCount 為 0 且 approvedPlan.sha256 符合 PASS 紀錄，才依[批次與相依順序](parallel-scheduling.md)派工。結束碼 1 先查 firstIssue，需全部 issues 才去掉 --brief 重查。2 查 stderr。Windows 可[還原回執](parallel-dispatch-receipt.md)。

情境與工程項各回[一筆結果](parallel-worker-result.md)。主代理[彙總採納](parallel-summary.md)，停止時核對[資源釋放](parallel-resource-release.md)。
