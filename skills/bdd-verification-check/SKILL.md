---
name: bdd-verification-check
description: 比對既有 BDD 驗證輪次與目標工作區，判定 merge、cherry-pick 或跨 repo 同步後哪些結果可沿用、哪些需要重測。
---

# 判定既有驗證能否沿用

在目標版本重跑[設計覆蓋檢查](../bdd-local-test/references/design-check.md)。涉及外觀時另查[量測證據](../bdd-local-test/references/ui-style-verification.md)，缺項不得沿用為通過。

判定需重測或缺件時，保留原判定。交[審核結果](../bdd-local-test/references/review-result.md)及[失敗明細](../bdd-local-test/references/review-failure.md)。

在使用者指定的**目標 checkout** 執行，以 `--dir` 指向存有原輪 `verification.json` 的目錄。從本 skill 找到同插件的[共用 CLI](../bdd-local-test/scripts/bdd.mjs)，用其絕對路徑執行。命令只讀取既有紀錄。

```sh
node "<插件根目錄>/skills/bdd-local-test/scripts/bdd.mjs" verification --check --brief-rerun --dir "<原報告目錄>"
```

預設比對最後一輪。指定輪次時，在同一命令加 `--index <零起算索引> --head <完整受測 SHA>`，直接比對原檔。依回執的 `verificationPath` 與 `roundIndex` 追溯，需明細才[選讀原輪](../bdd-local-test/references/verification-round.md)。回執含 `roundSha256` 時加 `--round-sha256` 核對原輪。多檔按檔重複 `--feature-path` 和對應的 `--scenario`。只需確認範圍時用 `--part inventory`，核對通過數加 `--part counts`，只比對提交清單用 `--part commit-shas`。工程來源與版本用 `--part engineering --check <ID> --part files --source-files`。同查情境與檔案時，用 `--part scenarios --feature-path <Feature> --scenario <ID> --part files --file-path <路徑>` 一次取回。限定角色加 `--role changed` 或 `--role regression`。命中列可能包含其他 ID，核對時以指定 ID 和角色為準。共用指引的 `<skill 目錄>` 指同插件的 `skills/bdd-local-test`。

依[判定表與提交對照](../bdd-local-test/references/verification-check.md)回覆原受測 SHA、目標 SHA、判定與理由。可沿用時保留原輪的通過、失敗、阻塞及未執行數。新需求或斷言另列。需重測時指出受影響路徑、情境或尚待定位的缺口；只問判定就交付此清單，有實測要求再交[本機實測](../bdd-local-test/SKILL.md)。查不到紀錄列 `no-record`，讀檔或命令錯誤另列阻礙與診斷。
