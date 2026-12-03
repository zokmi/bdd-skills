# 建立 BDD 輸出前檢查 Git 忽略規則

## 忽略規則

只需判定能否建立輸出時，用 `gitignore --check --brief`。回執包含 `failureCount`、`trackedOutputCount` 及各自的首筆 `firstFailure`、`firstTrackedOutput`，沒有問題時首筆為 `null`。需要修正時再讀完整或分組明細。同時指定分組選項時以精簡回執為準，三種格式的退出碼相同。

每次開始 BDD、切換 repo/worktree 或整合分支後，建立輸出前執行：

```text
node "<skill 目錄>/scripts/bdd.mjs" gitignore --repo "<git 根目錄>"
```

預設用 Git 實際忽略結果驗證預期路徑及現有 `.bdd` 檔案；缺漏時在根目錄 `.gitignore` 附加有標記的規則區塊，保留原始內容，已符合規範則不修改。整個 `.bdd/` 被忽略時會補上父目錄放行規則，讓 Git 能遍歷 modules。重跑不重複新增。`--check` 僅檢查，適合專案明確禁止自動修改時使用。

JSON 的 `failures` 提供路徑與匹配規則，`trackedOutputs` 列出已追蹤產物；exit 0 = 通過、1 = 缺漏或已追蹤產物、2 = 執行錯誤或規則衝突。巢狀規則導致補齊後仍不符合時還原本次修改；既有管理區塊失效時停止並回報，先查明衝突。不修改巢狀／全域規則、不自動停止追蹤、不刪除產物。已追蹤資料依[已追蹤輸出的遷移](tracked-output-migration.md)處理。

大量路徑受同一條規則影響時可用 `gitignore --check --compact`。`failureCount` 為問題總數，`failureGroups` 依原順序合併連續相同的規則。各組的 `paths` 共用 `expectedIgnored` 與 `rulePrefix`。逐路徑還原時，`rulePrefix` 為 `null` 代表 `rule: []`，其餘為 `rule: [rulePrefix + "\t" + path]`。Git 顯示的引號或跳脫若使規則無法完整還原，該筆保留原始 `path`、`expectedIgnored`、`rule`。已追蹤產物預設列在 `trackedOutputs`。同一主題有許多已追蹤產物時，可在 `--check` 加 `--group-tracked`（可與 `--compact` 併用），改讀 `trackedOutputCount` 與 `trackedOutputGroups`。依序串接各組 `directory` 和各筆 `files` 可還原原始路徑清單。檢核仍使用全部路徑及相同結束碼。

依專案規範更新 `.gitignore`；已有明確相反規範時先回報差異，不自行覆蓋。建議以預設排除、明確保留的方式避免新增執行產物誤入版控：

```gitignore
/.bdd/*
!/.bdd/modules/
!/.bdd/config.json
/.bdd/modules/**/*
!/.bdd/modules/**/
!/.bdd/modules/**/*.feature
!/.bdd/modules/**/MODULE.md
```

檢查模組子目錄沒有被其他規則忽略，並以 `git check-ignore -v --no-index <路徑>` 核對報告被排除、模組情境及共用設定可追蹤。若專案整個忽略 `.bdd/`，需先調整父目錄規則才能保留 modules；不要用 `git add -f` 繞過。
