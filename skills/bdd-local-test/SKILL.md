---
name: bdd-local-test
description: 以 Playwright CLI、API 或 DB 執行及複測本機 BDD 驗收，協調本輪環境、測資與派工，產出實測報告；可依既有紀錄診斷首個情境的準備與等待耗時。
---

# BDD 本機實測與複測

先讀受測專案的 `AGENTS.md`／`CLAUDE.md` 與 README。交接附輪次 ID、原件與證據位置，無法讀取才摘錄。每節交[審核結果](references/review-result.md)，[失敗](references/review-failure.md)缺證退補。

單獨準備[環境](../bdd-environment-prepare/SKILL.md)或[測資](../bdd-fixture-prepare/SKILL.md)用對應技能。非實測按[交付類型](references/task-routing.md)分流。實測先固定基準、候選版本和本 worktree 的 `.bdd/config.json`。需補情境先完成[撰寫及審核](../bdd-scenario-authoring/SKILL.md)。

## 選取本輪範圍

依[本輪流程](references/daily-workflow.md)查漏、留證與判讀。初測定[階段](references/execution-workflow.md)，續測先查[原輪進度](references/resume-run.md)，勿重派。

- 有稿按[規範](../bdd-ui-design-spec/SKILL.md)建項並跑[比對](references/design-check.md)，外觀依[量測](references/ui-style-verification.md)。
- 核對候選、需求、範圍與斷言。沿用相符原件及清單 SHA，變動或缺項才做[選測規劃](../bdd-test-plan/SKILL.md)。同單新回饋按[本批選測](references/quality-gate-batch.md)比對前輪。

## 執行與複測

1. 清單 SHA-256、受測版本及範圍均符合既有獨立審核 PASS 才可沿用。否則依[送審規劃](references/scenario-planning.md)列手段與證據。小型 TARGETED 派唯讀規劃一次，其餘依序兩次。審核者獨立於規劃與執行者，合併文件審核仍分記結論。
2. 送審時並行盤點設定。[服務](../bdd-environment-prepare/SKILL.md)先驗設定，依指定或自動模式啟動。依[環境確認](references/environment-confirmation.md)核實目標及權限。範圍 PASS 後，專用測試環境自動授權查詢及必要測資新增，無須測前詢問。缺依據或帳密列阻塞。
3. 依[派工契約](references/parallel-bdd.md)先派核心異動及必要前置，一組也派實測子代理，無法派工記阻塞。測資 owner [共用查補](../bdd-fixture-prepare/SKILL.md)，只有可立即獨立處理的缺口才[並行準備](references/service-data-preparation.md)。交[首案回執](references/preparation-receipts.md)，就緒即跑。記核准至首案開跑耗時。
4. 實測組按[手段](references/local-execution.md)留證，主代理[追蹤與採納](references/parallel-followup.md)。Web UI 用具名 Microsoft Playwright CLI，無法操作列阻塞。API 核對角色。已授權回寫才按[逐條標準](references/issue-reply-criteria.md)在結果可見時附圖，同畫面共用，遮罩登記。

## 報告、接續與交付

存證後主代理只問一次[是否保留本次新增測資](references/fixture-retention.md)。無新增、已回滾或已有指示免問。未指定分支與交付則維持原狀。

用檔案工具寫 Feature 與 [REPORT.md](references/reporting.md)。每輪依[紀錄指引](references/verification-record.md)執行 `verification --record --brief`。報告與非圖片紀錄留在本機 `.bdd/<單號>-<主題>/`，已追蹤輸出依授權[遷移](references/version-control.md)。

本批或指定整單的失敗、阻塞、未執行皆零且證據齊備，才記全過並派獨立子代理[審核結果報告](../bdd-result-audit/SKILL.md)。授權回寫時再做[一致性審核](references/closeout.md)，兩審 PASS 後專責子代理擬稿。[獨立草稿審核](references/issue-reply.md) PASS 才可上傳、寫入並回讀。每次寫入或更正由另一獨立子代理[核對線上回覆](../bdd-issue-reply-audit/SKILL.md)，PASS 即刪該階段全部本機驗證截圖，不封存。服務與分支另判。
