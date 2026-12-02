# API

從受測 worktree 執行，設定與模組載入方式見[共通設定](test-kit.md)。通過資料庫環境確認並核對受測服務位址與版本後，使用專案指定的合法憑證及真實登入端點，核對回應身分、角色與租戶。各組隔離帳號及測資。匿名情境使用匿名用戶端；登入、登出或切換身分是驗收目標時，從指定初始狀態實際執行。

登入失敗先查原因，避免反覆嘗試造成鎖定。帳密或必要身分無法取得時記阻塞；報告只記來源、角色及結果。憑證不得進入會回顯的參數、命令列、日誌或證據，狀態檔與 token 不進 repo、封存或附件。若前置或驗收需要瀏覽器，再依[瀏覽器登入](authentication.md)。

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
