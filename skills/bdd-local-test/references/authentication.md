# BDD 測試登入

通過資料庫確認後核對服務位址與版本。各組以情境指定身分驗證可見性，可讀同一筆已授權的穩定測資。若操作會改變其他組的登入或資料狀態，依[測資分工](service-data-preparation.md)排序或隔離。純 API 用[真實 API 登入](test-kit-api.md)，匿名請求用匿名用戶端。瀏覽器前置或 UI 驗收才準備具名 Playwright CLI session。

## 決定起始狀態

- 驗登入、登出或切換身分時，依情境建立初始狀態並實際操作該步驟。
- 同組既有 session 可沿用已確認的身分。新 session 優先載入[私有登入狀態](authentication-state.md)，隔離工作區先通過路由探測。
- 載入狀態或完成登入後，用該 session 的受保護頁面或身分端點核對帳號、角色及租戶，再實測。遇到登入頁、401、權限或身分不符，關閉並重開乾淨 session。隔離工作區用新 session 重新通過探測再登入。

## 取得新登入

1. 優先用專案測試命令、fixture 或官方登入端點，由程序從指定秘密來源取憑證。Windows 專案已有使用者保存的測試帳密時，可依[測試帳密記憶](test-account.md)在已確認的具名 CLI session 重新登入。工具參數、命令列、日誌或證據不得回顯或留下明文憑證。UI 須在同一瀏覽器取得有效登入，僅有 token 時限核對身分後的 API 請求。自動登入失敗先查原因，防止重送鎖帳。
2. 缺合法憑證注入方式或須本人完成 MFA、CAPTCHA、互動式 SSO 時，從受測工作區開啟 `playwright-cli -s=<名稱> open --headed --config="<本輪設定檔>"`。隔離環境（含 `--isolate` 主 checkout）先[手動探測該 session](playwright-session.md#手動驗證-cli-session-的-localhost-路由)，再導覽登入頁供本人操作。等待時先驗獨立情境。完成後核對身分並接續原測試，仍取不到身分的項目記阻塞。
3. 可序列化且能對應到本組的已驗證登入依[狀態保存](authentication-state.md#保存已驗證狀態)寫入私有檔。報告只記登入來源、角色與結果。
