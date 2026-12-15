# 封存前交付核對

交[審核結果](review-result.md)及[失敗明細](review-failure.md)。

合併收尾在執行[封存命令](archive.md#封存)前，必須先完成 [已授權的 BDD 驗收回寫](closeout.md#已授權的-bdd-驗收回寫)。主代理回讀修正註記，將各項實測值對應到本輪受測 SHA、情境與結果。核准交付的圖片逐檔核對附件識別、連結及可讀性；多項引用同一張圖時核對各項可見細節。將來源與核對結果寫入報告〈issue 交付核對〉。

主代理將從 issue 回讀的實際註記和附件或替代證據交獨立子代理執行「Issue 回覆內容審核」。最終交付取得 `PASS` 後才依[服務停止](service-stop.md)與證據清理條件收尾。註記、附件、回讀或審核仍有缺漏時，保留本輪服務、`evidence/`、報告、驗證紀錄及 worktree，補正後重新回讀並送審。交付阻塞時回報待處理項目，暫停最終封存、`bdd.mjs prune --apply` 與 worktree 移除。

使用者明確只要報告／本機封存，或要求遷移舊資料時，依該限定範圍處理並記錄不適用原因；不擴張成 issue 更新或自動移除 worktree 的授權。進行中的交付不得套用舊資料遷移的 `--allow-local-only` 例外。

`bdd.mjs archive` 檢查本機內容，`bdd.mjs prune` 檢查封存涵蓋。`uploaded-verified` 表示 ZIP 附件已確認可下載；修正註記及必要附件的交付狀態由主代理回讀 issue 確認。
