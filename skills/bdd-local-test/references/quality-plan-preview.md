# 精簡選測計畫

- **需要閱讀全部明細**時，在原有 `quality-plan` 命令加 `--compact`。省略的 Feature `reason` 沿用計畫的 `reason`。有 `tags` 的情境依原順序取符合 `^@[A-Z]{2,3}-\d{2,}$` 的標籤為 `ids`、取 `@UI`、`@API`、`@DB` 為 `methods`，兩者去掉開頭的 `@` 並保留重複項。未附在情境上的編號及需核對全文的標記都保留。現有完整 JSON 呼叫方式仍適用。
- **只需分工或抽查**時，加 `--preview-output "<新檔路徑>"`，放在已存在的 Git 忽略目錄或工作區外。工具寫入完整原始計畫並回傳 `previewPath`、檔案 SHA-256、HEAD、閘門、狀態、計數及 Feature 路徑。先看 `bddStatus` 和 `staticPassed`，檢查 lint、未映射路徑及阻塞數量。即使 exit 0 且有選入情境，仍可能是 `BLOCKED`。`indexedScenarios` 只計已列出的情境，`requiresFullFeature` 中每個檔案都須讀取全文。
- **只需狀態與數量**時，用 `--preview-output "<新檔路徑>" --brief`。回執省略兩份路徑清單，以 `counts.features` 表示選入檔數，`counts.requiresFullFeature` 表示需讀全文的檔數。其餘回執欄位及完整預覽檔與一般預覽相同。

用回執的路徑與雜湊執行 `--read-preview <previewPath> --sha256 <sha256>`。預設回傳 `bddStatus`、`staticPassed`、`lint`、`unmatched`、`blockers`。許多未映射路徑共用目錄時，診斷查詢及 `--section engineering` 可加 `--group-unmatched`，以 `unmatchedCount` 與 `unmatchedGroups` 取代 `unmatched`。依序把每組 `directory` 加在各 `files` 檔名前即可還原原清單。只要處理某類問題時，可用 `--section blockers`、`--section lint` 或 `--section unmatched` 讀取該類完整明細。三種查詢都回傳 `bddStatus`、`staticPassed` 與三類問題的 `counts`，可依計數繼續查其他類別。`--section unmatched` 也接受 `--group-unmatched`。

- 核對這份計畫實際採用的異動檔案時，用 `--section paths` 取得 `bddStatus`、`staticPassed` 與原順序的 `paths`（含已映射與未映射者）。配合本批範圍與原始 diff 查核，另以診斷查詢處理阻塞。
- 只審核須讀全文的檔案時，看精簡回執的 `counts.requiresFullFeature`。大於零就用 `--section requires-full-feature` 取得 `requiresFullFeature` 路徑陣列，依序逐檔讀取。需要全部選入的路徑來分工時，用 `--section features` 取得 `features` 與 `requiresFullFeature`。
- `--feature <路徑>` 使用 `features` 內的完整路徑。指定一次回傳該 Feature 物件，指定多次則按要求順序回傳陣列，重複路徑會保留。任一路徑未選入時整批失敗。加 `--compact` 可省略能由標籤還原的 `ids`、`methods`，保留每個 Feature 的選取理由與未掛接編號。舊列的標籤與欄位不一致時，保留原列。
- `--section engineering` 回傳上述診斷與原計畫的 `engineeringChecks`，包含每項的 `id`、`path`、`action`、`expected`、`evidence`。沒有工程檢查時該欄為 `[]`。只要工程檢查清單與診斷數量時用 `--section engineering-checks`，核對 `bddStatus`、`staticPassed` 及 `counts`；有待處理問題時再依類別讀取明細。核對特定 ID 時在 `--section engineering-checks` 後重複加 `--check "<ID>"`，回傳原順序與完整檢查欄位；任一 ID 缺少時整批停止。

```sh
node "<skill 目錄>/scripts/bdd.mjs" quality-plan --read-preview "<預覽檔>" --sha256 "<sha256>" --feature "<Feature A 路徑>" --feature "<Feature B 路徑>" --compact
```

批次核准派工使用 `--issue`、`--run-id`、`--output` 建立含候選版本驗證的選測檔。`--compact` 與 `--preview-output` 只供閱讀計畫。
