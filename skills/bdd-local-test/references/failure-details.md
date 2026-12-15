# 實測失敗

result.json 的 contractVersion 填 2。每個 failed 情境或工程項保留 expected、actual、非空 evidence（實際觀察的相對位置），另填 failureDetails。尚未定位時勿猜根因；確認後 rootCauseStatus 改 confirmed，codeEvidence 填受測版本的 path、line、snippet，依[引用規則](review-failure.md)核對原碼。勿含敏感值。

```json
{"category":"business-rule","reason":"已出貨仍受理退款","reproduction":["選已出貨訂單","提交退款"],"rootCauseStatus":"unconfirmed","codeEvidence":null,"nextAction":"核對退款服務狀態判斷"}
```

無法完成操作列 blocked 並交代缺件，不用模擬證據代替。舊 v1 結果可供歷史彙整，不作 v2 完成依據。
