# 整單檢查與無單號的模組選測

- 明確需要整單檢查時使用 `--issue <單號> --issue-scope issue`。未提供完整清單時，整單掃描所有模組。舊工單標籤僅供內部相容查詢。未改動模組納入符合本單與無舊單號的情境。受影響模組若同時有本單舊標籤與 `@core`，取上述情境與 `@core` 聯集，否則保留整個模組。完全移除舊標籤後，整單可能涵蓋全部情境。可一併修改已對應模組中仍存在的 Feature，包括 `<portal>/shared/<元件名>` 下的共用模組。共用 BDD 設定、其他模組的 Feature 或刪除 Feature 仍走 FULL。派工前核對實際異動、需補入的回歸、相依情境與刪除後的覆蓋。
- 無單號或使用 `--issue-scope issue` 時，仍可用 `--impact-scenario "src/orders/submit.ts=OR-07"` 提供模組內的來源對應。所有受影響來源皆有映射時，TARGETED 取映射情境、該模組所有 `@core` 與 `@P0` 的聯集。未提供完整清單的整單檢查另納入本單及無舊單號的情境，即使來源映射完整也要保留。模組有未映射來源、當輪修改 Feature 或索引不完整時保留整個模組。以 `scenarioImpact` 核對逐模組選取方式與缺漏。有單號的批次及整單規劃預設為 MEDIUM，無單號維持 HIGH。核對可界定的局部影響後使用 `--review-risk MEDIUM --impact-complete`。

## 依完整情境清單縮小整單範圍

從本單歷次核准的測試計畫、報告與本次需求整理所有仍有效的情境 ID，核對相依回歸、改號與退役紀錄。只有確認清單完整且外溢影響已核對時才使用下列方式。工具能檢查 ID 存在，無法判斷清單是否遺漏業務需求。只有單批紀錄或尚有疑問時，省略所有 `--issue-scenario`，保留上方保守選測。

```sh
node bdd.mjs quality-plan --base HEAD --issue 42 --issue-scope issue --issue-scenario OR-04 --issue-scenario OR-05 --impact-complete --review-reason "已核對本單歷次清單與本次差異"
```

- 每個 ID 重複傳一次選項，去重後記入 `issueScenarios`。無效 ID、未確認完整或用在批次會報錯。實際驗證請選涵蓋本次修改的基準，靜態檢查通過後才加 `--static-passed`。
- TARGETED 取清單與舊單號命中的聯集。未受影響模組只取聯集內情境。受影響模組另保留完整來源映射、`@core`、`@P0`。未提供來源映射時，模組需有清單或本單命中且有核心情境才能縮小。受影響模組的 Feature 有異動、索引不完整或來源映射不完整時保留整個模組。
- 高風險、要求 FULL 或無法界定影響範圍時維持完整回歸。工單號不寫回 Feature。
