# 寫入及交接本組結果

在受測工作區記錄本輪報告與 `verification.json`。v3 核准清單使用 `verification --record --brief --capture-revision`。工程組另加 `--engineering-assignment <本組 assignment.json>`，每個派工 ID 各傳一次 `--engineering-check <id>`，包含阻塞與未執行項目。`--passed`、`--failed`、`--blocked`、`--not-run` 合計情境與工程檢查。[驗證紀錄命令與回執](verification-record.md) · [報告欄位與證據](reporting.md)

完成或停止本次 attempt 時，寫入 `outputDir/coordination/attempt-<N>/result.json`（v1、UTF-8）。重測使用新的 attempt，這些本機輸出不加入 Git。空集合填 `[]`；未知或不適用的值填 `null` 並說明原因。首次填寫時可查[結果範例](../assets/examples/result.json)及[result Schema](../schemas/result.schema.json)。

- 身分填本次 `runId`、`groupId`、`attempt`。執行時記下 `assignment.approvedPlan.sha256`（若有），回填同一值至 `approvedPlanSha256`。`taskStatus` 為 `completed`、`blocked` 或 `interrupted`，已完成的派工可含測試失敗。
- `verification.path` 相對本組 `outputDir`，`verification.roundIndex` 取回執的零起算索引。彙總據該輪紀錄核對 repo、受審與實測 HEAD 及未提交內容雜湊。版本不符或無快照的輪次無法採納；無有效紀錄時 `verification` 填 `null` 並在 `blockers` 說明。`execution` 記實際工具、服務版本與網址，純 API 組無 UI 前置時 `uiUrl` 填 `null`。
- 每個派工情境恰好回傳一筆，沿用 `feature`、`id`、`kind`。`status` 為 `passed`、`failed`、`blocked`、`not-run`。失敗填 `expected`、`actual`，阻塞及未執行填 `reason`，通過附同版真實路徑的證據。每個派工的工程檢查 ID 在 `engineeringChecks` 各寫一筆，例如 `{"id":"build-matrix","status":"passed","expected":"矩陣含 Windows 與 Linux","actual":"各產生一個工作","evidence":["REPORT.md#build-matrix"],"reason":null}`。預期值取自核准清單。
- `artifacts.report`、`artifacts.masking` 與 `evidence` 均相對本組 `outputDir`，指向實際存在的本組檔案。文字證據可用有操作與觀察內容的 `REPORT.md#ss-13`。標題有情境名稱時用完整段落片段或穩定的 `<a id="ss-13"></a>`，中文片段可用中文或 URL 編碼，重複標題依序加 `-1`、`-2`。保留的圖片列入 `evidence` 並用 `masking.json` 核對，無持久圖片時 `masking` 可為 `null`。
- `modifiedPaths` 寫 repo 相對路徑。`blockers` 每項含 `reason`、`scenarioIds`、`resolution`；`rerunScenarios` 每項含 `feature`、`id`、`reason`。`resourceStates` 列出每個派工資源，`released` 表示本組已停止使用。主代理以逐項結果計數。中斷時尚未執行者列未執行，已確認前置缺失者列阻塞。

完成通知列本次 `runId`、`groupId`、`attempt`、`taskStatus` 和實際 `result.json` 的絕對路徑。需主代理介入時另列阻塞原因及下一步。主代理能讀取原件時，逐項明細留在檔內；無法存取時，交付原始結果與核對所需的報告、驗證及證據內容。
