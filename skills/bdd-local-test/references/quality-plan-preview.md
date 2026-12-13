# 選測預覽

`quality-plan --preview-output <新檔> --brief` 把完整計畫存入既有 Git 忽略目錄或工作區外。先查回執 `bddStatus`、`staticPassed` 和 `counts`，exit 0 仍可能是 `BLOCKED`。`indexedScenarios` 只計已列情境。建立時已需要全部 Feature 路徑，可省略 `--brief`。

以下參數接在 `quality-plan --read-preview <previewPath> --sha256 <回執雜湊>` 後，可合併多個 section。

| 核對項目 | 參數與結果 |
| --- | --- |
| 非零缺口 | 對應選 `--section blockers`、`--section lint`、`--section unmatched`，可同取，附狀態及診斷計數。需要三類全部明細才省略 section。含 unmatched 的診斷可加 `--group-unmatched`，以 `unmatchedCount` 確認總數，再將每組 `directory` 與各 `files` 依序串回原路徑。 |
| 異動與映射 | `--section paths --section mappings` 同取原序 `paths`、`batchMappings`、`scenarioImpact`。舊預覽缺少映射時為空陣列，須另查覆蓋。 |
| 全文或分工路徑 | `counts.requiresFullFeature` 非零用 `--section requires-full-feature` 取全文路徑。分工用 `--section features` 取得兩份清單。 |
| 工程斷言 | 單組用 `--section engineering-checks --check <ID>`，可重複 ID 參數。按原檔順序取動作、預期與證據，另附狀態與診斷計數。省略 `--check` 取全部工程項。需工程項及三類完整診斷才選 `--section engineering`。 |

**混合派工**　`--feature A.feature --scenario A-1 --section engineering-checks --check E2` 一次取情境與工程項。可搭配診斷、paths 或 mappings，不需要工程項時省略工程參數。例如 `--feature A.feature --section blockers --section unmatched --group-unmatched` 可合併讀取阻塞及分組缺口。回傳 `selected` 陣列與工程結果，任一篩選落空整批停止。

**逐項審 Feature** 不加 section 時，重複 `--feature <完整路徑>` 可取多檔。單檔回物件，多檔依請求順序回陣列並保留重複。

只審指定情境時，每個 Feature 後接一或多個 ID，如 `--feature orders.feature --scenario OR-01 --scenario OR-02 --feature returns.feature --scenario RT-01 --compact`。同一路徑可分組，每組按原序取列，單列多個 ID 命中只回一次。多檔篩選漏列任一組 ID，或指定的 Feature、情境或工程 ID 缺少，整次查詢失敗。

兩種 Feature 查詢皆可加 `--compact`，保留全文旗標與未掛接標記。精簡列以明列的舊欄位優先。否則從 `tags` 依原序取符合 `^@[A-Z]{2,3}-\d{2,}$` 的 `ids` 與 `@UI`／`@API`／`@DB` 的 `methods`，去掉 `@` 並保留重複。整份計畫的 `--compact` 另將相同的 Feature `reason` 從計畫理由繼承。

要交付含候選版本的批次選測檔時直接用[派工輸出](quality-gate-batch.md)，`--preview-output`、`--compact` 與批次 `--output` 分別使用。

只有預覽檔與雜湊時，用 `--section counts` 取全案計數與狀態。分列已索引、未索引情境及需讀全文的 Feature 數。合併查詢時仍計全案。舊檔沒有 paths 時省略路徑數。

預估每組工作量可用 `--section feature-counts` 取全案 counts 和原序 featureCounts。逐檔列 indexed、unindexed，須讀全文才標 requiresFullFeature。數量用於分工，審核仍須查對應情境。

已知受測提交時加 `--expect-head <完整 SHA>`。檔案雜湊一致但 HEAD 不同或缺漏時停止。此選項只核對原件，不讀取工作樹或確認未提交異動。
