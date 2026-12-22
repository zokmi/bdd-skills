# 4A 場地排程查漏基準

在儲存庫根目錄執行，使用 Node.js 及本機樣本。無須 PDD Kit、雲端帳號或已啟動的產品服務。

```sh
node experiments/pdd-schedule/coverage/rules.mjs | node skills/bdd-local-test/scripts/bdd.mjs scenario-gaps --rules - --dir skills/bdd-scenario-audit/evals/fixtures/schedule
node --test skills/bdd-local-test/tests/scenario-gaps.test.mjs
```

[規則轉接程式](rules.mjs)讀取 [C# 四列固定答案](../tests/Program.cs)，以共同分鐘交集重新核對，將 540、600 分鐘轉為 09:00、10:00。甲已有該段排程，乙為空。從同場地的後方相接列取時長，依 [HasConflict 半開區間](../src/Schedule.cs) 推導前方相接。業務副作用依[排程範例](../../../skills/bdd-local-test/references/scenario-coverage.md)給定。原始 C# 測試與 PDD 證據均不變。

| 甲／乙與時段 | 必要結果 | 預期定位 |
|---|---|---|
| 甲 09:30–10:30 | 拒絕且兩場地資料不變 | [SC-01](../../../skills/bdd-scenario-audit/evals/fixtures/schedule/01-rejected.feature) 第一列 |
| 甲 08:30–10:30 | 拒絕且兩場地資料不變 | SC-01 第二列 |
| 甲 10:00–11:00 | 只新增指定資料，保留原時段 | [SC-02](../../../skills/bdd-scenario-audit/evals/fixtures/schedule/02-accepted.feature) 第一列 |
| 乙 09:00–10:00 | 只新增指定資料，保留原時段 | SC-02 第二列 |
| 甲 08:00–09:00 | 只新增指定資料，保留原時段 | SC-02 補一列 |

預期 covered 4、missingInput 1、其餘 0。第五筆來自規則推導，並非求解器產生的反例。測試會在副本補列並重跑，驗證五筆都有對應斷言。這組數字只描述所列規則的文件覆蓋程度。沒有產品 API 實測，禁止授予 Proven。

其他專案可直接依[規則輸入說明](../../../skills/bdd-local-test/references/scenario-gaps.md)提供可追溯的 JSON 案例。C# 轉接程式只適用於此樣本。
