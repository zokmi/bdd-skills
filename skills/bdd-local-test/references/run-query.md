# 唯讀派工查詢

限可信本機。查詢不授權。將 3 換成空缺名額。

```sh
node "<skill 目錄>/scripts/bdd.mjs" run summary --role coordinator --brief --limit 3 --dir "<派工根目錄>" --run-id "<本輪 ID>"
```

- ready 按核准順序列組、attempt、雜湊、首項，omitted 為餘數。counts、gapCount 計全輪。firstGap 優先待查寫入、再中斷、再依核准順序。加 --gap-limit N 看前 N 筆處置及全輪原因計數。準備交接才加 [--needs](run-needs.md)。
- 下一組用 next --brief，空則查 reason、action、owner。全輪用 status --brief。兩者可加 --group ID。單組交接用 summary --role worker --group ID --brief。明細省略 --brief。
- 結束碼 1 查契約或重審，2 查輸入、檔案、身分及一致性。0 仍須查原件。初建、過期或變動先[核實快照](run-observation.md)。

核對參與者、首項及整組依賴，資源不同先拆組送審。多組 coordinationEnabled 為 true 或單組 action 為 check-and-claim 才[領取](run-coordination.md)，否則人工核對。

running 勿重派，waiting 等前置或釋放，unknown 查原件，候選改變保留舊清單重審。unverified、incomplete 查[證據](parallel-summary.md)，部分通過不解鎖。completed 仍須彙總及獨立審核。

中斷、待查寫入或跨端查[復原](run-recovery.md)，報告查[耗時](run-insights.md)。
