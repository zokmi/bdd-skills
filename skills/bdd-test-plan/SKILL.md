---
name: bdd-test-plan
description: 依候選 diff、issue 回饋或指定驗收範圍規劃 BDD 選測，交付情境與工程檢查、選入與略過理由、證據要求及待審缺口。
---

# 規劃本輪 BDD 選測

固定受測 repo、基準與候選（含未提交差異），對照本批回饋或整單驗收條件。依[品質閘門](../bdd-local-test/references/quality-gate.md)查靜態檢查結果、模組映射、共用依賴與風險後選 FAST、TARGETED 或 FULL。缺映射、靜態結果或影響範圍時，保留實際阻塞與待補資料。

- 同單新回饋依[本批選測](../bdd-local-test/references/quality-gate-batch.md)比對上批驗證快照或調整前基準，列本批與必要回歸。整單或無單號依[對應規則](../bdd-local-test/references/quality-gate-issue.md)。純工程變更依[工程檢查](../bdd-local-test/references/quality-gate-engineering.md)列可驗證的檢查 ID。
- 參考文件命令中的 `<skill 目錄>` 是插件內的 `skills/bdd-local-test`。從受測 repo 使用同一支 [bdd.mjs](../bdd-local-test/scripts/bdd.mjs)。檢視候選用 `quality-plan --preview-output <新檔> --brief` 搭配該範圍的基準及選項，把新檔放在 repo 外或 Git 已忽略的位置。依[預覽回執](../bdd-local-test/references/quality-plan-preview.md)的 `bddStatus`、計數與缺口選讀明細，exit 0 也可能是 `BLOCKED`。用 `--read-preview` 帶回執雜湊，已知受測版本加 `--expect-head <完整 SHA>`。缺回執計數才加 `--section counts`，只看路徑用 `--section features`，分工估量用 `--section feature-counts`（含全案計數），查個別情境加 `--feature`。依缺口併查 `--section blockers` 或 `--section unmatched --group-unmatched`，需工程項才加 `--section engineering-checks --check <ID>`。
- 依[送審前規劃](../bdd-local-test/references/scenario-planning.md)逐項交代選入與略過理由、情境或工程 ID、必要前置、操作、預期、手段及證據。缺情境時定位需補的需求和模組。只要計畫即交付候選範圍、依據與待審狀態，產品實測留待執行。

正式送審時依[核准清單格式](../bdd-local-test/references/approved-plan-review.md)固定 v3 清單、受測版本與原件 SHA-256。同單批次用 `--run-id`、`--output` 產生 selection 引用；預覽回執僅供檢視。獨立審核 PASS 後，已授權的[本機實測](../bdd-local-test/SKILL.md)沿用原清單、同版 SHA 與審核結論；候選或範圍變更時重新送審。
