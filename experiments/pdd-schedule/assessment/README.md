# 4B 場地排程判讀基準

使用 [C# 固定案例](../tests/Program.cs)的四筆輸入和[排程規則](../coverage/rules.mjs)產生核准斷言。另列合成 API 回應與查回值，模擬已留存的本輪原件。範例不會啟動產品，沒有登入、資料庫、PDD Kit 或雲端依賴。所有 SHA 與身分都僅供測試。

在儲存庫根目錄以 PowerShell 重放。第一行在全新暫存目錄建立樣本，第二行唯讀分析。實際審核時須從獨立核實的交接紀錄取得摘要。

```powershell
$sample = node experiments/pdd-schedule/assessment/sample.mjs | ConvertFrom-Json
node skills/bdd-local-test/scripts/bdd.mjs assess-assertions --root $sample.root --sha256 $sample.sha256
node --test skills/bdd-local-test/tests/assertion-assessment.test.mjs
```

| 場景 | 觀察及預期判讀 |
|---|---|
| SC-01 | 甲 09:30–10:30 部分重疊、08:30–10:30 完整包含，拒絕後兩場地皆不變 |
| SC-02 | 甲 10:00–11:00 相接、乙 09:00–10:00 不同場地，只新增指定資料，保留原時段 |
| 兩案皆符合 | 四列、八條斷言，二通過。額外推導的 4A 反向相接未列入本輪 |
| SC-01 第二列拒絕後仍寫入 | 一通過、一失敗。如實記錄則比較 PASS，誤稱兩案通過則 FAIL |
| 只驗拒絕、已確認沒查回 | 留下拒絕的 Tested，未驗留空。宣稱整案通過則 FAIL |
| 原件暫不可讀或錯版 | 無其他確定錯誤時 BLOCKED。禁止挪用其他輪次 |

[判讀規格](../../../skills/bdd-local-test/references/assertion-assessment.md)與[回歸測試](../../../skills/bdd-local-test/tests/assertion-assessment.test.mjs)另含跨組、工程檢查、補拍、部分執行與分類限制。

## 盲測

執行 `node experiments/pdd-schedule/assessment/blind.mjs` 取得結果獨審及回覆獨審的題目與附檔位置。由未看答案的審核者按各自技能作答，先保存回答，再依兩份 evals.json 的 expected_output 與 assertions 逐題比對。記錄結論及遺漏的理由，區分報告和產品判定。這些題目只供離線評估，不回寫工單。
