# 模組情境集

## 為什麼分兩層

各單共同維護 `.bdd/modules/<portal>/<主路由>/` 的現行規格，既有情境直接更新。`.feature`、`MODULE.md` 進 Git。每次驗證的 `REPORT.md`、`verification.json` 與截圖放在 `.bdd/<單號>-<主題>/`。結案保留原 commit 的快照，紀錄列出實測情境。非圖片留本機，Redmine 只收必要且已核對的交付圖，代理暫存圖判讀後即刪。[版控與遷移](version-control.md)

## 模組怎麼切

以 portal 與主路由分目錄，如 `organizer/schedule-settings`。排程用 `job/<程式名>`。共用元件或全站樣式的外溢情境用 `<portal>/shared/<元件名>`。每個模組目錄直接放一份 `MODULE.md` 與 `NN-<英文主題>.feature`，不再巢狀切分。

## MODULE.md

```markdown
---
prefix: SS
paths:
  - src/organizer/schedule-settings/**
  - src/services/ScheduleSettingService.cs
issues:
  - 5349
removed:
  - SS-07 #5400 需求取消，改由賽程結果頁處理
---

# organizer/schedule-settings 賽制管理

入口：賽程管理 > 賽制管理
範圍：賽制列表、組別賽制編輯與儲存
```

`prefix` 為全 repo 唯一的 2–3 個大寫英文字母。`paths` 用 repo 相對 glob（`**` 跨目錄）對應程式。`issues` 收錄新增或修改情境的單號。`removed` 用 `<編號> #<單號> <原因>` 保留刪除紀錄。正文記入口、範圍及注意事項。

## 編號

- 新增用 `node bdd.mjs modules --next-id --module <模組>` 取現有與已刪編號的最大號加一。修改沿用原號、補本單，刪除登記 `removed`，用過的號碼不得重用。
- 每個情境標一個編號、至少一個單號與一個手段（`@UI`／`@API`／`@DB`）。同一 Feature 可含業務規則與畫面流程，按情境分寫。新增或實質修改時各選一個主要類型及風險等級，如 `@SS-03 @#5349 @#5410 @P1 @業務邏輯 @UI`。[類型與範例](feature-guide.md)

## 檢查

獨立合規審核者在受測工作區執行 `modules --lint`。單模組審查依[唯讀 lint](../../bdd-scenario-audit/references/reviewer.md#唯讀-lint)核對全庫診斷與本次範圍的關聯。模組查詢與命令見[查詢與診斷](module-queries.md)。

## 並行分支撞號

[合併時處理撞號](module-maintenance.md#並行分支撞號)。

## 遷移舊資料（使用者要求時）

[將舊 issue 情境整併到模組](module-maintenance.md#遷移舊資料使用者要求時)。
