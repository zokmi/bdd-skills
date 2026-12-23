# 自動計時與代理交接

主代理在可信本機、已確認本輪目錄及核准分組後，對每個組別和 attempt 於實際送出前執行一次。這只建立計時原件，執行權仍按[派工契約](run-coordination.md)取得。目錄須已存在，限本輪私有目錄，代碼限 1 至 96 個英數、點、連字號和底線。

```sh
node "<skill>/scripts/bdd.mjs" run handoff --dir "<本輪目錄>" --run-id R1 --dispatch --group member --attempt 1
```

將回傳的 workerDir 絕對路徑交給本組。重派用新 attempt，接續同一次工作沿用原路徑。不要把全部組別的建立時刻當作真正送出時刻。目錄已存在時先核實原件，勿因此重派。

## 實測組

只在該組命令的程序環境設定 BDD_HANDOFF_DIR 為 workerDir。不同工具若每次開新殼層，須每次設定。不要設定全域變數、共用路徑或讓主代理查詢混入。範例為 PowerShell。

```powershell
$env:BDD_HANDOFF_DIR = '<本組 workerDir>'
node "<skill>/scripts/bdd.mjs" run summary --dir "<本輪目錄>" --run-id R1 --role worker --group member --brief
```

- 既有插件 CLI 自動計時。scenario-gaps 記 planning，cli-session 內部分記 browserStart、route（open 返回後等探測結果）與 restore，test-account login 記 login，cli-screenshot 記 evidence，verification 記 report。其餘命令記 tool。還原登入狀態與登入送出均需另驗身分。handoff 和 profile 自身不計。
- 由本組執行 claim、start、first-operation 時，自動採用成功登記的時刻。正式操作仍按[首案時刻](run-clock.md)登記，不能以命令結束代替實際操作。既有登記簿仍是執行權依據。
- 外部程式、獨立 playwright-cli 與代理閱讀不會自動被偵測。腳本可匯入 scripts/lib/run-handoff.mjs 的 measureWorker，只包裝原本就要執行的函式。例如 `await measureWorker('apiAction', query)`。正式操作用 uiAction、apiAction、dbAction 或 engineering，準備可用 planning、browserStart、route、restore、login。失敗須由原操作拋出，函式正常返回不等於斷言通過。
- 只記種類、時間與失敗旗標。計時未保存、程序中斷或未設環境變數均須列缺口，禁止為補計時重送寫入。操作返回才有完整區間。結束後清除本組程序環境變數。

## 查回與判讀

各組交回後由主代理在未設定該變數的程序執行下列唯讀查詢。將摘要併入[整輪報告](run-profile.md)，不重複加總。

```sh
node "<skill>/scripts/bdd.mjs" run handoff --dir "<本輪目錄>" --run-id R1
```

- 依 dispatchToFirstMs 由長到短逐組列出歷次嘗試。dispatchToWorkerMs 是派工原件建立至第一筆受測工具或包裝操作開始，包含送出、排隊、代理讀取與程序啟動。workerToFirstMs 是該時刻至首操作。unobservedBeforeFirstMs 是後一段內沒有區間覆蓋的時間，不能推定閒置。
- readyToClaimMs、claimToStartMs、startToFirstMs 是必要前置就緒至領取、領取至啟動、啟動至首次操作。兩組時間線可能交疊。firstSource 優先取 registry，無登記則採最早的正式操作嘗試 operation。缺值或順序倒置為 null，列於 gaps。無登記簿的工程組在報告註明不適用。
- steps 各階段的 ms 取區間聯集，count、failed 仍各次計數。firstAt 是第一次嘗試的開始，firstSuccessAt 和 firstSuccessMs 是首次正常返回那一次的開始時刻與耗時。嵌套及跨組時間不可直接相加。時刻皆為 UTC，耗時單位毫秒。
- 僅作診斷，不作驗收、授權或真正代理收到訊息的證明。若組別代碼不相容，保留原派工身分並依原件手工分析。
