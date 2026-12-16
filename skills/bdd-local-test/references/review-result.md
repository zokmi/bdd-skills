# 審核結果

每個適用節點（情境、合規、範圍、UI、報告、截圖、一致性、回覆、交付）每次獨立審核都交一份 [review-result.json](../schemas/review-result.schema.json)。[通過範例](../assets/examples/review-result.json)須替換示意值。唯讀代理在對話交 JSON，主代理依授權保存，另保留原節點明細。併審分 gate，重審提高 attempt，不覆寫。缺原件或版本時保留[阻塞回執](review-failure.md)，不臆造 SHA。

1. 主代理指定 runId、gate、審核次序、受測工作區及固定原件。範圍用 execution-scope 和完整 approved-plan.json，每工作區一份回執。送出前用 [issue-reply-draft](issue-reply-draft.md) 和完整草稿 JSON，與刊登後回執分開。其他節點用該版不可變原件或含各檔雜湊的清單。不要把回執寫回受審原件。revision 用 parallel-plan --revision 取得，subjectSha256 對原始位元組計 SHA-256。
2. checks 逐項列 item、status、findingIds。範圍以 Feature 相對路徑#情境ID 或工程 ID 覆蓋該工作區全部核准項。PASS 用空陣列。其他狀態每個 findingId 對應一筆同 gate、item、status 的 reviewFailures，依[失敗欄位](review-failure.md)加唯一 findingId，省略逐列 version，版本統一取 revision。多個子條件分 item。必修優先 FAIL，未知項保留 BLOCKED，無必修但仍有缺件不得 PASS。
3. 在受信任工作區執行，從 stdin 傳 JSON。參數取自原派工，勿從待驗回執反推。未授權寫檔時可直接用管線。

```sh
node "<skill 目錄>/scripts/bdd.mjs" review-check --repo "<工作區>" --subject "<固定原件>" --run-id R1 --gate execution-scope --attempt 1
```

僅 valid、eligibleToProceed 皆 true 且已人工核實獨立性、條號、原件、因果與授權才放行。exit 0 含合法失敗回執，1 退補，2 查輸入及環境。主代理只交 verdict、counts、nextAction、原件位置，需修正才讀對應 findingId。舊 --version 模式不產生放行許可。

未通過的有效回執以 `findings[].checkIndex`、`status` 和 `failureIndexes` 定位同份原件的 checks 與 reviewFailures。先依索引查阻塞和必修，再核對實際檔案。缺項時 `missingItemIndexes` 對應派工要求的順序，不是已交回的 checks 順序。這些索引皆從零起算，重審後不能跨 attempt 沿用。
