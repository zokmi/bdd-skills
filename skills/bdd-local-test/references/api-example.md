# 建立 API 用戶端

先核對角色與實際目標。以本輪 IP、埠對應及私有證據目錄替換範例參數。登入未核實即停止，證據須含可判定斷言的去敏欄位。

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
