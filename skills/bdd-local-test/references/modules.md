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
- 修改既有情境的預期時沿用原編號，補上本單及主要類型，例如 `@SS-03 @#5349 @#5410 @P1 @業務邏輯 @UI`。
- 每個情境要有：一個編號、至少一個單號標籤、至少一個 `@UI`／`@API`／`@DB`。
- 同一模組的業務規則與畫面流程可寫在同一份 Feature，依主要預期逐個場景標示類型。舊情境在實質修改時補標。[類型與範例](feature-guide.md)

## 檢查

送審前在受測工作區執行 `node "<skill 目錄>/scripts/bdd.mjs" modules --lint`。退出碼 1 時先修正再送審。需按路徑或分支找模組、整理多筆 lint 診斷或聚焦單一模組時，依[模組查詢與診斷](module-queries.md)選擇輸出。

## 並行分支撞號

兩分支新增相同編號時，依[並行分支撞號](module-maintenance.md#並行分支撞號)處理。

## 遷移舊資料（使用者要求時）

使用者要求整理舊 issue 情境時，依[遷移舊資料](module-maintenance.md#遷移舊資料使用者要求時)執行。
