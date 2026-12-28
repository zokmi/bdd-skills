---
name: bdd-evidence-archive
description: 依指定單號或主題查詢 BDD 封存，建立或還原本機 ZIP、維護歷史封存，並預覽或依授權清理已有可驗證副本的工作區證據。
---

# BDD 證據封存

以使用者指定的 repo、單號、主題或 ZIP 定位資料。使用同一插件的[共用 CLI](../bdd-local-test/scripts/bdd.mjs)。下列參考指引中的 `<skill 目錄>` 指向插件內的 `skills/bdd-local-test`；從受測 repo 執行時傳入 CLI 的絕對路徑。

| 本次要求 | 執行與交付 |
|---|---|
| 查舊封存或附件 | 用 `archive-index --list --repo <repo> --brief` 查封存庫，可併用 `--issue <單號>`、`--topic <主題>`。共用庫可能有其他 repo 的同名主題，依[索引指引](../bdd-local-test/references/archive-index.md)重複指定 `--entry` 一次核對各候選的來源後再交付。無命中或來源待確認時說明範圍。 |
| 建立本機封存 | 依[封存建立流程](../bdd-local-test/references/archive.md#封存)核對報告、輪次與適用證據，封存庫設於所有受測 worktree 外。交付 ZIP 路徑、SHA-256 與索引狀態。只要求本機封存時到此交付。 |
| 還原或維護指定 ZIP | 依[還原與維護](../bdd-local-test/references/archive-maintenance.md)選對應命令。還原用 `extract --archive <zip> --to <目標目錄>`，保留相衝突的既有檔案，回報還原結果或衝突路徑。匯入、搬移、重壓及標記狀態各依指定操作辦理。 |
| 預覽可清理證據 | 用 `prune --repo <repo> --topic <完整主題目錄名>`。列哪些證據保留、哪些可清、涵蓋它們的封存與原因。省略 `--topic` 會掃所有主題。預覽完成即交付。 |
| 執行清理 | 已授權清理指定主題時，依[副本與清理核對](../bdd-local-test/references/archive-cleanup.md)核實預覽項目、可取回的副本及適用的 issue 交付，再執行 `prune --repo <repo> --topic <同一完整主題目錄名> --apply`。依實際結果回報，保留 Git 已追蹤證據及無法核實的項目。 |

新一輪驗證截圖不進封存或 prune 流程。issue 更新完成且線上回覆審核 PASS 後立即刪除該階段所有本機截圖，依[現行收尾](../bdd-local-test/references/closeout-cleanup.md)。詢問同步後能否沿用驗收結論時，依[既有驗證比對](../bdd-verification-check/SKILL.md)查指定版本與原輪。
