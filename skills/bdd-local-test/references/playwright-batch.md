# 批次準備多個工作區

在各 checkout 的上層建立 `sessions.json`，將下例的目錄及埠號換成本批值。

```json
[
  {"cwd":"orders","args":["--isolate","--ports","4200,5000","--output-dir",".bdd/run-a","--manifest",".bdd/run-a/prepared.json","--brief"]},
  {"cwd":"billing","args":["--isolate","--ports","4200,5000","--output-dir",".bdd/run-b","--manifest",".bdd/run-b/prepared.json","--brief"]}
]
```

執行 `node "<skill 目錄>/scripts/bdd.mjs" prepare-worktree-cli --batch sessions.json`。新分配埠的項目共用一次 Windows 輔助工具編譯。同一工作樹有已就緒的端點時，把上述 `--reuse-endpoints` 用法放入各組的 `args`，每組用自己的設定目錄。依序取用 `completed` 回執。中途出錯時，`failed.item` 從 1 起算，`remaining` 是其後待辦數量。保留已完成的 manifest，修正失敗項後，以該筆及其後項目重新組批。

自訂 `BDD_LOOPBACK_REGISTRY_DIR` 時，多個 checkout 共用登記應指定同一絕對路徑；相對路徑依各筆 `cwd` 解析。

逐組核對[服務與 slot](worktree-loopback.md)及[工作階段路由](playwright-session.md)。
