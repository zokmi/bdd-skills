# 批次建立

templates.json 每個核准組一份模板，如 `["templates/ui.json","templates/api.json"]`，相對模板清單目錄。各 outputDir 填新批次下 `groups/<組目錄>` 的絕對路徑，批次目錄交工具建立。

```sh
node "<skill 目錄>/scripts/bdd.mjs" parallel-plan --plan "<本輪>/approved-plan.json" --templates "<本輪>/templates.json" --dispatch-order --output-dir "<本輪>/dispatch-R1"
```

發布前驗模板、組別、Feature、情境、清單、選測檔與各 checkout 版本。只取成功回執中的 `groups/<組目錄>/coordination/attempt-<N>/assignment.json`。保留既有或他人目錄，中斷僅剩暫存時換新目錄重試。

assignments 列絕對路徑。加 `--relative-assignments` 時依模板順序用 `path.join(groupsDir, file)` 還原 assignmentPaths。Windows 見[回執](parallel-dispatch-receipt.md)。取得順序後仍做[全組核對](parallel-bdd-contract.md#派工前核對)。
