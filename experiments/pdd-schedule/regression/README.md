# 4D 場地排程反例轉回歸驗收

從儲存庫根目錄執行。只讀核准的 [3B 原件](../3b/README.md)，不需安裝 PDD Kit 或連線。命令列一次分析一份來源。

```sh
node skills/bdd-local-test/scripts/pdd-regression.mjs --dir skills/bdd-scenario-audit/evals/fixtures/schedule --source experiments/pdd-schedule --scope experiments/pdd-schedule/3b/scope.json --scope-sha256 fbc1f8aca1d055fabf8449902630a2af30aad0bdc93e2a2df2bb95427c08cac3 --evidence experiments/pdd-schedule/3b/sample.zip --run run1 --commit e57184dad5ecbc816e59e5ac10a494feafa9417f --manifest-sha256 5bab3858f0c5b404a994de8b552fbebc6317b7e60f39f933140d7331a689b36f
node experiments/pdd-schedule/regression/demo.mjs
node --test skills/bdd-local-test/tests/pdd-regression.test.mjs
```

[示範](demo.mjs)重複匯入最小包並加入 [CI 留存包](../3b/github-run.md)，兩份不同提交均獨立核對，離線均為 UNVERIFIED。相同規則、範圍、輸入和預期只保留一個 key。對照 [Program.cs](../tests/Program.cs) 及[業務規則](../../../skills/bdd-local-test/references/scenario-coverage.md#業務規則與反例)，甲已有 09:00–10:00，乙沒有排程。

| 變體 | 測試輸入 | 正確／錯版的衝突值 | 完整樣本 |
| --- | --- | --- | --- |
| start-only | 甲 08:30–10:30 | true／false | SC-01 完整包含列 |
| closed | 甲 10:00–11:00 | false／true | SC-02 相接列 |
| other-venue | 乙 09:00–10:00 | false／true | SC-02 異場地列 |
| weak | 四列行為不變 | 無差異 | reviewSpec，無候選 |

在暫存副本刪除相接列時，只建議補回 `| BDD-甲 | 10:00 | 11:00 |`。還原後三筆皆只建議重跑。4A 推導的前方相接列沒有本輪見證，不列入 4D。原件及原 Feature 不變。

輸入來自已審的 C# 測試原列。3B 核對原始基準、執行及證明失敗的完整紀錄，4D 用固定比較式獨立重播差異。函式結果不代表 API 新增或查回成功。後續依[撰寫與審核流程](../../../skills/bdd-local-test/references/pdd-regression.md)確認，不授予 Proven。
