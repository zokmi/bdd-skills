# 保存本組結果

在受測 checkout 寫報告與 `verification.json`。v3 用 `verification --record --brief --capture-revision`。工程項加[工程參數](worker-evidence.md#工程檢查)。`--passed`、`--failed`、`--blocked`、`--not-run` 合計情境和工程項。[回執](verification-record.md) · [報告](reporting.md)

本機寫 UTF-8 v2 `outputDir/coordination/attempt-<N>/result.json`。複測遞增 attempt，保留舊檔。陣列可空，null 依[Schema](../schemas/result.schema.json)。[範例](../assets/examples/result-v2.json)

- 沿用 `runId`、`groupId`、`attempt`。執行時將既有 `approvedPlan.sha256` 原填 `approvedPlanSha256`。`taskStatus` 選 `completed`、`blocked` 或 `interrupted`，完成可含失敗。
- `verification.roundIndex` 取回執零起算索引。保留 repo、受審及實測 HEAD、未提交快照。無有效紀錄填 `verification: null` 並列 `blockers`。`execution` 記實際工具、版本、網址，純 API 無 UI 前置填 `uiUrl: null`。
- 情境依 `feature`、`id`、`kind`，工程依核准 ID 各一筆。`passed`、`failed` 均填具體 `expected`（核准原文）、`actual`，均附同版 evidence，失敗填[明細](failure-details.md)。`blocked`、`not-run` 均填具體 `reason`。
- `verification.path`、`artifacts.report`、`artifacts.masking`、`evidence` 相對本組 `outputDir`。文字連實際觀察段如 `REPORT.md#ss-13`，圖片、重名標題或自訂錨點查[定位規則](worker-evidence.md#證據定位)。無圖可填 `masking: null`。
- `modifiedPaths` 相對 repo。`blockers` 列 reason、scenarioIds、resolution，`rerunScenarios` 列 feature、id、reason。`resourceStates` 每個資源填 {id, released}，本組停止使用才填 true。

交接只回 `runId`、`groupId`、`attempt`、`taskStatus`、結果檔絕對路徑。需介入加阻礙及下一步，原件不可讀才節錄。
