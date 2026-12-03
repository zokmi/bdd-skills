# 合併情境與文件合規審核的回覆

合併派工時回傳一個物件。`issues` 採[情境審核者指引](../../bdd-local-test/references/scenario-reviewer.md)的五欄格式。`audit` 依[合規清單](reviewer.md#回報)獨立判定，即使 `issues` 為空也須填寫。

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

每項業務或 UI 承諾各記一筆。例：取消退款後仍看到原訂單，可在 `covered` 記「R2｜UI流程｜refund.feature OR-03｜取消後顯示原訂單」。若 R1 還要求已出貨訂單拒絕退款，且全範圍查無斷言，則 R1 記入 `missing`，在 `findings` 列必修並判 `FAIL`。依據缺失填 `unknown` 與 `pending`，已確認不適用則於 `notApplicable` 交代理由。`sources` 保留各來源的路徑與版本。
