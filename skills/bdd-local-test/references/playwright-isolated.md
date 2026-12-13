# 隔離工作區的 Playwright CLI 設定

先核實 DB 授權、原埠及設定來源。[隔離契約](worktree-loopback.md)

已有同樹回執用[共用端點](playwright-shared.md)，多工作區用[批次準備](playwright-batch.md)。其餘隔離工作區依下列指令。

從受測根目錄執行，多專案主 checkout 加 `--isolate`。每輪用新目錄與新 `prepared.json`。

```sh
node "<skill 目錄>/scripts/bdd.mjs" prepare-worktree-cli --ports "<原埠號，逗號分隔>" --output-dir ".bdd/.playwright-cli/<本輪-組別>" --manifest ".bdd/.playwright-cli/<本輪-組別>/prepared.json" --brief
```

用 `occupied` 核對占用程序，按[服務與 slot](worktree-loopback.md#服務與-slot)沿用相容端點或啟動缺少的服務。若同 slot 沿用 API 5000、UI 4200 遇占用，準備時用 `--ports 4200,5000 --keep-port 5000`，批次也可放入對應項目的 `args`。回執的 `status=configuration-only` 表示尚待探測。Chrome resolver 只對應瀏覽器 localhost 的 IP，借用其他 slot 的上游要核對實際請求目的地。`configPath` 是 CLI 設定，`isolationId` 是 session 名稱。

CLI 不在 PATH 時加 `--cli-path "<playwright-cli.js 絕對路徑>"`，後續用 `node "<同一 playwright-cli.js>"` 操作。沿用私有登入狀態時加 `--storage-state "<檔案>"`。[登入自動化](authentication.md)

服務就緒後以[具名 session](playwright-session.md#啟動專用-cli-工作階段)驗瀏覽器與版本。`cli-session` 自動探測，自行 `open` 要逐 session [手動探測](playwright-session.md#手動驗證-cli-session-的-localhost-路由)。
