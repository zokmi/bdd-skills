# 結果報告審核

階段或最終實測完成後，主代理將本輪核准的驗證清單、`REPORT.md`、`verification.json`、受測版本與對應證據交給未參與實測或報告撰寫的唯讀子代理。

交接附 `verification.json` 原件、零起算 `roundIndex` 與完整 HEAD。對同一版原件，相同索引與 HEAD 只用 [verification-round](verification-round.md) 的 `--file`、`--index`、`--head` 取一次完整輪次，逐項核對引用它的情境與工程檢查。檔案變更或輪次不同則重新讀取。無法定位時回原件核對，版本、來源或證據不足時列缺漏。

- 逐項比對清單、實際操作、預期與觀察結果，核對結果計數及受測版本。
- 依[本輪截圖驗證審核](screenshot-review.md)目視確認核准的 UI 截圖可讀、對應情境與版本且已遮罩登記。使用 API／DB 替代證據時，核對其內容與對應斷言。
- 主代理將審核者、受測版本、缺漏與 `PASS`／`FAIL`／`BLOCKED` 記入既有報告的[結果報告審核](../assets/REPORT-template.md#結果報告審核)。有缺漏先補正再複審，需要重測時沿用實測前審核流程。
