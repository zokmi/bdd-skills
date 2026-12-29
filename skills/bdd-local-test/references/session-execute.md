# 調度管線內執行一次流程

由可信宿主在受測工作樹啟動。將 `--workflow` 設為本輪私有目錄下的 JSON 檔名，以英數字或底線起首，後續只可用英數字、點、底線與連字號。需要 API 寫入時在啟動前確認授權，明確指定 `--allow-write`。預設只借用已由服務擁有者核實的實例。管線不能補建測資。

## 借用已就緒的服務

```powershell
$identity = Get-Content -Raw ./run-R1/identity-public.json
bdd run session --dir ./run-R1 --run-id R1 --workflow workflow.json --allow-write --allow-record -- --url http://127.0.0.4:5410/health --expect ready --verified native --reuse $identity
```

`identity-public.json` 只包含 `runId`、`version`、`databaseTarget` 和 `instance`。輪次、實例、來源和授權均由宿主固定；如有預熱，仍須重新確認切換已完成。

## 同一程序冷啟動

若本輪是[預熱佇列](../../bdd-environment-prepare/references/prewarm.md)首輪，擁有者可以指定 `--prepare`，省下一次獨立的 `bdd env prepare`。只支援已接入協定的原生服務。下例的服務路徑、埠與佇列請換成本輪已核實的值。

```powershell
$native = ConvertTo-Json -InputObject @('./test-host.exe') -Compress
$queue = Get-Content -Raw ./queue.json
bdd run session --dir ./run-R1 --run-id R1 --workflow workflow.json --prepare --allow-record -- --mode native --native $native --prewarm $queue --prewarm-policy handoff --url http://127.0.0.4:5410/health --expect ready
```

第一筆送 `{"seq":1,"action":"init"}`。收到成功回執後，第二筆送 `{"seq":2,"action":"prepare"}`。兩步都只能執行一次。啟動指令固定於宿主命令列，封包不能夾帶參數。取得回執後核對 `result.ownership`、`result.resource`、監聽程序、版本、資料庫及授權，再更新觀察及調度。工作流程會依首輪身分再次查證。

服務歸啟動者管理。正常時在瀏覽器驗收結束後才交接，異常時不指定接續。管線結束或中斷時都要按[停止規則](service-stop.md)確認服務已釋放，失去回執時先追查實際狀態。接續輪另開管線並使用已核實的 `--reuse`。

## 預覽與套用

以下序號以借用模式為例。冷啟動多一步準備，後續序號依次加一。

沿用[逐步調度](run-schedule.md)。取得本管線的 `start` 回執後，更新 running 觀察並把實際組名及領取編號放進[工作流程清單](workflow-cli.md)。允許在開啟管線後才建立這份檔案。預覽及套用各自重讀清單並驗證權限。請逐行送出下列兩個封包，依實際順序替換序號，中間等待預覽成功並核對回執。

```json
{"seq":5,"action":"execute"}
```

確認階段、操作範圍與目標都正確，再以回執的 `result.token` 取代下方範例文字。

```json
{"seq":6,"action":"execute","apply":"預覽回傳的64位小寫十六進位值"}
```

每個管線只允許一組預覽及套用。拒絕混輪、未預覽、原件變動、變更身分與重送。憑證只在宿主環境提供，封包不能加入路徑、命令或憑證。收到非零結束碼或失去回執時先核對登記和查回證據，禁止自行重送。成功後按原規則處理版本存證、結果與結案。
