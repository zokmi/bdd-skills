# 本機並行調度

接續[本輪查詢](run-query.md)。僅限可信、同一台機器、所有代理都遵守以下流程的批次。CLI 管理執行權，不代跑測試、不停止服務、不呼叫業務 API。借用服務只解除本組占用。舊輪或混用舊代理時僅人工核對，禁止自動重派。

沿用 run 的 `--dir`、`--run-id`。首次接入或目標變動先核對[共用登記](run-registry.md)。缺觀察、身分不符或失聯不可推定已釋放。

## 每組取得執行權

主代理[批次領取](run-schedule.md)後，工作端核對本次組別、attempt 和指紋，直接接續第 2 步。

1. 沿用本輪最新就緒建議，勿逐組重查整批。情境先[記前置時刻](run-clock.md)。各組加 `--group <組別>`。先 `claim --assignment-sha256 <本組 assignmentSha256>`。只接受本次成功回執的 claimId。競爭失敗或回執遺失先重查，不能拿別人的 claimId 開跑。
2. 後續操作都帶 `--claim-id <claimId>`。保持 idle，重核前置後 `start` 成功才執行，隨即更新觀察為 running。獨立組各自取得，毋須等別組完成。狀態改變須更新快照。過期、版本漂移或失聯時保留占用。
3. 獨占 data 寫入前必讀[寫入查證](run-write.md)，先 begin-write，未確認不得送出或重送。首個正式情境操作後在 finish 或 interrupt 前依[計時](run-clock.md)登記 first-operation。
4. 依[採納規則](parallel-summary.md)交齊原件並更新 completed、resultSha256 與 released。`finish` 重新核對通過與釋放，成功才解除依賴。整輪仍需獨立審核。

異常或切換客戶端依[復原](run-recovery.md)，逾時不解鎖。
