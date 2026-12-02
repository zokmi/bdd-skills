# 內建實測工具

從受測 worktree 根目錄執行，使用插件的 scripts 絕對路徑。Node.js 18.2 以上可使用轉送和 API 工具。UI 操作另需 Node.js 20 以上與 `@playwright/cli`。依插件的 [config.schema.json](../schemas/config.schema.json) 範例填入實際專案的 `.bdd/config.json`。既有的封存、遮罩與情境設定可照常使用。只提交埠、欄位名稱、環境變數名稱與可共用的相對路徑。

只需一種工具的設定範例時，從公開 Schema 選讀 `routing`、`api` 或 `database`。下例輸出 API 範例；完整欄位限制仍以 Schema 為準。

```sh
node -e "const s = require(process.argv[1]); const k = process.argv[2]; const rows = s.examples.map(e => e.kit?.[k]).filter(v => v !== undefined); if (!rows.length) throw Error(k); console.log(JSON.stringify(rows));" "<skill 的絕對路徑>/schemas/config.schema.json" api
```

`loadKitConfig()` 在回傳設定前依 Schema 驗證整份 JSON；`kit` 內未知欄位、型別錯誤、缺必要欄位及越界值會直接中止，錯誤列出設定檔絕對路徑與 JSON Pointer，不輸出設定值。既有非 `kit` 頂層設定仍可保留。驗證器隨插件附帶，使用者無須安裝 npm 依賴。

範例使用 ESM 具名匯入。將 `import` 中的 `<skill>` 換成相對於腳本的路徑或技能目錄的檔案 URL，例如 `file:///C:/plugins/bdd-skills/skills/bdd-local-test`。既有 CommonJS 腳本在 Node.js 18 可於非同步函式內使用 `await import(...)` 載入對應的 `.mjs`。若要沿用 `require(...)` 載入舊的 `api.cjs`、`db.cjs`、`lib/kit-config.cjs` 或 `lib/routing.cjs`，請使用預設支援同步載入 ESM 的 Node.js 版本（20.x 自 20.19 起、22.x 自 22.12 起、23 以上）。[Node.js 模組互通說明](https://nodejs.org/api/modules.html#loading-ecmascript-modules-using-require)

## 瀏覽器 localhost 轉送

[轉送片段、自有 Playwright 腳本與服務驗證](test-kit-ui.md)

## API

[角色登入、API 呼叫與證據保存](test-kit-api.md)

## SQL Server（選配）

[資料庫設定、參數查詢與連線管理](test-kit-sql.md)
