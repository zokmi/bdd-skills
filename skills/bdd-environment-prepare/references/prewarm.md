# 連續輪次的環境預熱

服務擁有者以 `bdd env prepare` 啟動一個支援[預熱調度器](../scripts/prewarm-queue.mjs)的原生服務。僅允許本輪新啟動的程序，不能搭配借用、探測或自動選擇引擎。這需要服務端接入下述介面。原本的單輪服務繼續使用原啟動方式。

先在受測工作樹的私有目錄建立 `queue.json`。每輪各有一個標準的 HTTP 來源、指定版本、資料庫代碼、輪次及 UUID v4 實例識別。只放公開代碼，禁止放授權、連線字串、可執行指令或業務資料。

```json
[
  {"runId":"R1","origin":"http://127.0.0.4:5410","version":"build-47","databaseTarget":"test","instance":"69fd7d94-25fd-4f14-8808-ecc21f30274a"},
  {"runId":"R2","origin":"http://127.0.0.4:5411","version":"build-47","databaseTarget":"test","instance":"db93bc67-4f25-4509-8977-ab7b2ffc342e"}
]
```

範例中的 `test-host.exe` 是專案自己提供的受信任服務。埠號、代碼、版本與實例須替換為當次核實的值。

```powershell
$queue = Get-Content -Raw ./queue.json
$native = ConvertTo-Json -InputObject @('./test-host.exe') -Compress
bdd env prepare --mode native --dir . --native $native --prewarm $queue --prewarm-policy handoff --url http://127.0.0.4:5410/health --expect ready
```

佇列限 2 至 8 輪，在同一工作樹的 loopback IP 上使用不同埠、實例及輪次。首輪健康端點須回傳 JSON，包含 `ready: true` 以及清單內除 `origin` 外的四個欄位。啟動回執中的 `prewarm.requested` 代表要求的輪數，不能證明後續服務已啟用。

只有提供 `--prewarm` 才能指定一次 `--prewarm-policy`。請依接續的確定程度與機器可用資源選擇。

| 策略 | 何時開始準備下一輪 |
| --- | --- |
| `ready`（預設） | 本輪服務通知就緒後立即開始。適合已確定會連續執行的工作。未接續時仍需回收提前建立的資源。 |
| `handoff` | 收到就緒通知且服務正常結束、確認接續下一輪後才開始，可與前輪的清理重疊。未接續、跳輪、服務失敗或確認前取消時都不預熱。 |
| `staged` | 本輪空資源建好後、呼叫 `activate` 前開始。下一輪的初始化可與本輪的安裝和校驗重疊，同一佇列的兩次 `initdb` 仍依序執行。適合確定會接續且有餘裕同時保留兩份資源的主機。 |

每次最多預熱下一輪的一份空資源。即使提前準備完成，仍須等本輪通知就緒、服務正常結束並精確指定下一輪的 `runId`，且兩層清理都成功，才能啟用下一輪。重複或過期的就緒通知無效。取消、啟用失敗或未達交接條件時，調度器會等候已開始的預熱並回收資源。預熱失敗不重試，待本輪結束後一併回報預熱與清理錯誤。

CLI 只向指定的原生預熱程序提供 `BDD_PREWARM_QUEUE`。明確指定策略時，才傳入 `BDD_PREWARM_POLICY` 並在回執增加 `prewarm.policy`。宿主原有的佇列和策略不會傳給子程序。

需要分輪授權時，宿主可從核准的機密來源提供 `BDD_SERVICE_TOKEN` 與 `BDD_SERVICE_NEXT_TOKEN`。CLI 只將已設定的值交給該原生預熱程序，不寫入啟動回執。DailyTask 試驗站限兩輪，這組授權須搭配佇列，與舊版 `DT_PILOT_GRANT`、`DT_PILOT_NEXT_GRANT` 擇一使用。兩輪各自使用獨立的空叢集、資料庫、角色及登入。

為相容舊版，只有明確指定 `--mode native` 且未啟用探測，啟動陣列正好為目前 Node 執行檔與本套件 `tools/dailytask-pilot/service.mjs` 的兩個絕對路徑時，才傳遞舊版授權。Git 存證、清理工具和其他服務均不繼承舊版授權。

## 服務端介面

1. 在建立任何子程序前取出並刪除佇列、策略及授權環境變數。用 `checkPrewarmPolicy(policy, raw !== undefined)` 核對策略，再以 `parsePrewarmQueue(raw)` 解析佇列，逐列核實專案允許的版本與目標。各輪授權由擁有者分開提供。不可把清單當作寫入授權。
2. 呼叫 `runEnvironmentQueue(rounds, {signal, policy, prepare, activate, serve})`。由 `prepare(round, prewarmed, signal)` 建立獨立空資源，前輪完全釋放成功後，`activate(resource, round, signal)` 才能安裝及核實本輪身分。兩者各回傳有 `close()` 的物件。回傳前若失敗，建立者自行清理半成品並拋出例外。
3. `serve(round, active, onReady, signal)` 在確認服務可用後呼叫一次 `onReady?.()`，所有策略都需要這項通知才能接續。最後一輪沒有回呼。完成服務、驗證擁有者授權及指定接續輪次後才回傳下一輪的 `runId`，不接續就不回傳代碼。取消時服務需響應 `signal` 並結束監聽。
4. 調度器依序釋放使用中的物件與外層資源。錯誤、取消、未指名接續或輪次不符時會釋放預熱資源。交接後重新核實監聽程序、身分、資料庫及實例，再用 [CLI 流程](../../bdd-local-test/references/workflow-cli.md) 的 `--verified native --reuse` 驗證該輪。每輪重新登入。
