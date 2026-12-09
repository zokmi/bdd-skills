---
name: bdd-verification-check
description: 比對既有 BDD 驗證輪次與目標工作區，判定 merge、cherry-pick 或跨 repo 同步後哪些結果可沿用、哪些需要重測。
---

# 判定既有驗證能否沿用

在使用者指定的**目標 checkout** 執行，以 `--dir` 指向存有原輪 `verification.json` 的目錄。從本 skill 找到同插件的[共用 CLI](../bdd-local-test/scripts/bdd.mjs)，用其絕對路徑執行。命令只讀取既有紀錄。

```sh
node "<插件根目錄>/skills/bdd-local-test/scripts/bdd.mjs" verification --check --brief-rerun --dir "<原報告目錄>"
```

此命令比對最後一輪。如果指定較早輪，用[輪次讀取](../bdd-local-test/references/verification-round.md)的原檔、零起算索引與完整受測 HEAD 取完整輪次。在工作樹外建立專用暫存資料夾，將該輪以 `{"rounds":[原輪物件]}` 寫入其中的 `verification.json`。於目標 checkout 執行 `verification --check --brief --dir "<暫存資料夾>"`，讓重測回執保留完整提交對照。回報原檔與原索引，用後清理副本。共用指引的 `<skill 目錄>` 指同插件的 `skills/bdd-local-test`。

依[判定表與提交對照](../bdd-local-test/references/verification-check.md)回覆原受測 SHA、目標 SHA、判定與理由。可沿用時保留原輪的通過、失敗、阻塞及未執行數。新需求或斷言另列。需重測時指出受影響路徑、情境或尚待定位的缺口；只問判定就交付此清單，有實測要求再交[本機實測](../bdd-local-test/SKILL.md)。查不到紀錄列 `no-record`，讀檔或命令錯誤另列阻礙與診斷。
