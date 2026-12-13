# 本機執行與複測

先讀本 worktree 的 `.bdd/config.json`，優先用內建轉送、`createApi` 與已啟用的 `createDb`。工具缺少必要能力才寫本輪腳本。[內建實測工具](test-kit.md)

純合併走[合併檢核](develop-merge.md)。另有 BDD 任務時依[驗證階段](execution-workflow.md)界定本批或整單。已授權回寫且交付模式未定時依[收尾模式](closeout-mode.md)先驗開發回饋，階段回寫審核 PASS 才驗受影響回歸。

初測、修正後複測及同步後重跑，每輪都先做[執行模式判定](execution-mode.md)。環境確認後，兩組以上可獨立且有名額就[並行派工](parallel-bdd.md)，共享資源有衝突的組序列執行。情境未改可沿用撰寫審核。

範圍審核 PASS 且[環境與資料庫確認](environment-confirmation.md)完成後才實測。由 owner 核對[服務](service-startup.md)與[測資](service-data-preparation.md)。

### 6. 逐情境執行

依[核准手段](verification-methods.md)逐項驗證。混合情境由同組執行，登入、登出與權限若屬驗收目標必須從指定狀態實際操作。

- `@UI` 或瀏覽器前置依[具名 Playwright CLI 與附圖](execution-ui.md)操作，核對可見結果。
- `@API` 依[真實 API](test-kit-api.md)以指定身分呼叫，保留去敏請求與回應摘要，必要時依 ID 查回。
- `@DB` 依[資料庫工具](test-kit-sql.md)只下查詢，留查詢語句及結果摘要。

- 在 `REPORT.md#<情境編號>` 記錄操作、預期與觀察。
- 優先共用符合斷言前置與授權範圍的資料，前一情境的結果也可接續使用。確有缺口時用 UI／API 補建。無法走真實路徑且具寫入授權時才直接寫 DB 並註明。[序列備料與狀態核對](service-data-preparation.md#序列執行時提前準備測資)
- 結果分通過、失敗、阻塞、未執行。真實路徑驗證成功才記通過。失敗列預期、實際及可疑的檔案行號，環境或前置不足記阻塞。模擬 API、token 或權限得到的畫面加 `@模擬` 標籤，備註已確認的畫面與待真實登入複測的項目。單元測試、唯讀資料檢查可列〈補充佐證〉，原情境保留阻塞。
- 情境誤解需求時修訂模組 Feature，在〈情境修訂〉說明依據。維持需求預期，交[獨立情境審核](scenario-review.md)後重跑。`@已知缺陷` 照跑，若通過則說明原判斷與實際結果。

### 6-1. 修正、重啟、複測，直到可驗證的 all pass

發現失敗時，依[修正與複測](fix-and-retest.md)保存實際結果、辨識原因、完成已授權的修正並在正確版本重新驗證。
