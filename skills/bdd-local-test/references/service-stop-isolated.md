# 停止本輪隔離服務

[停止條件](service-stop.md#每輪判定)成立後，在啟動服務的 worktree 處理。依就緒紀錄找本輪自有且已釋放的程序，從其個別背景工作停止。仍有殘留才將自有有效埠交給清理命令。借用、仍有人使用及歸屬不明的端點保留。

Compose 服務由負責者用就緒紀錄的 project、service 與容器 ID 核對目前實例，精準停止本輪自有且已釋放的容器。下列埠清理命令用於工作樹原生程序，Docker Desktop 的轉送程序、借用容器與資料卷保留。

```sh
node "<skill 目錄>/scripts/bdd.mjs" stop-slot-services --ports "<本輪自有且已釋放的有效埠，逗號分隔>"
```

多專案主 checkout **只有以 `--isolate` 啟動時**才在同一工作區加 `--isolate`。同工作區混用借用與自有服務時，先用 `--dry-run` 核對 `killedRootPid` 的程序樹與 `browsers`。若會波及其他使用者的程序，保留共用程序樹，只從本輪的個別服務控制介面停止自有服務。全部借用時只關閉本輪具名瀏覽器即可。

- **服務**只選監聽本輪專屬 `127.0.0.N` 且執行檔或命令列可歸屬該工作區的程序，含可安全停止的 `dotnet run`、`npx` 等啟動器。保留一般 localhost、綁 `0.0.0.0`／`::`、其他工作區與共用程序樹。
- **瀏覽器**從 `browsers` 確認 Chrome／Chromium／Edge 主程序的 `--user-data-dir` 指向該 worktree 內的實際目錄。可連同其子程序停止，無須監聽服務埠。個人 profile、其他 worktree 或只有頁面 URL 含工作區路徑者保留。
- **結果**核對退出碼、`remaining` 的埠、`remainingPids`、`terminationErrors` 及 `skipped` 中預期應停者。尚有殘留、停止錯誤或未能確認瀏覽器已退出時，回報具體程序、埠與原因。
