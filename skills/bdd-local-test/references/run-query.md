# 本輪進度與下一組

只查可信本機派工。唯讀，無執行權。無快照人工核對，unknown 不代表閒置。

```sh
node "<skill 目錄>/scripts/bdd.mjs" run summary --role coordinator --brief --limit 3 --dir "<派工根目錄>" --run-id "<本輪 ID>"
```

- 以可用名額替換 3。ready 按核准順序列組、attempt、派工雜湊與首項，omitted 只計未列的就緒組。counts 與 gapCount 仍為全輪。待查寫入、中斷優先顯示於 firstGap，同級依核准順序。
- 加 `--needs` 按 ID 合併未核實資源，列 owner、firstGroup、組數 groups。排除已領取或前組未完者。預設三筆，--limit 各限 ready、needs，needsOmitted 記餘數。不可據此啟動或寫入。
- 只問下一組用 `next --brief`，action 為 check-and-claim 才可進入領取流程。無可派項時 next 為 null，查 reason、action 與等待對象。只看全輪用 `status --brief`。兩者可加 `--group <組別>`，只篩輸出。去掉 --brief 查原件路徑與明細。首項為首案或首個工程檢查，不越過整組 dependsOn。
- 多組摘要僅 coordinationEnabled 為 true 且已核實參與者才按[執行權](run-coordination.md)逐組 claim。其他情況人工確認，勿自動重派。初建、過期或狀態改變時先[核實快照](run-observation.md)。單組用 `summary --role worker --group ID --brief`，需清單去掉 --brief。仍查原件。
- 結束碼 0 仍須看狀態，1 重審或查契約，2 查輸入、檔案、身分與一致性。均不證明全過。

## 接手處理

| status | 下一步 |
|---|---|
| ready | 依 item 核對首案再派工。若首案不需整組資源，應在送審前拆組。 |
| running | 向原 agent 追蹤，不重派。 |
| waiting | 按 reason 補前置。dependency 等 owner 交付，資源或瀏覽器衝突等原組釋放。 |
| unknown | 核對原件或更新觀察。候選變動重審，保留舊清單，勿推定就緒。 |
| unverified / incomplete | 查結果、驗證紀錄與證據，再依[採納規則](parallel-summary.md)處理。部分通過不解除整組依賴。 |
| completed | 已通過該組結構檢查並核實完成。整輪仍需彙總及獨立審核。 |

中斷、待查寫入或跨客戶端續測查[復原](run-recovery.md)。查耗時與報告用[統計](run-insights.md)。
