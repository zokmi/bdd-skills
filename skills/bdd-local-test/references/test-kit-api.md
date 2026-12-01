# API

從受測 worktree 執行，設定與模組載入方式見[共通設定](test-kit.md)。

```js
import { loadKitConfig } from '<skill>/scripts/lib/kit-config.mjs';
import { createApi } from '<skill>/scripts/api.mjs';
const kit = loadKitConfig();
const api = createApi({ ...kit.api, ip, portMappings, evidenceDir });
try {
  const login = await api.login('reader', 'primary'); // 使用 profile 的環境變數
  if (!login.ok) throw new Error('Test login failed');
  const response = await api.call('reader', 'GET', 'app:/example/resource');
  api.saveEvidence('response-summary.json', { status: response.status, ms: response.ms });
} finally {
  api.closeConnections();
}
```

數字埠預設 HTTPS。也可用 { port, protocol } 指定 HTTP。API 換埠時傳入本輪 portMappings，前綴簡寫會自動使用有效埠。完整 URL 直接使用指定的埠，因此應填本輪 IP 與有效埠。逾時預設 30 秒且涵蓋整個請求。匿名呼叫使用角色 none。login(role, profile, credentials) 的第三個參數可提供具名欄位，優先於環境變數。fields 將請求欄位對應到輸入名稱，env 以輸入名稱索引環境變數，tokenPath 依序列出回應 JSON 的路徑。登入只回傳狀態及成功與否。

同一個 API 用戶端會重用同一協定、IP 和埠的連線。請求完成後，於驗證收尾或服務重啟前呼叫 `api.closeConnections()` 釋放連線。之後用同一個用戶端呼叫時會重新建連。

預設每個 API 用戶端有獨立的系統暫存目錄。需跨腳本共用登入時，傳入本輪已建立的私有暫存子目錄 tokenDir，並在收尾刪除自有目錄。每個角色依序登入，避免多個用戶端同時寫同一個角色。只將已篩選的欄位交給 saveEvidence。它拒絕 JWT、Bearer 與敏感欄位的非空值，證據檔使用唯一檔名。直接回應的 body 和 raw 可能含憑證，禁止直接記入報告或日誌。
