# API 連線與登入設定

| 需求 | 設定 |
| --- | --- |
| 協定與埠 | 數字埠預設 HTTPS，HTTP 用 `{ port, protocol }`。前綴依本輪 `portMappings` 換埠，完整 URL 須填本輪 IP 與有效埠。請求預設全程逾時 30 秒。 |
| 登入 | `login(role, profile, credentials)` 的具名輸入優先於環境變數。`fields` 對應請求欄位與輸入名稱，`env` 依輸入名稱索引環境變數，`tokenPath` 依序索引回應 JSON。登入只回狀態及成功與否。 |
| 跨腳本登入 | 預設每個用戶端獨享系統暫存目錄。共用時將已建立的私有暫存子目錄傳給 `tokenDir`。同角色依序登入，防止並行寫入。收尾刪除自有目錄。 |
