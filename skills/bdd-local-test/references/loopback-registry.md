# 跨專案 loopback 登記與 slot 故障排查

同一使用者的多個專案共用 `%USERPROFILE%/.bdd-loopback/registry-v1/`。核對各自的 `preflight.registryPath` 指向同一檔案。`BDD_LOOPBACK_REGISTRY_DIR` 供隔離測試 fixture 使用；正式環境須共用登記目錄及權限，沙箱 TEMP 或各 repo 私有目錄無法協調分配。

啟動服務前，分配器依序鎖住跨 repo 登記與共用 Git 目錄，給每個隔離工作區預約不同的 `127.0.0.N`。工作區沿用既有 slot 與本輪有效埠；Git 工作目錄移除後，下次分配會清掉失效登記。仍須核對其他使用者、其他分配器及綁全部 IP 的監聽程序，並另行隔離服務、帳號與資料。

slot 重複、無效或與登記不符時停止分配，保留其他工作區的服務。核對歸屬、確認原服務已停止後，才受控清除失效 slot 並重跑 preflight。缺少共用目錄權限或拿不到隔離 IP 時列為阻塞。

Windows 使用插件內附 C# 透過 .NET Framework 編譯器暫時建立執行檔，讀取檔案鎖、TCP 監聽表及程序身分；正常退出後清理。新舊入口共用登記、slot 檔與鎖定順序。沙箱拒絕讀取監聽表時，在可讀取該主機資訊的環境重跑 preflight，確認占用者後再啟動服務。
