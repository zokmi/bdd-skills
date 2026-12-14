# 本輪進度與下一組

僅查可信本機派工。查詢唯讀，不授予執行權。

```sh
node "<skill 目錄>/scripts/bdd.mjs" run summary --role coordinator --brief --limit 3 --dir "<派工根目錄>" --run-id "<本輪 ID>"
```

- 以空缺名額替換 3。ready 依核准順序列組、attempt、派工雜湊與首項，omitted 為其餘就緒組數。counts、gapCount 涵蓋全輪。firstGap 先列待查寫入、再中斷、其餘依核准順序。要分派準備工作才加 [--needs](run-needs.md)。
- 只問下一組用 `next --brief`，next 為 null 查 reason、action 與等待對象。看全輪用 `status --brief`。兩者可加 `--group ID` 篩輸出，去掉 --brief 看明細。單組交接用 `summary --role worker --group ID --brief`，需清單去掉 --brief。
- 結束碼 1 重審或查契約，2 查輸入、檔案、身分與一致性。0 仍查原件，不證明全過。初建、過期或狀態變動先[核實快照](run-observation.md)。

## 接手處理

- ready 依 item 核對首案或首個工程項，勿越過整組 dependsOn。首案只需部分資源應在送審前拆組。先核實參與者，再確認多組 coordinationEnabled 為 true 或單組 action 為 check-and-claim，才進[逐組領取](run-coordination.md)，其餘人工核對。
- running 找原組，勿重派。waiting 按 reason 補前置或等 owner 交付、釋放。unknown 不代表閒置，無快照查原件，候選改變保留舊清單並重審。
- unverified、incomplete 依[採納規則](parallel-summary.md)查結果、紀錄與證據。部分通過不解除依賴。completed 仍須整輪彙總及獨立審核。

中斷、待查寫入或跨客戶端查[復原](run-recovery.md)，耗時與報告查[統計](run-insights.md)。
