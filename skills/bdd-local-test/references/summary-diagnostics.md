# 缺組、歷史派工與採納異常

| 提供的派工與清單 | 可核對的範圍 |
| --- | --- |
| 新派工 | 省略 `--plan` 仍讀派工綁定的清單。漏交整組會列組名、缺少情境記未執行、`eligibleForReview=false`。全部缺少時只傳 `--plan` 與 `--output-dir` 即可產生缺項摘要。 |
| 歷史派工 | v1 派工沿用原指令，只核對所列派工檔。歷史彙總可讀 v1／v2 核准清單與當時紀錄。重新派工使用經審核的 v3 清單，v3 批次彙總一併提供受審選測檔。 |

獨立整合測試會建立及清除唯一的暫存 Git fixture，與產品及服務隔離。

```sh
node --test "<skill 目錄>/tests/parallel-contracts.test.mjs" "<skill 目錄>/tests/parallel-summary.test.mjs"
```

多筆問題先查 `SUMMARY.md` 的 `## Adoption issues`，需逐頁定位再用[分頁查詢](summary-pages.md)。
