# Worktree 的 Playwright CLI 工作階段

UI 需要 Node.js 20 以上。先用 `playwright-cli --version` 核對本機版本；已是 0.1.25 即沿用。缺少或版本不同才執行 `npm install -g @playwright/cli@0.1.25`。若 `open` 回報缺瀏覽器，依訊息執行 `playwright-cli install-browser <瀏覽器>` 後重試。[官方說明](https://github.com/microsoft/playwright-cli)

一般單專案主 checkout 沿用原 localhost。每組建立 CLI 設定，將 `outputDir` 設為該組私有暫存目錄的絕對路徑，從受測 checkout 執行 `playwright-cli -s=<名稱> open --config="<設定檔>"`。snapshot 與日誌可能含個資，收尾清理；報告與封存只收核准且已遮罩的證據。

## 準備 Playwright CLI 設定

隔離 worktree 或多專案主 checkout 先確認資料庫授權、服務原埠與設定來源。[隔離 IP 與服務啟動契約](worktree-loopback.md)

從受測根目錄執行，多專案主 checkout 加 `--isolate`。每輪使用新目錄及新的 `prepared.json`，包括從舊版 MCP 升級時。

```sh
node "<skill 目錄>/scripts/bdd.mjs" prepare-worktree-cli --ports "<原埠號，逗號分隔>" --output-dir ".bdd/.playwright-cli/<本輪-組別>" --manifest ".bdd/.playwright-cli/<本輪-組別>/prepared.json" --brief
```

用 `occupied` 核對占用程序，按[服務與 slot](worktree-loopback.md#服務與-slot)沿用相容端點或啟動缺少的服務。若同 slot 沿用 API 5000、UI 4200 遇占用，準備時用 `--ports 4200,5000 --keep-port 5000`，批次也可放入對應項目的 `args`。回執的 `status=configuration-only` 表示尚待探測。Chrome resolver 只對應瀏覽器 localhost 的 IP，借用其他 slot 的上游要核對實際請求目的地。`configPath` 是 CLI 設定，`isolationId` 是 session 名稱。

CLI 不在 PATH 時加 `--cli-path "<playwright-cli.js 絕對路徑>"`，後續用 `node "<同一 playwright-cli.js>"` 操作。沿用私有登入狀態時加 `--storage-state "<檔案>"`。[登入自動化](authentication.md)

### 批次準備多個工作區

在各 checkout 的上層建立 `sessions.json`，將下例的目錄及埠號換成本批值。

```json
[
  {"cwd":"orders","args":["--isolate","--ports","4200,5000","--output-dir",".bdd/run-a","--manifest",".bdd/run-a/prepared.json","--brief"]},
  {"cwd":"billing","args":["--isolate","--ports","4200,5000","--output-dir",".bdd/run-b","--manifest",".bdd/run-b/prepared.json","--brief"]}
]
```

執行 `node "<skill 目錄>/scripts/bdd.mjs" prepare-worktree-cli --batch sessions.json`。每筆使用自己的工作區、原埠與設定目錄，整批共用一次 Windows 輔助工具編譯。依序取用 `completed` 回執。中途出錯時，`failed.item` 從 1 起算，`remaining` 是其後待辦數量。保留已完成的 manifest，修正失敗項後，以該筆及其後項目重新組批。

自訂 `BDD_LOOPBACK_REGISTRY_DIR` 時，多個 checkout 共用登記應指定同一絕對路徑；相對路徑依各筆 `cwd` 解析。

### 啟動專用 CLI 工作階段

服務就緒後依[啟動具名 session](playwright-session.md#啟動專用-cli-工作階段)驗證瀏覽器與服務版本。

### 手動驗證 CLI session 的 localhost 路由

手動或平行開啟的每個 session 都需[手動探測](playwright-session.md#手動驗證-cli-session-的-localhost-路由)。
