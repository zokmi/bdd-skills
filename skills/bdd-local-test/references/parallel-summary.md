# 主代理彙整各組實測結果

## 主代理採納條件

- 工具逐組核對契約、派工身分、repo、HEAD、服務版本與網址。先查情境集合、kind、工程檢查與 verification 計數，再查修改權、歷史 Feature、證據隔離與圖片遮罩雜湊。
- 缺漏或不可採納列未執行。不同 repo／版本分列，linked worktree 同 Feature 與 ID 去重。跨組重複、多版本或 dirty 工作區須人工處理。
- `eligibleForReview=true` 表示所有項目通過且可送審。主代理仍須審閱證據、資料庫安全、依賴解除、服務現行版本與最終整合。all pass 與 issue 回寫授權依原流程。`resource-release` 只驗格式，重啟或清理前依[停止確認](parallel-resource-release.md)核對 requestId、停止要求與實際釋放。

## Schema 與唯讀彙整

需要 Node.js 與 Git。[assignment](../schemas/assignment.schema.json)、[result](../schemas/result.schema.json)、[resource-release](../schemas/resource-release.schema.json) 為自包含 draft 2020-12 Schema。[核准清單 Schema](../schemas/approved-plan.schema.json) 共用派工情境欄位，`parallel-plan`、`parallel-summary` 使用內附驗證器。

每組只傳採用的 attempt。工具讀核准清單、派工檔、同目錄的 `result.json` 及引用的紀錄與證據。`--output-dir` 須為新目錄且與各組輸出互不包含。建立彙總時寫入完整 `summary.json` 與 `SUMMARY.md`。選讀既有原件只帶路徑、雜湊與查詢選項，不指定輸出目錄。

```sh
node "<skill 目錄>/scripts/bdd.mjs" parallel-summary --brief --plan "<本輪>/approved-plan.json" --assignment "<A組輸出>/coordination/attempt-1/assignment.json" --assignment "<B組輸出>/coordination/attempt-1/assignment.json" --output-dir "<本輪輸出>/summary-R1"
```

PowerShell 沿用派工參數。新工作階段從本輪目錄依[已存回執](parallel-dispatch-receipt.md#讀取已保存的派工路徑)還原 UTF-8 設定、`$cli`、`$plan` 與 `$files`。複測先替換該組採用的 attempt，再展開 `$assignmentArgs`。

```powershell
node $cli parallel-summary --brief --plan $plan @assignmentArgs --output-dir ./summary-R1
```

| 核對目的 | 最小可用輸出 |
| --- | --- |
| 送審 | 結束碼 0 只代表採納通過。讀 `--brief` 的 `eligibleForReview` 與 `counts`。 |
| 診斷 | 結束碼 1 時，`issueCount` 一筆讀 `firstIssue`，多筆讀 `SUMMARY.md` 的 `## Adoption issues` 至檔尾。結束碼 2 查 stderr。 |
| 複測 | 採納通過後讀 `nonPassing` 各組 `result` 與 `items`，依 `groupId`、`kind`、`feature` 或工程 `path`、`id`、`status` 定位。最多三項，`omitted` 表示剩餘筆數。事先需要全列用 `--all-non-passing`。 |
| 已有回執 | 用 `runId` 確認輪次。從 `summaryPath` 指向的 JSON 擷取 `issues` 或按 `status` 篩選 `scenarios`、`engineeringChecks`，免重跑。省略精簡選項時 stdout 也輸出完整 JSON。 |

| 提供的派工與清單 | 可核對的範圍 |
| --- | --- |
| 新派工 | 省略 `--plan` 仍讀派工綁定的清單。漏交整組會列組名、缺少情境記未執行、`eligibleForReview=false`。全部缺少時只傳 `--plan` 與 `--output-dir` 即可產生缺項摘要。 |
| 歷史派工 | v1 派工沿用原指令，只核對所列派工檔。歷史彙總可讀 v1／v2 核准清單與當時紀錄。重新派工使用經審核的 v3 清單，v3 批次彙總一併提供受審選測檔。 |

獨立整合測試會建立及清除唯一的暫存 Git fixture，與產品及服務隔離。

```sh
node --test "<skill 目錄>/tests/parallel-contracts.test.mjs" "<skill 目錄>/tests/parallel-summary.test.mjs"
```

## 分頁讀取既有彙總

只需前幾筆未通過項目時，可用 `--limit 5` 代替 `--brief` 的預設三筆。先列情境再列工程項目，略過已通過項目。不可同時要求 `--all-non-passing`。

建立時指定 `--limit` 可一併取得 summary.json 的 sha256。後續用 `parallel-summary --read-summary <summaryPath> --sha256 <sha256> --offset 3 --limit 3` 唯讀下一頁。offset 從零起算，只計未通過列。此查詢不重驗現況，原件變更時停止。

有採認問題時，`--read-summary` 的 offset 與 limit 改以問題列計算，回傳 issues、omitted 並維持退出碼 1。先解決採認問題，不把這份結果當作已通過。讀取時核對格式、各狀態筆數及可審核標記。

沒有採認問題時，加 `--status failed`、`--status blocked` 或 `--status not-run` 精準取回一種狀態。offset 與 omitted 僅計該狀態，counts 保留全案數量。

例如 `parallel-summary --read-summary <summaryPath> --sha256 <sha256> --group A --status blocked --limit 5` 只取 A 組前五筆阻塞。若仍有 omitted，沿用同一組別、狀態及雜湊，以本頁 offset（省略時為零）加已取項目筆數作下一頁起點。

按組複測時，`--read-summary` 可重複加 `--group A --group B`，也能搭配 `--status`。matchedCount 與分頁只計所選範圍，counts 仍是全案。任一組不明或採認問題未排除時停止。

只需安排各組複測時，用 `--read-summary` 搭配雜湊和 `--group-counts`，按組列出四種結果數量。可加 `--group` 限定組別，全案 counts 保留。與明細分頁或狀態篩選分開使用。
