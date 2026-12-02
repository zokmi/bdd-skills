# Worktree 的 Playwright CLI 工作階段

`@UI` 的前置套件為 Node.js 20 以上與 Microsoft 的 `@playwright/cli`。以 `npm install -g @playwright/cli@0.1.25` 安裝，再用 `playwright-cli --help` 確認命令可用。若 `open` 回報缺少瀏覽器，依錯誤訊息以 `playwright-cli install-browser <瀏覽器>` 安裝本輪設定使用的瀏覽器，再重試。[官方安裝與命令說明](https://github.com/microsoft/playwright-cli)

一般單專案主 checkout 沿用專案的 localhost 流程。在本輪暫存目錄建立 CLI 設定 JSON，將 `outputDir` 設為該組暫存目錄的絕對路徑，從受測 checkout 執行 `playwright-cli -s=<名稱> open --config="<設定檔>"`。每組將可能含個資的 snapshot 與日誌放在私有暫存目錄，僅將核准且已遮罩的證據收入報告或封存。收尾時清理本輪暫存。

隔離 worktree 或明確指定 `--isolate` 的主 checkout，先依[隔離 IP 與服務啟動契約](worktree-loopback.md)確認資料庫授權、服務原埠與設定來源，再依下列步驟準備。

此處「Chrome 導轉」指獨立瀏覽器程序的 `--host-resolver-rules` localhost 對應；它不會啟動 API、不改寫 port，也不是 HTTP 重新導向或假 API 回應。服務須由上述命令另行啟動；若使用既有啟動／導轉服務，先查證其真實命令、路由與程序歸屬，仍須滿足相同契約，不臆造工具。

## 準備 Playwright CLI 設定

從受測 worktree 根目錄執行。將原埠清單與本輪輸出目錄換成實際值。使用新的 prepared.json 保存這次準備結果，後續啟動、轉送與清理均以這份對應為準。若從舊版 Playwright MCP 流程升級，請在本輪以新的暫存目錄重新產生 CLI 的 `prepared.json`，再核對服務、session 與路由。

```sh
node "<skill 目錄>/scripts/bdd.mjs" prepare-worktree-cli --ports "<原埠號，逗號分隔>" --output-dir ".bdd/.playwright-cli/<本輪-組別>" --manifest ".bdd/.playwright-cli/<本輪-組別>/prepared.json" --brief
```

從精簡回執的 `occupied` 核對原埠占用與程序歸屬，依 `ip`、`portMappings` 和 `effectivePorts` 啟動本輪服務。`manifest` 指向完整準備結果，供後續 `cli-session` 與 `cli-probe` 讀取。`configPath` 是臨時 CLI 設定，`isolationId` 是本輪的 session 名稱。CLI 自動產生的 snapshot 和日誌存入此組暫存目錄，可能含畫面個資，請與本輪報告、遮罩證據和封存來源分開。`status=configuration-only` 時仍待啟動與探測。

多專案主 checkout 的準備命令加 `--isolate`。若 `playwright-cli` 不在 PATH，可在準備命令加 `--cli-path "<@playwright/cli 的 playwright-cli.js 絕對路徑>"`；後續直接操作瀏覽器時，以 `node "<同一 playwright-cli.js>"` 取代命令中的 `playwright-cli`。需要沿用已驗證的登入時，依[登入自動化](authentication.md)選擇私有狀態檔，並加 `--storage-state "<檔案>"`。

### 啟動專用 CLI 工作階段

服務已就緒時，依[啟動具名 session](playwright-session.md#啟動專用-cli-工作階段)核對實際工作階段、瀏覽器探測及服務版本。

### 手動驗證 CLI session 的 localhost 路由

並行或手動開啟的 session 依[手動路由探測](playwright-session.md#手動驗證-cli-session-的-localhost-路由)核對。
