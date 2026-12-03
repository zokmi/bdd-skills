# 精簡選測計畫

| 本次需要 | quality-plan 選項與回執 |
|---|---|
| 狀態、數量 | `--preview-output "<新檔路徑>" --brief`。`counts.features` 與 `counts.requiresFullFeature` 取代兩份路徑清單。 |
| 分工、抽查 | `--preview-output "<新檔路徑>"`。工具將完整計畫寫入既有 Git 忽略目錄或工作區外，回傳 `previewPath`、SHA-256、HEAD、閘門、狀態、計數及 Feature 路徑。 |
| 全部明細 | `--compact`。省略的 Feature `reason` 沿用計畫 `reason`。從 `tags` 依原順序取符合 `^@[A-Z]{2,3}-\d{2,}$` 的 `ids` 和 `@UI`、`@API`、`@DB` 的 `methods`，去掉 `@` 並保留重複項。未掛接編號與須讀全文標記保留。也可直接取完整 JSON。 |

先核對 `bddStatus`、`staticPassed`、lint、未映射及阻塞計數。exit 0 且已選情境仍可能 `BLOCKED`。`indexedScenarios` 只計已列出的情境，`requiresFullFeature` 一律逐檔讀全文。

以 `--read-preview <previewPath> --sha256 <sha256>` 核對原檔，再按需選讀。預設回傳 `bddStatus`、`staticPassed`、`lint`、`unmatched`、`blockers`。同時需要幾類資料時，重複給 `--section` 可一次讀檔並合併回傳欄位。

| 要查什麼 | 加用選項 |
|---|---|
| 一類診斷 | `--section blockers`、`--section lint` 或 `--section unmatched`，附兩個狀態與三類 `counts`。預設診斷、unmatched 或 engineering 可加 `--group-unmatched`；依 `unmatchedGroups` 順序將 `directory` 接回各 `files` 還原清單，總數見 `unmatchedCount`。 |
| 實際異動 | `--section paths` 回傳兩個狀態及原順序的 `paths`（含未映射者），與本批範圍及 diff 核對。 |
| 來源與情境對照 | `--section mappings` 回傳兩個狀態、批次對應 `batchMappings` 與逐模組決策 `scenarioImpact`。原檔未記錄的清單為空陣列。可合併 `--section paths` 同時核對異動範圍。 |
| 需要全文或分工 | `counts.requiresFullFeature` 大於零用 `--section requires-full-feature` 取路徑。`--section features` 取 `features` 與 `requiresFullFeature`。 |
| 指定 Feature | `--feature <路徑>` 使用 `features` 內完整路徑，一筆回物件，多筆依指定順序回陣列，保留重複；任一未選入就整批失敗。`--compact` 保留選取理由、未掛接編號及標籤無法還原的舊欄位。 |
| 指定情境 | 單一 `--feature` 可重複加 `--scenario <ID>`，依原順序取含指定編號的列，可搭配 `--compact`。以 `ids` 為準，已掛接列省略時依 `tags` 還原。保留全文與未掛接標記，缺任一編號即停止。 |
| 工程檢查 | `--section engineering` 回完整診斷及 `engineeringChecks`（`id`、`path`、`action`、`expected`、`evidence`，無檢查為 `[]`）。`--section engineering-checks` 回完整檢查清單、狀態及診斷計數，可重複加 `--check "<ID>"` 依原順序讀指定檢查，缺任一 ID 即停止。 |

```sh
node "<skill 目錄>/scripts/bdd.mjs" quality-plan --read-preview "<預覽檔>" --sha256 "<sha256>" --feature "<Feature A 路徑>" --feature "<Feature B 路徑>" --compact
```

批次核准派工用 `--issue`、`--run-id`、`--output` 建立含候選版本驗證的選測檔；`--compact` 與 `--preview-output` 供閱讀。
