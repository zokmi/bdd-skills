# 同一輪的唯讀批次查詢

需要一起看派工、待辦與耗時時，將查詢存成 UTF-8 JSON 一般檔案，例如 `queries.json`，再從可信本機執行。

```sh
bdd run batch --dir "<派工根目錄>" --run-id R1 --file queries.json
```

```json
{
  "version": 1,
  "runId": "R1",
  "operations": [
    { "id": "ready", "action": "next", "args": ["--brief"] },
    { "id": "pending", "action": "resume", "args": ["--preview", "--brief", "--limit", "3"] },
    { "id": "time", "action": "timing", "args": ["--brief", "--stats"] },
    { "id": "line", "action": "report" }
  ]
}
```

- `runId` 須與命令列相同。`operations` 至少一筆，每筆 `id` 須為唯一、前後無空白的非空字串。`args` 是字串陣列，省略視為空陣列。選項和值分開寫，勿夾帶帳密、原始業務資料或額外欄位。
- `action` 限 [status、next、summary](run-query.md)、[resume](run-recovery.md)（必加 `--preview`）、[timing、report](run-insights.md)。沿用各指令的選項規則。`--dir`、`--run-id`、`--file` 僅在外層指定。無法執行 shell、巢狀批次、領取或寫入。
- 先驗整份清單與選項，再於同一程序依序查詢同一份快照。清單錯誤、無法載入快照，或輸出前發現原件、時效或登記簿變動時，整批以結束碼 2 停止，不輸出部分回執。核對[本輪快照](run-observation.md)後重查。

## 解讀回執

單份 JSON 包含 `schemaVersion`（1）、`runId`、`approvedPlanSha256`、`status`、`counts`、`elapsedMs`、`results`。先核對本輪與候選，再按清單順序讀取各筆 `id`、`action`、`code`、`elapsedMs`。有輸出時 `output` 保留單筆查詢的 JSON，僅 `report` 為 Markdown 字串。非零結束碼另附 `error`。例如某筆指定未知組別會記為 2，其餘查詢照常執行。

整批取最高結束碼。0 表示查詢成功，1 表示契約異常或須重審，2 表示輸入、身分或一致性錯誤。只有全部為 0 時 `status` 才是 `ok`，否則為 `failed`。`counts.total`、`succeeded`、`failed` 統計查詢筆數。即使全部查詢成功，仍須按原件核實驗收與[領取權](run-coordination.md)。

`elapsedMs` 以毫秒計，單筆只計本次查詢，整批另含清單驗證、快照載入及最後重驗。這些數字不含啟動程序、輸出傳輸或業務實測耗時。
