# Windows 測試帳密記憶

在受測 Git checkout 的互動終端執行一次 `save`，由本人依序輸入測試帳號及密碼。兩個欄位皆遮蔽輸入，並一起存入 Windows 認證管理員的加密資料欄位。共用同一 Git 資料目錄的 worktree 可重用同一筆憑證。憑證依登入 origin（含有效埠）、已確認的環境及資料庫目標、租戶、角色、帳號別名選取。欄位必須與本輪確認的目標一致。

```powershell
$bddTool = '<skill 目錄>/scripts/bdd.mjs'
$testAccountScope = @(
  '--url', 'http://localhost:3000/login',
  '--environment', 'local-test/test-db',
  '--tenant', 'tenant-a',
  '--role', 'editor',
  '--account', 'primary'
)
node $bddTool test-account save @testAccountScope
```

`--account` 填測試帳號別名。`--url` 填登入頁最終完整網址，使用 HTTPS 或 loopback HTTP。更新帳密時用相同範圍再執行 `save`。要刪除該筆憑證時執行 `node $bddTool test-account forget @testAccountScope`。Windows 認證管理員的通用認證也能找到 `bdd-skills/test-account/v1/` 開頭的項目。

## 加密與升級

升級前已保存的帳密須以相同範圍重新執行一次 `save`。舊格式不會自動解密或刪除，直接登入會得到 `vault-error`。新格式沿用原認證名稱，成功寫入後會取代舊值，舊版工具無法讀取。加密後若超過 Windows 通用認證的 2560 位元組上限，儲存會在寫入前失敗，請改用互動登入。

每次儲存使用新的 256 位元隨機金鑰和 96 位元隨機 nonce，以 AES-256-GCM 加密帳密並驗證 128 位元標籤。Windows DPAPI CurrentUser 保護金鑰，受保護金鑰與密文一起保存。兩層均綁定認證名稱。金鑰無法解封、範圍不符或驗證失敗時停止登入，確認環境及帳密來源後再重新儲存。

此保護限於儲存的帳密。同一 Windows 使用者權限下的程式仍可能解密。Playwright 登入狀態檔另依[私有登入狀態指引](authentication-state.md)保管，不受這層 AES 加密保護。

## 登入

登入狀態過期時，依[登入指引](authentication.md)開啟乾淨、具名且已驗證路由的本機 Playwright CLI session。使用專案確認的登入頁與三個 CSS selector。登入階段關閉 trace、HAR、錄影及 Playwright debug 日誌。帳密只供受信任的測試登入頁使用。

```powershell
playwright-cli -s=bdd-ui goto 'http://localhost:3000/login'
node $bddTool test-account login @testAccountScope --session bdd-ui --username-selector '#username' --password-selector '#password' --submit-selector 'button[type=submit]'
```

`submitted` 表示表單已送出。用同一 session 的受保護頁面核對帳號、角色及租戶後，才依[登入狀態保存指引](authentication-state.md)保存狀態。若缺少憑證、網址或表單不符，或遇到 MFA、CAPTCHA、互動式 SSO，改走既有登入流程。遇到登入失敗先查原因，避免重送。自動流程適用同一頁面的帳密表單，原生表單需用同 origin 的 POST。
