# 回寫前的唯讀一致性審核

交[審核結果](review-result.md)及[失敗明細](review-failure.md)。外部 skill 缺欄由主代理依原件補證，無法補齊即阻塞。

已授權回寫時，主代理在寫入前依當下 issue 系統與單號、本批或整單的需求來源、repo／分支／commit 範圍、BDD 報告與可用 skill 清單，動態選擇最合適的唯讀一致性審核 skill。Redmine issue 且需要需求／程式雙向比對時優先選 `issue-code-consistency-check`；找不到適用 skill 時結果為 `UNAVAILABLE`，不得繞過審核。派子代理只讀原始需求、git 事實與證據，不修改程式、測試、BDD 輸出或 issue；只有 `PASS` 可進入[草稿審核](issue-reply.md#送出前草稿審核)，`FAIL`、`UNVERIFIED`、`UNAVAILABLE` 都停止 issue 寫入並回報原因。

由主代理交付目前 issue 與本次需求來源、本批或整單範圍、repo／分支／commit、報告與必要證據的可讀路徑。派工時列明使用的 skill、受審版本及對應條號。審核者讀取原件，回報逐項不一致或證據缺口與結論。無法存取原件時交付核對所需的內容。
