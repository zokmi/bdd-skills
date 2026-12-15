# 首案就緒交接

按組及執行 attempt 交 UTF-8 JSON，主代理把兩份回執原樣嵌入 [run-state v2](../assets/examples/run-state.json) 的對應組。獨立盤點未派工僅列待核實項。先交已就緒組，不等全批。回執沿用核實的同一資源，不為產生回執重啟服務或重建測資。

- 共用欄位見範例。runId、groupId、attempt、assignmentSha256 綁定本次派工。observedAt 不晚於主快照，validUntil 用最早失效期限，含時區。每資源一次，resourceId、owner 對應派工。ready 附非空脫敏 evidence 位置。pending 或 blocked 填 reason，無證據用空陣列，缺項不代表不存在。
- [environment-result.json](../assets/examples/environment-result.json) 按[服務契約](../schemas/environment-result.schema.json)填 environmentResult。先核實有效設定、版本、端點及健康，主代理依獨立核對值填 serviceConfigs（資源 ID 對有效設定 SHA-256），非派工 UI/API 端點另填 serviceEndpoints。borrowed 僅釋放使用權，不停機。
- [fixture-result.json](../assets/examples/fixture-result.json) 按[測資契約](../schemas/fixture-result.schema.json)填 fixtureResult。主代理依核准前置填 tenant、requiredStates（資源 ID 對所需狀態）。首案 firstItemId、角色、租戶、可見性與查回狀態須相符，共用讀取須 reusable。不要把此處 ready 當成[可清理](fixture-retention.md)。
- 同工作區共用 reviewResults 下的[範圍回執](review-result.md)，各組以 reviewId 引用，reviewAttempt 依主代理指定。保留授權、階段、角色、路由和前置核對。run status 看 receiptIssue，run summary --role coordinator --brief --needs 只取缺口。主代理須查原件，CLI 不連服務、不驗簽、不授權。變動重核再更新快照。
