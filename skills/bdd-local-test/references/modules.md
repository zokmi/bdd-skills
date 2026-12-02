# 模組情境集

情境照**功能模組**持續維護，證據照 **issue** 封存。這份說明模組怎麼切、MODULE.md 怎麼寫、編號與撞號怎麼處理。

## 為什麼分兩層

| | 證據（截圖、REPORT.md、verification.json） | 情境（.feature） |
|---|---|---|
| 性質 | 某個 commit 當下的驗證快照，結案後不再改 | 功能「現在應該怎樣」，隨需求演進 |
| 放哪裡 | `.bdd/<單號>-<主題>/` | `.bdd/modules/<portal>/<主路由>/` |

同一個模組被多張單修改時，後一張單**修改模組裡的情境**，不另寫一份。issue 層只留本輪的結果與證據，`verification.json` 記錄跑了哪些模組情境。

模組 `.feature` 與 `MODULE.md` 進 Git；issue 層非圖片紀錄保存在本機，只有 issue 交付明確需要的已核對截圖留在 Redmine，不提交。供代理執行驗證時暫存的其他圖片讀取後立即刪除，不封存、不交付。忽略規則與既有資料遷移見 [版控分工](version-control.md)。

## 模組怎麼切

- 預設 **portal＋主路由**，例如 `organizer/schedule-settings`、`organizer/matches`、`member/ad-cooperation`；排程程式用 `job/<程式名>`。
- 共用元件、全站樣式的外溢情境放 **shared 模組**：`<portal>/shared/<元件名>`，例如 `organizer/shared/category-tabs`。
- 一個模組一個目錄，目錄內一份 `MODULE.md` 與若干 `NN-<英文主題>.feature`。不要在模組目錄底下再開子模組。

## MODULE.md

```markdown
---
prefix: SS
paths:
  - Project/frontend/organizer-portal/src/app/pages/schedule-settings/**
  - Project/backend/EventPlatform.BLL/Services/ScheduleSettingService.cs
issues:
  - 5349
  - 5354
removed:
  - SS-07 #5400 需求取消，改由賽程結果頁處理
---

# organizer/schedule-settings 賽制管理

- 入口：organizer-portal 賽程管理 > 賽制管理（/race/:raceId/schedule-settings/:divisionId）
- 範圍：賽制列表、組別賽制編輯、儲存列
```

| 欄位 | 說明 |
|------|------|
| `prefix` | 2–3 個大寫英文字母，整個 repo 內唯一 |
| `paths` | 對應程式路徑（glob，`**` 跨目錄）；`node bdd.mjs modules --base` 依此從異動檔案找出模組 |
| `issues` | 新增或修改過本模組情境的單號 |
| `removed` | 已刪除的編號：`<編號> #<單號> <原因>`；這些編號不可再用 |

`modules --base`、無單號的 `quality-plan --base` 及整單檢查從共同祖先計算分支差異。`quality-plan --issue` 的本批選測直接以指定的回饋前 commit 比對候選工作區。兩種範圍均檢查暫存、工作區及未被 Git 忽略的未追蹤檔。跨模組搬移檔案時，舊路徑與新路徑分別對應到各自的模組。

front matter 之後的正文寫給人看：入口、範圍、注意事項。

## 編號

- 模組內流水號，新增的用 `node bdd.mjs modules --next-id --module <模組>` 取得（現有與已移除的最大號加一）。
- 用過的號碼不重用；刪除情境時在 `removed` 記一行。
- 修改既有情境的預期：改在原地，補上本單的單號標籤，例如 `@SS-03 @#5349 @#5410 @UI`。
- 每個情境要有：一個編號、至少一個單號標籤、至少一個 `@UI`／`@API`／`@DB`。

## 檢查

```bash
node "<skill 目錄>/scripts/bdd.mjs" modules --lint
node "<skill 目錄>/scripts/bdd.mjs" modules --path "src/orders/list.ts" --path "src/orders/detail.ts" --brief
node "<skill 目錄>/scripts/bdd.mjs" modules --base HEAD --brief --group-unmatched
```

`modules --base` 和 `--path` 可加 `--brief` 查看命中的模組名稱及各自的 `fileCount`。`unmatched` 保留全部未對應路徑。需要查看各模組的完整 `files` 清單時，省略 `--brief`。

若很多未對應檔案共用目錄，加上 `--group-unmatched` 可將 `unmatched` 改為未對應檔案總數 `unmatchedCount` 和群組陣列 `unmatchedGroups`，也可搭配 `--brief`。各組依原順序收錄連續位於同一目錄的檔名，例如 `{"directory":"docs/","files":["a.md","b.md"]}`。根目錄的 `directory` 為空字串，其餘包含結尾的 `/`。依序將每組的 `directory` 與每個檔名直接串接，即可還原完整的未對應路徑清單。全部命中時總數為 0，群組為空陣列。

情境文件送審前執行 `modules --lint`。exit 1 會列出編號或前綴重複、編號前綴不符、缺單號或驗證手段標籤、重用已移除編號、缺 MODULE.md 或格式錯誤。修正後再送審。

同檔有多筆問題時可用 `modules --lint --compact`。`problemCount` 是問題總數，`problemGroups` 按原順序將連續相同的 `module`、`file` 合為一組。各組的 `items` 保留每筆的 `rule`、`line`、`message`；將組上的 `module`、`file` 加回每筆即可還原完整診斷。通過時問題數為 0，群組為空陣列。

單一模組審核可用 `modules --lint --focus-module <模組名稱>`。模組名稱使用 `.bdd/modules/` 下的完整相對名稱（以 `/` 分隔並符合大小寫）。工具仍檢查整個 repo，保留該模組、所有重複前綴及無主 Feature 的完整診斷，`outsideModules` 列出其餘模組的名稱與問題數，`totalProblemCount` 是全庫問題數。可合併 `--compact`，此時 `problemCount` 只計已列明細。即使全部問題都在範圍外，退出碼仍為 1。需要範圍外明細時省略 `--focus-module`。

## 並行分支撞號

兩分支新增相同編號時，依[並行分支撞號](module-maintenance.md#並行分支撞號)處理。

## 遷移舊資料（使用者要求時）

使用者要求整理舊 issue 情境時，依[遷移舊資料](module-maintenance.md#遷移舊資料使用者要求時)執行。
