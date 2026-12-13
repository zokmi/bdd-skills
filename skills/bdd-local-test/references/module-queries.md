# 模組查詢與 lint 診斷

## 找受影響模組

只需分派模組並確認缺口數時，用下式。指定檔案改用可重複的 `--path <路徑>`。

```sh
node "<skill 目錄>/scripts/bdd.mjs" modules --base HEAD --brief --count-unmatched
```

`modules --base`、無單號的 `quality-plan --base` 及整單檢查從共同祖先計算差異。`quality-plan --issue` 的本批選測以指定的回饋前 commit 為基準。兩者都納入暫存、工作區及未忽略的未追蹤檔，搬移按新舊路徑各自映射。

| 要查的內容 | `--base`／`--path` 的輸出 |
| --- | --- |
| 已命中的模組 | `--brief` 列名稱與各組 `fileCount`。需完整 `files` 時省略。 |
| 未映射檔數 | `--count-unmatched` 只給 `unmatchedCount`。 |
| 未映射路徑 | 預設 `unmatched` 列全路徑。大量同目錄檔案可用 `--group-unmatched` 取總數與 `unmatchedGroups`。與計數旗標擇一。 |

兩種未映射旗標均可搭配 `--brief`。分組依原順序合併連續同目錄檔名，各組的 `directory`（根目錄為空，其餘以 `/` 結尾）直接加上各 `files` 即可還原路徑。全部命中時總數為 0、群組為空。

## 情境文件送審

`modules --lint` 檢查模組格式、編號、前綴、重用刪除編號、缺單號或手段、兩種類型並列、`@UI流程` 缺 `@UI` 等問題。舊情境可無類型。新增或實質修改者依差異另審分類及需求覆蓋。

- **同檔多項**　`--compact` 以 `problemCount` 回報問題數。`problemGroups` 將連續相同的 `module`、`file` 合併。各組 `items` 的 `rule`、`line`、`message` 加回組鍵即可還原診斷。通過時為 0 與空陣列。
- **指定模組**　可重複傳 `--focus-module <模組名稱>`，例如 `--lint --compact --focus-module shop/orders --focus-module shop/returns`。使用 `.bdd/modules/` 下完整、區分大小寫的相對名稱（`/` 分隔）。全庫掃一次，列指定模組、所有重複前綴及無主 Feature。去重後單一模組回 `focusModule`，多個則按指定順序回 `focusModules`。`outsideModules` 保留其餘模組名與問題數，`totalProblemCount` 是全庫總數。合用 `--compact` 時 `problemCount` 只計已列明細。全庫有問題就退出 1，即使都在範圍外。要看其明細時省略聚焦旗標。
