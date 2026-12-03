# 模組查詢與 lint 診斷

```bash
node "<skill 目錄>/scripts/bdd.mjs" modules --lint
node "<skill 目錄>/scripts/bdd.mjs" modules --path "src/orders/list.ts" --path "src/orders/detail.ts" --brief
node "<skill 目錄>/scripts/bdd.mjs" modules --base HEAD --brief --group-unmatched
```

`modules --base` 和 `--path` 可加 `--brief` 查看命中的模組名稱及各自的 `fileCount`。`unmatched` 保留全部未對應路徑。需要查看各模組的完整 `files` 清單時，省略 `--brief`。

只需分派已命中的模組並核對缺口規模時，加 `--count-unmatched`，以 `unmatchedCount` 取得未映射檔數。可與 `--brief` 合用。計數大於零且需判定歸屬時，省略該旗標讀取所有未映射路徑。

若很多未對應檔案共用目錄，加上 `--group-unmatched` 可將 `unmatched` 改為未對應檔案總數 `unmatchedCount` 和群組陣列 `unmatchedGroups`，也可搭配 `--brief`。各組依原順序收錄連續位於同一目錄的檔名，例如 `{"directory":"docs/","files":["a.md","b.md"]}`。根目錄的 `directory` 為空字串，其餘包含結尾的 `/`。依序將每組的 `directory` 與每個檔名直接串接，即可還原完整的未對應路徑清單。全部命中時總數為 0，群組為空陣列。

情境文件送審前執行 `modules --lint`。exit 1 會列出編號或前綴問題、缺單號或驗證手段、兩種類型並列於同一情境、`@UI流程` 缺 `@UI`、重用已移除編號或模組格式錯誤。lint 接受未分類的舊情境；送審時依本次差異核對新增或實質修改者的類型與需求覆蓋。

同檔有多筆問題時可用 `modules --lint --compact`。`problemCount` 是問題總數，`problemGroups` 按原順序將連續相同的 `module`、`file` 合為一組。各組的 `items` 保留每筆的 `rule`、`line`、`message`；將組上的 `module`、`file` 加回每筆即可還原完整診斷。通過時問題數為 0，群組為空陣列。

單一模組審核可用 `modules --lint --focus-module <模組名稱>`。模組名稱使用 `.bdd/modules/` 下的完整相對名稱（以 `/` 分隔並符合大小寫）。工具仍檢查整個 repo，保留該模組、所有重複前綴及無主 Feature 的完整診斷，`outsideModules` 列出其餘模組的名稱與問題數，`totalProblemCount` 是全庫問題數。可合併 `--compact`，此時 `problemCount` 只計已列明細。即使全部問題都在範圍外，退出碼仍為 1。需要範圍外明細時省略 `--focus-module`。
