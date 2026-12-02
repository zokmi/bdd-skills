# 整單檢查與無單號的模組選測

- 明確需要整單檢查時使用 `--issue <單號> --issue-scope issue`。整單範圍掃描所有模組，納入目前仍存在的本單標籤情境。未改動的模組僅取符合單號的情境。即使本批沒有差異，仍可執行這些歷史情境。TARGETED 在同一受影響模組已有本單 `@#<單號>` 和 `@core` 時選取兩者聯集。缺任一類標籤時保留該模組全部情境。可一併修改已對應模組中仍存在的 Feature，包括 `<portal>/shared/<元件名>` 下的共用模組。共用 BDD 設定、其他模組的 Feature 或刪除 Feature 仍走 FULL。派工前核對實際異動、需補入的回歸、相依情境與刪除後的覆蓋。
- 無單號或使用 `--issue-scope issue` 時，仍可用 `--impact-scenario "src/orders/submit.ts=OR-07"` 提供模組內的來源對應。所有受影響來源皆有映射時，TARGETED 取映射情境、該模組所有 `@core`、`@P0` 與本單情境聯集。模組有未映射來源、當輪修改 Feature 或索引不完整時保留整個模組。以 `scenarioImpact` 核對逐模組選取方式與缺漏。有單號的批次及整單規劃預設為 MEDIUM，無單號維持 HIGH。核對可界定的局部影響後使用 `--review-risk MEDIUM --impact-complete`。
