# 以具名 Playwright CLI 批次驗證匿名靜態頁與登入後動態頁

在 Windows，登入後動態批次會先以 CLI 核對具名工作階段未被占用。當 `@playwright/cli 0.1.25` 與 `playwright-core 1.66.0-alpha-2026-11-18` 相符，且隔離工作端可確認未自訂 settle 等待時，開啟、挑戰、動作及關閉共用同一個常駐 CLI 客戶端。其他組合保留逐次命令。工作階段限當次批次，失敗不重新登入或重送。關閉時必須核實[專屬 Windows Job](ui-batch.md) 已排空。

同一份清單限同輪、同一個使用者、角色、租戶、版本及來源。匿名批次限單頁，登入後可指定同源文件。先依[環境確認](environment-confirmation.md)核對實際監聽程序、工作樹 IP、版本、資料來源和執行權，確認每份文件、靜態資源及核准查詢都無寫入副作用。使用可信的 Microsoft Playwright CLI 和 Chrome。需要互動登入、透過連結換頁或截圖時，改依[一般 UI 操作](execution-ui.md)與[遮罩規範](screenshot-masking.md)執行。

將清單存為 UTF-8 的 `ui.json`。先預覽並核對來源、區段數、步數及點擊次數，再將輸出的 `token` 代入第二個命令。預覽會檢查整份計畫，不會連線或啟動瀏覽器。

```sh
bdd ui batch --run-id R1 --file ui.json --preview
bdd ui batch --run-id R1 --file ui.json --apply "<預覽代碼>"
```

```json
{
  "version": 1,
  "runId": "R1",
  "kind": "ui",
  "spec": {
    "url": "http://127.0.0.4:8080/help",
    "version": "build-1",
    "tenant": "public",
    "batches": [
      { "id": "initial", "steps": [
        { "id": "title", "action": "visible", "selector": "h1" }
      ] },
      { "id": "expand", "steps": [
        { "id": "toggle", "action": "click", "selector": "details#faq > summary" },
        { "id": "answer", "action": "text", "selector": ".answer", "expected": "答案" }
      ] }
    ]
  }
}
```

## 匿名靜態頁

- URL 限 `http://127.0.0.N:埠/路徑`，N 為 1 至 254，埠為 1024 至 65535。請使用本輪實際分配的位址。路徑限英數、斜線、底線、點和連字號。禁止帳密、查詢和片段。
- 同一路徑的 HEAD 和 GET 都要回傳 200、`Content-Type: text/html`，並由受測服務依實際狀態提供 `X-Run: R1`、`X-Build: build-1`、`X-Role: anonymous`、`X-Tenant: public`。範例值依本輪調整。不得重新導向或設定 Cookie。
- 頁面要有可見的 `<body data-bdd-role="anonymous">`，且不得出現其他角色標記或額外框架。每次建立專屬具名工作階段並核對空白頁，停用 JavaScript、Service Worker 及下載。只放行一次主文件 GET，資料與樣式須內嵌。操作前後都會再驗目標和匿名身分。

## 登入後動態頁

沿用相同命令及清單外層，將 `spec` 換成下列內容。整輪 `bdd run execute` 也可以將這個物件放進 `spec.ui`。

```json
{
  "url": "http://127.0.0.4:8080/account",
  "version": "build-1",
  "tenant": "org1",
  "auth": {
    "role": "reader",
    "subject": "member1",
    "ready": "h1",
    "readPaths": ["/rpc/read"]
  },
  "batches": [
    { "id": "initial", "steps": [
      { "id": "title", "action": "contains", "selector": "h1", "expected": "報表" }
    ] },
    { "id": "expand", "steps": [
      { "id": "show", "action": "click", "selector": "button#show" },
      { "id": "data", "action": "text", "selector": "#result", "expected": "一筆" }
    ] },
    { "id": "today", "visit": "/app/today/", "steps": [
      { "id": "title", "action": "contains", "selector": "h1", "expected": "今日報表" }
    ] }
  ]
}
```

首段固定開啟 `url`。第二段起，省略 `visit` 會沿用目前的 DOM 和操作狀態。指定 `visit` 時會先用同一個具名工作階段載入該文件，即使與目前路徑相同也會重新發出 GET。範例的 `expand` 在原頁展開資料，`today` 換頁後再驗標題。每頁都須符合相同的 `auth.ready`。換頁前一頁的就緒元素仍須可見。

只可使用專用的 `127.0.0.2` 至 `127.0.0.254` 可信測試站。每個 `visit` 必須是以單一斜線起頭的同源絕對路徑。所有文件路徑限英數、斜線、底線、點和連字號，可有結尾斜線。禁止 `/_bdd` 及其子路徑、雙斜線、`.` 或 `..` 分段、百分比編碼、查詢與片段。含來源的完整 URL 最長 512 字元。預覽會檢查所有路徑，不讀取憑證。套用前由獨立的受信任環境提供下列設定，預覽代碼不提供登入授權。

預覽和套用都會先用本輪識別碼、完整唯讀路徑及 JSON 跳脫後的區段組裝命令。每段步驟的 JSON 上限為 11,000 字元，每個 Playwright CLI 執行程式的上限為 14,000 字元。一次 `run-code` 最多合併相鄰四段，合併時總步數不得超過四步。較長的區段獨立送出。每段與每次導覽各保留 90 秒子程序額度，單一步驟的等待上限不變。單段或登入命令超長時，請縮減唯讀路徑或拆分區段後重新預覽。

| 變數 | 受信任的設定 |
| --- | --- |
| `BDD_UI_ORIGIN` | 完整來源，例如 `http://127.0.0.4:8080`，不含結尾斜線 |
| `BDD_UI_TENANT`、`BDD_UI_ROLE`、`BDD_UI_SUBJECT` | 逐一對應清單的租戶、非匿名角色和使用者代碼 |
| `BDD_UI_READ_PATHS` | JSON 字串陣列，例如 `["/rpc/read"]`。只納入後端保證對所有請求內容皆唯讀的 POST 端點。無需 POST 時使用 `[]` |
| `BDD_UI_TOKEN` | 從核准的機密服務注入宿主程序的短效授權，禁止存入清單、命令列、紀錄或測試頁 |

受測服務須提供以下契約，僅於隔離測試環境啟用。登入回應限列出的字串欄位，拒絕重複鍵與額外欄位。只有首次挑戰回應可設定 Cookie，後續即使重設相同的值也會阻塞。

1. 全新隔離瀏覽器在空白頁以 `context.request` 取得 `GET /_bdd/session`，回應 200 JSON，含非機密的 `challenge`（隨機 UUID v4）及一個 HttpOnly 工作階段 Cookie。
2. 宿主向同源 `POST /_bdd/authorize` 送出 Bearer 授權與 JSON 物件 `{ "challenge": "取得的挑戰碼" }`。後端驗證權限、綁定一次性挑戰碼與工作階段，回應 200 JSON，含 `runId`、`version`、`tenant`、`role`、`subject`。再次以 Cookie 查詢 `GET /_bdd/session` 應回傳相同身分。服務應讓工作階段短期失效，且所有端點均須執行伺服器端權限檢查。
3. 每次導覽與每段操作前後均核對 Cookie 及服務身分。每個主文件 GET 須回應 200 HTML，並以 `X-Run`、`X-Build`、`X-Tenant`、`X-Role`、`X-Subject` 回報實際身分。身分不符、重導或額外設定 Cookie 立即阻塞，不自動重新登入。登入頁不需匿名 DOM 標記。
4. 開啟 JavaScript，僅放行本次指定的主文件、同源靜態腳本、樣式、字型、圖片及兩份清單均核准的唯讀 RPC。RPC 限精確路徑，不含查詢，可使用英數、底線、連字號分段。其他 GET 預載取消，不得依賴外部資源、WebSocket、Service Worker、下載、表單提交或頁面自行導覽。
5. `ready` 為可見的簡單 CSS 定位。動態頁的 `contains` 等待可見文字包含非空白預期值，`text` 等待完整比對。動態頁的 `click` 限 `button#識別碼` 或 `button.類別`，實際按鈕須明訂 `type="button"` 且不屬於表單。每次點擊後使用正向斷言確認新資料到達。

## 清單及結果

沿用[UI 批次規則](ui-batch.md)，每份清單 1 至 32 段，每段 1 至 12 步，段尾須為斷言。區段 ID 在本次清單唯一，步驟 ID 在段內唯一。代碼僅用英數、點、底線、連字號，最長 96 字元。清單、選擇器及預期文字都限可公開測試值，禁止放憑證或個資。

- `visible`、`hidden`、`text` 使用簡單標籤、ID、類別或其組合，例如 `h1`、`#faq`、`p.answer`。`text` 比對去除前後空白的完整可見文字。元素不存在也符合 `hidden`，另用正向斷言確認定位。
- 匿名頁的 `click` 僅接受 `details#識別碼 > summary`，請使用只有文字的原生收合控制項。兩種模式均不得傳入腳本、CLI 參數、登入狀態或既有工作階段。
- 從 UI 階段的 `items` 查看各段與 `steps`。已通過段落附具名工作階段及區段代碼作為 DOM 回執，沒有截圖。斷言失敗為 `failed`，環境、身分、回執或清理異常為 `blocked`。第一個異常即停止，保留已核對的區段並關閉本次工作階段。未執行或未取得有效回執的項目標為 `not-run`。命令逾時或連線中斷時，同次呼叫的操作可能已執行，請先核對實際進度，禁止直接重送。保留本輪清單及回執交付審核。
