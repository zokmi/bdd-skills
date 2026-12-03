# 跨專案 loopback 登記與 slot 故障排查

多專案同時使用相同 port 時使用同一使用者的 `%USERPROFILE%/.bdd-loopback/registry-v1/` 共用登記與檔案鎖，在服務啟動前預約不同 IP；不使用可能因 sandbox 而不同的 TEMP。`preflight.registryPath` 必須指向相同登記檔。`BDD_LOOPBACK_REGISTRY_DIR` 僅供隔離測試 fixture 覆寫；正式多專案不可各自設成不同目錄。不同使用者、未使用此分配器的服務及綁全部 IP 的程序仍須核對占用；沒有共用登記存取權時先處理權限，不降級為 repo 私有分配。無法取得隔離 IP 時列為阻塞。其他工作區的服務維持運作。

多個隔離工作區同時實測時，各自綁一個 `127.0.0.N`，使用本輪有效埠。腳本第一次分配 slot，之後重用；worktree 的 slot 隨 Git 目錄移除，下次分配會清除失效登記。既有 slot 與其他 repo 登記衝突時停止，不偷偷換 IP；先確認並停止原服務，再受控清除失效 slot，重新 preflight。

Windows CLI 透過隨插件提供的 C# 原始碼存取系統檔案鎖、TCP 監聽表與程序身分。每個需要這些功能的 Node 程序會使用 Windows .NET Framework 編譯器建立暫存執行檔，正常退出後清理。新舊入口共用相同的 registry、slot 檔與鎖定順序。

若 Windows 或執行沙箱拒絕讀取 TCP 監聽表，preflight 會中止。請在能讀取該主機監聽資訊的環境重跑，確認既有監聽者後再啟動服務。

slot 分配先取得跨 repo 的共用登記鎖，再取得共用 Git 目錄的鎖，避免服務尚未監聽時跨專案同時分到同一 IP。既有 slot 重複、無效或與登記不一致時停止，不在服務可能仍運作時自動換 IP。分配鎖不代表服務、帳號或資料已隔離。
