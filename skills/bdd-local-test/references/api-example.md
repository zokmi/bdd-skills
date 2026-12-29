# 建立 API 用戶端

先核對角色與實際目標。以本輪 IP、埠對應及私有證據目錄替換範例參數。登入未核實即停止，證據須含可判定斷言的去敏欄位。

使用 HTTPS 時，測試站須提供受信任且涵蓋該 slot IP 的憑證。自有測試 CA 可透過啟動前設定的 `NODE_EXTRA_CA_CERTS` 指向核准的 PEM 憑證檔。驗證失敗時停止，勿停用憑證驗證。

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
