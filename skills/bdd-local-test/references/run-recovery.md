# 中斷與跨端復原

沿用[本輪查詢](run-query.md)參數。resume --preview 唯讀列 action，可加 --group ID。

- --brief --limit 3 依待查寫入、中斷、核准順序列前三筆。省略限量依核准順序列全部待辦。
- 加 --action verify-write 聚焦待查寫入，其他處置名稱取自 actions。actions 計所選組，matched 計符合筆數，omitted 計未列待辦。
- retain 保留結果，review-plan 重審，restore-prerequisite 補前置，contact-owner 找原負責者，check-result-and-release 核對原件。

確認原程序狀態，執行中勿接管。無法完成時沿用[原組及 claim](run-coordination.md)，主代理執行 interrupt，仍保留占用。

1. 核實停機，保留原 attempt 的 result.json，同層寫 [resource-release.json](../schemas/resource-release.schema.json)。requestId 填 claimId，savedResult 相對本組 outputDir，兩檔逐項確認資源釋放。
2. [結清寫入](run-write.md)後才 `release`。重試保留舊檔、重審範圍、提高 attempt 並重新領取。失聯、逾時或缺觀察不解鎖。
3. 未登記結果、綁定漂移或 verify-participants 須回原根目錄核對原件與參與者。同 runId 跨根或舊清單仍占用會停用 coordinationEnabled，勿另建登記繞過。
