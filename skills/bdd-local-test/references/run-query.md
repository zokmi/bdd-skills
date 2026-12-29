# 唯讀派工查詢

[批次查詢](run-batch.md)／[自動選組](run-schedule.md)／[耗時分析](run-explain.md)。

限可信本機，不授權。3 換成空缺數。

```sh
bdd run summary --role coordinator --brief --limit 3 --dir "<派工根目錄>" --run-id "<本輪 ID>"
```

- ready 按核准順序列組、attempt、雜湊及首項，omitted 為餘數。counts、gapCount 計全輪。firstGap 依待查寫入、中斷、核准順序排序。--gap-limit N 列前 N 筆處置與原因統計。交接加 [--needs](run-needs.md)。
- next --brief 無下一組查 reason、action、owner。status --brief 看全輪。皆可加 --group ID。交接用 summary --role worker --group ID --brief。明細省略 --brief。
- 結束碼 1 查契約或重審，2 查輸入、檔案、身分及一致性。0 仍須查原件。初建、過期或變動先[核實快照](run-observation.md)。

核對參與者、首項及整組依賴，資源不同先拆組送審。多組 coordinationEnabled 為 true 或單組 action 為 check-and-claim 才[領取](run-coordination.md)，否則人工核對。

running 勿重派，waiting 等前置或釋放，unknown 查原件，候選改變保留舊清單重審。unverified、incomplete 查[證據](parallel-summary.md)，部分通過不解鎖。completed 仍須彙總及獨立審核。

中斷、待查寫入或跨端查[復原](run-recovery.md)，報告查[耗時](run-insights.md)。
