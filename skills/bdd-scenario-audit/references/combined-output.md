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
