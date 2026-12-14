# 失聯、失敗或切換客戶端

沿用[本輪查詢](run-query.md)的 run、目錄與輪次參數。

大量續測先查 `resume --preview --brief --limit 3`。actions 統計所選組，preview 依待查寫入、中斷、其他排序，同級照核准順序。omitted 為未列待處理數，全列省略 --limit。

`resume --preview [--group <組別>]` 唯讀列出 action。retain 保留已核實結果，review-plan 重審版本，restore-prerequisite 補前置，verify-write 查原寫入，contact-owner 核對原負責者，check-result-and-release 查原件。確認原執行者仍在工作時不得接管。

沿用[原組及 claim 參數](run-coordination.md)。無法正常完成時由主代理 `interrupt`，不會解鎖。核實原程序停止、保存原 attempt 的 result.json，並於同層放置符合 [resource-release 契約](../schemas/resource-release.schema.json)的 resource-release.json。requestId 填 claimId，savedResult 相對本組 outputDir，兩檔都須逐項確認資源已釋放。先[結清待查操作](run-write.md)，再 `release`。若需重試，保留舊檔、重新核准適用範圍，建立較大 attempt 重新取得執行權。無法核實時保留占用，逾時不自動解鎖。

缺少觀察時仍保留實際目標占用。未登記的結果或執行中派工綁定漂移時，先核對原件與所有參與者，確認後才可新增派工。

同一 runId 仍有舊清單或其他根目錄的執行權時，coordinationEnabled 會停用。遇到 verify-participants，先回原派工根目錄查明占用與釋放狀態，不可另建登記目錄繞過。
