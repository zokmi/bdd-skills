# 合併情境與文件合規審核的回覆

未通過須逐項回傳[原因與程式碼證據](../../bdd-local-test/references/review-failure.md) JSON。保留原欄位，併審任一項未過時在最外層共用 reviewFailures，依 gate 分列情境與合規問題。

合併派工時回傳一個物件。`issues` 採[情境審核者指引](../../bdd-local-test/references/scenario-reviewer.md)的五欄格式。`audit` 依[合規清單](reviewer.md#回報)獨立判定，即使 `issues` 為空也須填寫。

下例示範來源不可讀，即使 issues 為空也不能放行。

```json
{
  "issues": [],
  "reviewFailures": [{
    "gate": "文件合規", "status": "BLOCKED", "item": "R2",
    "version": "候選 SHA 與工作區指紋", "kind": "code",
    "basis": "派工清單 R2", "expected": "逐條核對退款斷言",
    "actual": "無權讀取退款模組", "reason": "無法核實情境覆蓋",
    "codeEvidence": null, "evidenceGap": "讀取 refund.feature 被拒，需同版唯讀副本",
    "fix": "取得副本後重跑 lint 並核對 R2"
  }],
  "audit": {
    "reviewer": "實際審核者",
    "scope": ["refund.feature"],
    "version": "候選 SHA 與工作區指紋",
    "sources": [],
    "lint": {"status": "未執行", "exitCode": null, "modules": null, "problems": []},
    "findings": [],
    "coverage": {"covered": [], "missing": [], "unknown": ["R2"], "notApplicable": []},
    "pending": ["R2 需同版 refund.feature"],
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
