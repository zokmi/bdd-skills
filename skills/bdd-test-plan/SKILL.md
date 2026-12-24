---
name: bdd-test-plan
description: 依 diff、issue 回饋或驗收範圍規劃 BDD 選測、工程檢查與證據。
---

# 規劃本輪 BDD 選測

同類 UI 先排[代表列](../bdd-local-test/references/ui-first-row.md)。

交[審核結果](../bdd-local-test/references/review-result.md)及[失敗明細](../bdd-local-test/references/review-failure.md)。

固定 repo、基準與候選（含未提交差異），對照本批或整單驗收條件。依[品質閘門](../bdd-local-test/references/quality-gate.md)查靜態結果、模組映射、共用依賴與風險，選 FAST、TARGETED 或 FULL。缺映射、靜態結果或影響範圍時列阻塞與缺件。

- 同單新回饋依[本批選測](../bdd-local-test/references/quality-gate-batch.md)比對上批驗證快照或調整前基準，列本批與必要回歸。整單或無單號依[對應規則](../bdd-local-test/references/quality-gate-issue.md)。純工程變更依[工程檢查](../bdd-local-test/references/quality-gate-engineering.md)列可驗證的檢查 ID。
- 以插件內的 [bdd.mjs](../bdd-local-test/scripts/bdd.mjs) 在受測 repo 跑 `quality-plan --preview-output <新檔> --brief`，存於 repo 外或 Git 已忽略處。先查 `bddStatus`、靜態結果與計數，exit 0 仍可能是 `BLOCKED`。需明細再按[預覽回執](../bdd-local-test/references/quality-plan-preview.md)帶雜湊選讀，已知版本加 `--expect-head`。
- 依[送審規劃](../bdd-local-test/references/scenario-planning.md)列選入與略過理由、ID、前置、操作、預期、手段與證據。有規則時用[自動查漏](../bdd-local-test/references/scenario-gaps.md)比對。僅規劃時交候選、依據及待審缺口，不實測。

正式送審時依[核准清單格式](../bdd-local-test/references/approved-plan-review.md)固定 v3 清單、受測版本與原件 SHA-256。同單批次用 `--run-id`、`--output` 產生 selection 引用；預覽回執僅供檢視。獨立審核 PASS 後，已授權的[本機實測](../bdd-local-test/SKILL.md)沿用原清單、同版 SHA 與審核結論；候選或範圍變更時重新送審。
