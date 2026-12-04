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

`sources` 各記一次需求／規範的位置與版本。用同一條號及子條件識別各項承諾，讓 `coverage`、`findings` 與 `pending` 可互查。每項承諾只歸入一種覆蓋判定。

- `covered` 記 Feature／ID 與斷言，如「R2 取消｜UI流程｜refund.feature OR-03｜仍顯示原訂單」。Outline 分支可附例表列。
- `missing` 記完整範圍仍缺的預期，如「R1 拒絕｜業務邏輯｜已出貨訂單拒絕退款」。`findings` 用同一識別指出必修、依據與補法，整體判 `FAIL`。
- `unknown` 標明哪個子條件仍待判定，`pending` 以同一識別寫要補的資料。`notApplicable` 附需求依據。不重貼共用原文或整份 lint JSON；保留實際問題及可回查位置。
