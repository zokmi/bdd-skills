# 實測組逐情境留證

先定[留證方式](daily-workflow.md)。只做本組獨立審核 PASS、環境與權限已核實且前置就緒的項目。共用已驗服務與相容資料，缺口交 owner。一般備料授權不可直接寫 DB。

讀受測端 `.bdd/config.json`，優先用[內建轉送、createApi 與已啟用的 createDb](test-kit.md)，能力不足才寫本輪腳本。依[核准手段](verification-methods.md)選讀，混合情境同組逐項驗證。登入、登出或權限屬驗收目標時從指定初態實際操作。

- `@UI` 或瀏覽器前置用[具名 Playwright CLI](execution-ui.md)驗可見結果。
- `@API` 用指定身分呼叫[真實 API](test-kit-api.md)，留去敏請求與回應摘要，必要時查回 ID。
- `@DB` 用[唯讀查詢](test-kit-sql.md)，留語句及結果摘要。

可選用[逐筆留證](assertion-assessment.md)。

在 `REPORT.md#<情境編號>` 記操作、預期、觀察。逐項標通過、失敗、阻塞、未執行。只認真實路徑，模擬或缺前置記阻塞。失敗、模擬、已知缺陷或情境有誤時查[異常處理](execution-exceptions.md)。未授權勿重啟或改共用檔。
