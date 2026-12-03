# 寫入及交接本組結果

在受測 checkout 寫報告及 `verification.json`。v3 核准清單用 `verification --record --brief --capture-revision`。工程組加 `--engineering-assignment <本組 assignment.json>`，每個受派 ID 各給一次 `--engineering-check <id>`，包含阻塞與未執行項。`--passed`、`--failed`、`--blocked`、`--not-run` 合計情境及工程檢查。[驗證回執](verification-record.md) · [報告欄位](reporting.md)

每個 attempt 寫一份 UTF-8 v1 `outputDir/coordination/attempt-<N>/result.json`。複測遞增 attempt 並保留舊檔，輸出留在本機。陣列可為空，只有 Schema 允許的欄位可填 `null`。[結果範例](../assets/examples/result.json) · [result Schema](../schemas/result.schema.json)

| 欄位 | 填寫方式 |
|---|---|
| 身分 | 沿用 `runId`、`groupId`、`attempt`。執行時保存 `approvedPlan.sha256`，有此值就原樣填入 `approvedPlanSha256`。`taskStatus` 為 `completed`、`blocked` 或 `interrupted`，完成可含失敗項。 |
| 受測版本 | `verification.path` 相對本組 `outputDir`，`roundIndex` 用回執的零起算索引。保留 repo、受審及實測 HEAD 與未提交快照供採納核對。無有效紀錄填 `verification: null` 並列 `blockers`。`execution` 記實際工具、版本與網址。純 API 無 UI 前置填 `uiUrl: null`。 |
| 逐項判定 | 情境沿用 `feature`、`id`、`kind`，工程項依核准 ID 各列一筆，有核准的 `expected` 時照錄原文。`passed` 與 `failed` 均填具體 `expected`、`actual`，通過須附同版 `evidence`。`blocked` 填已知阻礙，`not-run` 填尚未執行原因，兩者的 `reason` 都須有實質內容。 |
| 證據 | `artifacts.report`、`artifacts.masking` 及 `evidence` 相對本組 `outputDir`。文字指向有實際觀察的章節，如 `REPORT.md#ss-13`。用完整標題片段或明定的 HTML ID，中文可用原文或 URL 編碼，同名標題依序加 `-1`、`-2`。圖片列入證據並核對遮罩登記，無保留圖片可填 `masking: null`。 |
| 接續 | `modifiedPaths` 相對 repo。`blockers` 列 `reason`、`scenarioIds`、`resolution`。`rerunScenarios` 列 `feature`、`id`、`reason`。`resourceStates` 每個派工資源各填一筆 `{id, released}`，`released` 表示本組已停止使用。 |

交接只回 `runId`、`groupId`、`attempt`、`taskStatus`、結果檔絕對路徑。需介入時加阻礙及下一步，接手者無法讀取原件時才附相關內容。
