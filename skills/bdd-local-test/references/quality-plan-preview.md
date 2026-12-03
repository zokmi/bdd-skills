# 選測預覽

用 `quality-plan --preview-output <新檔> --brief` 把完整計畫寫到既有 Git 忽略目錄或工作區外。先讀回執的 `bddStatus`、`staticPassed` 和 `counts`。exit 0 仍可能是 `BLOCKED`。`indexedScenarios` 只計已列出的情境。需要所有 Feature 路徑時，建立預覽可省略 `--brief`。

後續查詢沿用同一回執的 `--read-preview <previewPath> --sha256 <sha256>`。按手上的問題選擇範圍。

| 本次要核對 | 查詢方式 |
|---|---|
| 失敗原因 | 對非零計數加對應的 `--section blockers`、`--section lint` 或 `--section unmatched`；可在一次查詢合併，各附狀態與診斷計數。無 section 時回傳三類完整診斷。未映射路徑多時，含 unmatched 的診斷可加 `--group-unmatched`，依序串接每組 `directory` 和 `files`，總數見 `unmatchedCount`。 |
| 異動與情境對照 | 同次傳 `--section paths --section mappings`，用原順序的 `paths` 對照 diff、`batchMappings` 及 `scenarioImpact`。舊預覽缺映射欄位時回傳空陣列，須另核對覆蓋。 |
| 全文與分工 | `counts.requiresFullFeature` 大於零時用 `--section requires-full-feature` 取路徑並逐檔讀全文。派工需要全部路徑時一次用 `--section features` 取得兩份清單。 |
| 指定 Feature 或情境 | 以完整路徑重複傳 `--feature <路徑>`，一筆回物件，多筆依請求順序回陣列並保留重複。查單一 Feature 可加多個 `--scenario <ID>`，依原檔順序取列；任一路徑或 ID 缺少即失敗。這兩種查法都可加 `--compact`，並保留全文與未掛接標記。 |
| 工程斷言 | `--section engineering-checks` 回傳清單、狀態及診斷計數。依負責範圍重複加 `--check <ID>`，取回原檔順序的動作、預期與證據；缺 ID 即失敗。需同看完整診斷時用 `--section engineering`。 |

`--feature` 與 `--section` 分開查。精簡情境列省略可由 `tags` 還原的欄位：依序取符合 `^@[A-Z]{2,3}-\d{2,}$` 的 `ids` 和 `@UI`、`@API`、`@DB` 的 `methods`，去掉 `@` 並保留重複。明列的舊欄位優先。整份計畫用 `--compact` 時，省略的 Feature `reason` 沿用計畫理由。

批次派工用 `--issue`、`--run-id`、`--output` 產生含候選版本的選測檔，將路徑與雜湊交給審核者。
