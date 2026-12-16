# 實測失敗

result.json 的 contractVersion 填 2。每個 failed 情境或工程項保留 expected、actual、非空 evidence（實際觀察的相對位置），另填 failureDetails。尚未定位時勿猜根因；確認後 rootCauseStatus 改 confirmed，codeEvidence 填受測版本的 path、line、snippet，依[引用規則](review-failure.md)核對原碼。勿含敏感值。

```json
{"category":"business-rule","reason":"已出貨仍受理退款","reproduction":["選已出貨訂單","提交退款"],"rootCauseStatus":"unconfirmed","codeEvidence":null,"nextAction":"核對退款服務狀態判斷"}
```

無法完成操作列 blocked 並交代缺件，不用模擬證據代替。舊 v1 結果可供歷史彙整，不作 v2 完成依據。

## 異常證據採納

v2 的 failed 情境及工程檢查都要交非空的實體檔案。Markdown 引用須指向存在的段落，圖片須通過遮罩紀錄與雜湊核對。缺檔、空檔、錯圖或無法對應受測版本時，保留原失敗紀錄並補證。彙整的採納錯誤不能當成產品通過或失敗的結論。

標為 confirmed 時，用受測 Git 提交中的一般檔案、從 1 起算的行號及單行原文。路徑以儲存庫為根，用 / 分隔。彙整按本組引用批次讀取 Git 原件，核對去除首尾空白的行文。來源只有未提交修改或無法取得時保留觀察及重現步驟，根因列 unconfirmed。即使行文相符，仍由審核者確認因果。

## 定位 v2 異常

採納通過時，按組讀一次 `nonPassing[].result`，用原始位元組核對 `resultSha256`，再依 `attempt` 和從零起算的 `roundIndex` 核對輪次。每個未通過項的 `diagnostic.resultPointer` 指向該結果檔的 JSON Pointer，例如 `/scenarios/0` 或 `/engineeringChecks/1`。同一位置可讀預期、實際、重現步驟和後續處置。檔案已變更時重新彙整，不沿用舊索引。

`evidenceCount` 是引用數，並非獨立圖片數。`rootCauseStatus` 僅 failed 有值。對外回覆仍須依[逐條標準](issue-reply-criteria.md)核實觀察與適用版本，不直接貼出失敗原文、內部路徑或程式碼。
