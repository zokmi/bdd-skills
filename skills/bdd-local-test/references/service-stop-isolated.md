# 停止本輪隔離服務

[停止條件](service-stop.md#每輪判定)成立後，在本輪功能及整合 worktree 各自處理。核對服務確由該工作區啟動，先用背景工作工具停止已確認歸屬者，再帶入本輪保存的 `effectivePorts` 清理殘留程序。歸屬不明時保留。

```sh
node "<skill 目錄>/scripts/bdd.mjs" stop-slot-services --ports "<本輪有效埠，逗號分隔>"
```

多專案主 checkout **只有以 `--isolate` 啟動時**才在同一工作區加 `--isolate`。不確定選取結果時先加 `--dry-run` 預覽。

- **服務**只選監聽本輪專屬 `127.0.0.N` 且執行檔或命令列可歸屬該工作區的程序，含可安全停止的 `dotnet run`、`npx` 等啟動器。保留一般 localhost、綁 `0.0.0.0`／`::`、其他工作區與共用程序樹。
- **瀏覽器**從 `browsers` 確認 Chrome／Chromium／Edge 主程序的 `--user-data-dir` 指向該 worktree 內的實際目錄。可連同其子程序停止，無須監聽服務埠。個人 profile、其他 worktree 或只有頁面 URL 含工作區路徑者保留。
- **結果**核對退出碼、`remaining` 的埠、`remainingPids`、`terminationErrors` 及 `skipped` 中預期應停者。尚有殘留、停止錯誤或未能確認瀏覽器已退出時，回報具體程序、埠與原因。
