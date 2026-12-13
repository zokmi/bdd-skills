# 同一工作樹共用服務端點

服務負責者確認實際運行的版本、路由與有效埠後，把本輪完整 `prepared.json` 路徑交給共用該組端點的 UI 組。在同一工作樹建立各組自己的設定。

```sh
node "<skill 目錄>/scripts/bdd.mjs" prepare-worktree-cli --reuse-endpoints "<服務負責者的 prepared.json>" --output-dir ".bdd/.playwright-cli/<本輪-組別>" --manifest ".bdd/.playwright-cli/<本輪-組別>/prepared.json" --brief
```

此模式核對工作樹與 slot 歸屬，沿用原埠與有效埠的對應，省略 `--ports`、`--isolate` 與保留原埠的選項。回執的 `endpointSource` 指向原件，`occupied: null` 表示本步未掃描監聽程序。各組取得新的 session、設定與輸出目錄，需私有登入狀態或 CLI 路徑時自行指定。服務重啟或路由變動時，由負責者重新核對。一般主 checkout 以各組設定開啟具名瀏覽器；隔離工作樹仍以各自的 session [探測路由](playwright-session.md#啟動專用-cli-工作階段)。

每組使用私有設定，啟動後依[路由探測](playwright-session.md)核對目標。
