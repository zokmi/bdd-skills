# 寫入及交接本組結果

在受測 checkout 寫報告與 `verification.json`。v3 核准清單執行 `verification --record --brief --capture-revision`；工程組加 `--engineering-assignment <本組 assignment.json>`，以 `--engineering-check <id>` 逐一列出派工 ID，含阻塞及未執行。`--passed`、`--failed`、`--blocked`、`--not-run` 合計情境與工程檢查。[驗證回執](verification-record.md) · [報告欄位](reporting.md)

完成或停止 attempt 時寫 `outputDir/coordination/attempt-<N>/result.json`（v1、UTF-8）。重測另開 attempt，本機輸出不加入 Git。空集合填 `[]`，未知或不適用填 `null` 並說明。[結果範例](../assets/examples/result.json) · [result Schema](../schemas/result.schema.json)

| 欄位 | 填寫與核對 |
|---|---|
| 身分 | 本次 `runId`、`groupId`、`attempt`。有 `assignment.approvedPlan.sha256` 則在執行時記下，原值回填 `approvedPlanSha256`。`taskStatus` 用 `completed`、`blocked`、`interrupted`；派工完成可含測試失敗。 |
| 驗證與執行 | `verification.path` 相對本組 `outputDir`，`verification.roundIndex` 取回執零起算索引。彙總比對 repo、受審與實測 HEAD、未提交內容雜湊；版本不符或缺快照無法採納。無有效紀錄填 `verification: null` 並列 `blockers`。`execution` 記實際工具、服務版本與網址；純 API 無 UI 前置填 `uiUrl: null`。 |
| 逐項結果 | 每個情境各一筆，沿用 `feature`、`id`、`kind`。每個工程 ID 在 `engineeringChecks` 各一筆，預期取自核准清單。`status` 用 `passed`、`failed`、`blocked`、`not-run`。通過附同版真實證據；失敗填 `expected`、`actual`；阻塞或未執行填 `reason`。中斷時仍區分尚未執行與已確認前置缺失。主代理逐項計數。 |
| 證據 | `artifacts.report`、`artifacts.masking`、`evidence` 都是相對 `outputDir` 的本組實際檔案。文字可連有操作與觀察的 `REPORT.md#ss-13`。標題含情境名稱用完整片段或穩定的 `<a id="ss-13"></a>`；中文可用原文或 URL 編碼，重複標題加 `-1`、`-2`。保留圖片列入 `evidence` 並以 `masking.json` 核對，無持久圖片可填 `masking: null`。 |
| 異動與接續 | `modifiedPaths` 填 repo 相對路徑。`blockers` 每項含 `reason`、`scenarioIds`、`resolution`；`rerunScenarios` 含 `feature`、`id`、`reason`。`resourceStates` 列每個派工資源，`released` 表示本組已停止使用。 |

工程檢查範例：`{"id":"build-matrix","status":"passed","expected":"矩陣含 Windows 與 Linux","actual":"各產生一個工作","evidence":["REPORT.md#build-matrix"],"reason":null}`。

完成通知只需本次 `runId`、`groupId`、`attempt`、`taskStatus` 及 `result.json` 絕對路徑。需介入時列阻塞原因及下一步。接手者無法讀原件才附原始結果與核對所需的報告、驗證及證據內容。
