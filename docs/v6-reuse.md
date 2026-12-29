# v6 同輪重用與調度

一輪只登記一次。協調端以一個 `bdd run session` 處理多次互動，工作端仍以 [bdd run execute](../skills/bdd-local-test/references/workflow-cli.md) 預覽及套用已核准的環境、API、UI 清單。每次 `execute` 都有獨立的權限與結束碼。跨輪、跨租戶、跨使用者或跨來源時另開工作階段。

## 同一個程序調度

```sh
bdd run session --dir ./run-R1 --run-id R1
```

只供可信的主代理或本機程式使用。沿用[共用登記](../skills/bdd-local-test/references/run-registry.md)，不啟動監聽服務。透過標準輸入每次寫一行 UTF-8 JSON 並換行，讀取一行 JSON 回覆後再決定下一步。不要一次貼上全部操作，也不要把工單、憑證、命令或服務參數放進管線。

| 動作 | 送入的欄位 | 使用時機 |
| --- | --- | --- |
| init | seq、action | 只用在首次建立共用登記，必須是第一行。已有登記直接從 schedule 開始 |
| schedule | seq、action、slots | 讀取原件及剩餘名額，檢查 result.selected 與 result.token |
| schedule | seq、action、slots、apply | 確認確有可用工作端後，帶回預覽的 slots 與 token，逐組核對 result.claims |
| start | seq、action、group、claimId | 有權啟動該組的呼叫者使用本次領取回執。啟動後更新 running 觀察 |
| record | seq、action、group、claimId、checks | 僅限啟動時加上 `--allow-record`，依[同輪工程存證](../skills/bdd-local-test/references/run-schedule.md)完成首次記錄 |
| finish | seq、action、group、claimId | 已保留結果、版本與釋放回執，並更新 completed 觀察後才可結案 |

以下示範共用登記已存在且觀察已就緒時的第一行。

```json
{"seq":1,"action":"schedule","slots":1}
```

每行最多 16 KiB，單程序最多 256 行，`seq` 從 1 遞增。回覆的 `seq` 對應該行，`code` 沿用單步命令，`result` 是原命令 JSON。收到 0 才能繼續，1 應核對已領取項目，2 表示停止並回報 `session-stopped`。輸入截斷、重複欄位、不合法操作或失效預覽都會停止。關閉 stdin 結束程序，既有登記仍然有效。失去回執時先查[執行權及復原狀態](../skills/bdd-local-test/references/run-recovery.md)，不可重送。每步都重新讀取服務觀察與所需的核准原件。管線不接受業務寫入、服務命令或工作端交接目錄。

## 已就緒的隔離服務

先由宿主核對程序、來源、建置、資料庫與本輪身分，從可信啟動資訊取得實例 UUID。這些公開識別不能取代實際登入與寫入授權。下列 PowerShell 示例假設 `$identity` 只含 runId、version、databaseTarget 和 instance，`$origin` 為同一實例的 loopback 來源。

```powershell
$reuse = $identity | ConvertTo-Json -Compress
$service = @('--', '--url', "$origin/health", '--expect', 'ready',
             '--verified', 'native', '--reuse', $reuse)
$plan = @('--run-id', $identity.runId, '--dir', $runDir, '--file', $manifest, '--allow-write')
$preview = bdd run execute @plan --preview @service | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $preview.status -ne 'preview') { throw '無法核實清單' }
$preview.stages
# 逐項確認來源、身分與授權後，才在同一環境套用
bdd run execute @plan --apply $preview.token @service
```

預覽不連線。套用時 [--reuse](../skills/bdd-environment-prepare/references/start-service.md) 只查一次健康端點，精確核對本輪、版本、資料庫及實例。所有指定的 API、測資及 UI 目標須同源，清單明列的版本及資料庫必須一致。任一不符即停止，不自行改用其他埠、啟動或停止服務。借用者不具備停止權，仍由原擁有者負責清理。

## 重新讀取文件並沿用登入

在 [UI 清單](../skills/bdd-local-test/references/ui-cli-batch.md) 的第二段起指定 `visit`，使用同一個隔離 Chrome 與 HttpOnly Cookie 重新讀取核准頁面。未指定時保留目前畫面。每次載入重新驗證主文件標頭、就緒標記與工作階段，任一驗證失敗都不重新登入。

```json
[
  {"id":"task1","steps":[{"id":"title","action":"contains","selector":".planner","expected":"BatchTaskOne"}]},
  {"id":"task2","visit":"/app/today/","steps":[{"id":"title","action":"contains","selector":".planner","expected":"BatchTaskTwo"}]}
]
```

同一來源、版本、身分與授權範圍內的小段操作會合併送往具名 Playwright CLI，每段仍有各自的斷言及結果。整批結束就關閉瀏覽器，Cookie 不落盤供下次登入。遇到超時或程序斷線，即使未收到結果，仍應先查證已執行範圍。
