# 品質閘門維護驗證

## 環境、測資與代理交接

在 Node.js 24 執行 `npm run benchmark:preparation -- 6`。交替比較八項逐筆與批次作業。環境含冷建置、暖重用及來源更新，兩側各重建兩次。測資透過本機 API 讀取八鍵、補兩筆並用記憶體 SQLite 比對。交接比較另啟 CLI 與宿主建票，兩側都使用同一工程排程器，核實逐組回執。僅量測[宿主操作](preparation-batch.md)，不含產品編譯、正式資料庫或模型排隊。

要單獨比較兩版共用 Chrome，在兩份原始碼上用同一支 Test-LifecycleBenchmark.mjs，每對互換順序。CLI 路徑後傳入 `1 shared baseline` 對照 `1 shared`，後者選用單連線與末次平行查證。`1 shared overlap` 只並行末次查證，`1 shared light` 另用輕量設定，僅供無視覺需求的獨立對照。分列 closeMs、末次核實至完成的 finalMs 與整輪 ms，核對 stopAcknowledged、closeSocketReused 及測試次數，避免把重疊時間相加。

## 瀏覽器生命週期與代理回執

從插件根目錄用相同的已驗證 Microsoft CLI 執行，第二個參數為比較對數。每對交替兩種順序。每輪兩筆訂單、一次性票據、獨立頁面及四次 API 與 SQLite 核對。比較相同常駐 CLI 工廠下的逐組獨立程序和共用程序，含最終清理。控制端能力不足回退時不可當成共用樣本。回執固定於測前建立，不含真實模型排隊。

```sh
node skills/bdd-local-test/tests/Test-LifecycleBenchmark.mjs "<playwright-cli.js 絕對路徑>" 4
node skills/bdd-local-test/tests/Test-ReceiptBenchmark.mjs
```

回執基準在兩個版本使用相同測試檔，各執行兩次，每次 25 筆。獨立工作執行緒依 5、25、45、65、85 毫秒輪流發布，主執行緒核對兩份真實檔案。waitMs 自開始等候計算，receiptMs 自開始發布計算，包含檔案寫入、通知與原件核實。兩者分開列中位數與 P95。

## 日常入口回歸

從根目錄執行 `npm run benchmark:daily -- 6`，以相同訂單交替執行 separate 與 auto 各六次。每次全新具名工作階段，含開關、UI、API、SQLite 查回與計時保存，不含服務啟動、代理及審核。兩邊使用同一計時器，分列總時間、瀏覽器啟動、UI 時間與呼叫次數。任何錯誤都以非零結束，不計成零秒。以 `node skills/bdd-local-test/tests/Test-QualityBenchmark.mjs batch` 對照既有手寫批次。先前已使用批次的流程不能套用 separate 的改善率。

將命令末尾的 batch 分別換為 `separate wrong-state` 與 `auto wrong-state`，確認兩邊均因狀態斷言失敗退出，環境錯誤不算檢出。另用 `node --test skills/bdd-local-test/tests/daily-run.test.mjs` 驗證錯頁、錯序、缺證及計時衝突。

## 隔離同集基準

目前以 Node.js 22.13 以上（內建 `node:sqlite`）、已安裝的 `@playwright/cli` 及瀏覽器執行
`node skills/bdd-local-test/tests/Test-QualityBenchmark.mjs`。測試以隔離瀏覽器、
loopback HTTP 服務及臨時 SQLite 讀取同一筆訂單，分開呼叫及批次呼叫各跑三輪。

2026-11-25 在 Windows 以 Node.js 24.22.1、Playwright CLI 0.1.25 與 Chrome 實測。兩種策略各三輪，每輪六項斷言皆通過。分開呼叫每輪五次，中位數 11,538 ms；批次每輪三次，中位數 7,464 ms。兩者皆計入 `open` 與 `close`。另以錯誤的 UI 預期值執行批次測試，回報 `FAILED` 並以狀態碼 1 結束。

## Claude Code Hook 驗證

變更技能的批次操作指引後，可從插件 repo 根目錄執行下列命令。測試需要已登入的 Claude Code CLI 與上述基準測試環境。`UserPromptSubmit` Hook 會載入目前工作區的技能，讓代理選擇操作方式，並回傳該輪的斷言結果、耗時及 Token 用量。

```sh
node skills/bdd-local-test/tests/Test-QualityAgent.mjs --version candidate
```

加上 `--inject-failure` 可確認代理在錯誤預期下只執行一次，並回報 `FAILED`。
