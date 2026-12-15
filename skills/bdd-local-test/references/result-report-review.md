# 結果報告審核

未通過須逐項回傳[原因與程式碼證據](review-failure.md) JSON。

階段或最終實測完成後，將本輪核准清單、報告、驗證原件、`roundIndex`、受測 HEAD 與證據位置交給獨立唯讀的 [bdd-result-audit](../../bdd-result-audit/SKILL.md)。主代理將審核者、版本、缺漏與結論記入既有報告的[結果報告審核](../assets/REPORT-template.md#結果報告審核)。有缺漏先補正再複審，需要重測時沿用實測前審核流程。
