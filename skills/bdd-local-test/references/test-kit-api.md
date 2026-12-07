# API

從受測 worktree 載入[共通設定](test-kit.md)，先確認資料庫環境、服務位址與版本。授權和前置狀態相容時，各組可共讀同一筆穩定測資，用指定身分核對自己的回應。寫入由該筆負責者執行，會干擾其他斷言時才排序或隔離。[共用測資](service-data-preparation.md)

| 驗收身分 | 操作 |
| --- | --- |
| 匿名 | 用角色 `none` 呼叫真實端點。 |
| 已登入 | 同組同一目標、帳號、角色與租戶的連續情境，共用已登入並核實身分的 `createApi` 用戶端。身分切換、登入失效或不同驗收起始狀態，依各自前置取得身分。 |
| 登入／登出／切換身分 | 從指定初始狀態執行該動作。需要瀏覽器前置或驗收時才轉[瀏覽器登入](authentication.md)。 |

```js
import { loadKitConfig } from '<skill>/scripts/lib/kit-config.mjs';
import { createApi } from '<skill>/scripts/api.mjs';
const kit = loadKitConfig();
const api = createApi({ ...kit.api, ip, portMappings, evidenceDir });
try {
  const login = await api.login('reader', 'primary');
  if (!login.ok) throw new Error('Test login failed');
  const response = await api.call('reader', 'GET', 'app:/example/resource');
  api.saveEvidence('response-summary.json', { status: response.status, ms: response.ms });
} finally {
  api.closeConnections();
}
```

登入失敗先查原因，避免鎖定。缺帳密或身分記阻塞。報告只記登入來源、角色與結果。憑證勿放會回顯的參數、命令列、日誌或證據。狀態檔與 token 不進 repo、封存或附件。

只將能證明斷言的已篩選欄位傳給 `saveEvidence`，每次用唯一檔名。工具拒收 JWT、Bearer 與敏感欄位的非空值。回應 `body`、`raw` 可能含憑證，勿整份輸出。用戶端按協定、IP 與埠重用連線，收尾或服務重啟前用 `closeConnections()` 釋放，後續呼叫會重新連線。

需設定協定／埠、登入欄位或跨腳本共用登入時，讀[API 設定](test-kit-api-options.md)。
