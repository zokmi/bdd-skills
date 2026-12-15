# develop 合併檢核

交[審核結果](review-result.md)及[失敗明細](review-failure.md)。

在包含本次功能與最新 `origin/develop` 的乾淨候選 commit，**全套單元測試通過或專案編譯成功，任一項成功即通過合併檢核**。同一候選 SHA 已有可核對的成功紀錄時可直接採用。否則從專案文件、建置腳本或 CI 找出對應命令，擇一執行，成功即結束檢核。

單元測試須實際執行專案完整的單元測試集。只跑部分測試、找到零項測試或全部略過，都不足以證明全套通過。選擇編譯時須完成專案的實際編譯。首項失敗或無法執行時，可執行另一項。記錄候選 SHA、實際命令及各次結果。兩項皆未取得成功時，保留候選並回報原因，暫停推送。

1. **準備候選**。核對功能分支、目標 repo 與遠端 `develop`。依[版控分工](version-control.md)只提交本次修正、情境與共用設定。無法分離他人異動時停止並回報。保留已有的 feature 報告、驗證紀錄與核准證據，記下位置及原受測 SHA；合併也適用於沒有 BDD 紀錄的功能分支。
2. **整合、檢核與推送**。執行 `git fetch origin develop`，從最新 `origin/develop` 建立隔離的整合工作區。用 `git log origin/develop..<功能分支>` 及 diff 核對範圍後合併。已在 `develop` 的工作區須確認候選已包含最新遠端版本。衝突全部在 `.bdd/modules/` 時依[模組分支撞號規則](module-maintenance.md#並行分支撞號)處理，並以 `node bdd.mjs modules --lint` 核對修訂。其他未解衝突保留工作區並回報。候選定案後執行上述合併檢核；不為合併啟動 BDD 服務或派工。通過且推送已獲授權時，用非強制的 `git push origin HEAD:refs/heads/develop` 推送同一 HEAD，核對遠端 SHA。若遠端前進，重新整合並在新候選執行合併檢核。權限或分支保護拒絕時保留本機結果並回報。
3. 另有已授權的 BDD 驗收交付時，依[驗收回寫](closeout.md#已授權的-bdd-驗收回寫)辦理。
4. **記錄交付**。列出合併前後 SHA、候選上實際執行的全單元測試或編譯結果，以及推送與遠端核對狀態。若另有 BDD 驗收，標明其受測分支與 SHA，已回寫的註記送[回覆內容審核](issue-reply.md#issue-回覆內容審核)。有實測服務或報告時依[服務停止](service-stop.md)與[最終報告](closeout-report.md)處理，再依[清理規則](closeout-cleanup.md)核對本機檔案與 worktree。只有合併檢核時直接記錄命令與結果，不追加 BDD 輪次或驗收截圖。
