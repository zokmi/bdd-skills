# 合併情境與文件合規審核的回覆

兩項審核同次派工時，回傳一個 JSON 物件。`issues` 使用[情境審核者指引](../../bdd-local-test/references/scenario-reviewer.md)的五欄問題列。`audit` 另記文件合規審核結果。

```json
{
  "issues": [],
  "audit": {
    "reviewer": "實際審核者",
    "scope": [],
    "version": "候選 commit 與工作區狀態",
    "sources": [],
    "lint": {"status": "未執行", "exitCode": null, "modules": null, "problems": []},
    "findings": [],
    "coverage": {"covered": [], "missing": [], "unknown": [], "notApplicable": []},
    "pending": [],
    "excluded": [],
    "verdict": "待確認／阻塞",
    "productTest": "未執行產品實測"
  }
}
```

`audit.findings` 依[合規清單](reviewer.md#回報)填入真實位置、規範依據與修正建議。確定違反檔頭、編號、標籤或模組歸屬規範可在此列必修。`sources` 記來源路徑及版本，缺少的必要資料與原因填入 `pending`。依覆蓋情況、未解缺漏與待確認項目判定 `audit.verdict`。即使 `issues` 為空也須獨立給出合規結論。主代理分別記錄兩項結果。

將每項業務或 UI 承諾填入 `audit.coverage` 對應陣列。下例假設需求 R1 要求已出貨訂單拒絕退款，R2 要求取消後留在原頁；受審文件僅涵蓋 R2。

```json
{
  "covered": ["R2｜UI流程｜refund.feature OR-03｜取消後仍顯示原訂單明細"],
  "missing": ["R1｜業務邏輯｜已出貨訂單須拒絕退款，退款申請仍為零筆"],
  "unknown": [],
  "notApplicable": []
}
```

此例在 `findings` 列 R1 必修，`audit.verdict` 填 `FAIL`。`unknown` 記尚缺的依據，`notApplicable` 記已確認不適用的原因。以字串附上依據即可；同功能跨檔覆蓋時指向實際 Feature 與 ID。
