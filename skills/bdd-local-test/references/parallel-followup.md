# 主代理追蹤與採納

派工表按組別及 attempt 追至結果或阻塞。逾時查原組是否仍在跑，確認中斷才將未交付項記未執行。缺前置只阻塞相依項。組員只交身分與原件位置，主代理核對版本、統計及證據。

1. 同一核准清單用 [parallel-summary --brief](parallel-summary.md) 核對採納。一筆查 `firstIssue`，多筆先讀 `SUMMARY.md` 的 Adoption issues。採納缺口勿判產品失敗。
2. 採納後按 `nonPassing` 找到需複測項。需分頁初查用 `--limit 3` 存雜湊，按組或狀態查[分頁](summary-pages.md)。未完或失敗查[續測](resume-run.md)，多組用 `run resume --preview --brief --limit 3`。
3. 以 `summaryPath` 逐項查證，總報告連各組報告及紀錄，依實際工作區及清單寫當輪總 `verification.json`。跨 repo 或版本分開保留 SHA 與結果。

全範圍實測、失敗／阻塞／未執行皆零且同版證據齊全，才記全過並追[獨立結果審核](result-report-review.md)至結論。已授權回寫者按[階段條件](stage-writeback.md)完成一致性及線上回覆獨立審核。合併模式核對推送後的遠端 SHA。

整合、推送、封存與服務停止由主代理依原收尾流程統籌。所有使用組釋放共用服務後才判定是否停止，子代理不得清理其他組的證據、資料或 worktree。
