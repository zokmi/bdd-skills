---
name: bdd-local-test
description: 以 Playwright CLI、API 或 DB 執行及複測本機 BDD 驗收，協調本輪環境、測資與派工，產出實測報告；可依既有紀錄診斷首個情境的準備與等待耗時。
---

# BDD 本機實測與複測

先讀受測專案的 `AGENTS.md`／`CLAUDE.md` 與 README。交接附輪次 ID 與原件、證據位置，不可讀才附必要內容。

只準備[環境](../bdd-environment-prepare/SKILL.md)或[測資](../bdd-fixture-prepare/SKILL.md)直接走對應流程。只做合併、文件、選測、設定、舊結果核對、報告、封存或耗時診斷時走[對應入口](references/task-routing.md)，不啟動實測。實測先固定基準、候選版本和本 worktree 的 `.bdd/config.json`。需補情境先完成[撰寫及審核](../bdd-scenario-authoring/SKILL.md)。

## 選取本輪範圍

- 有設計稿的 UI 實作或驗收，先依[UI 規範](../bdd-ui-design-spec/SKILL.md)建立可驗收項目，實作後按同版 ID 核對。
- 核對候選、需求、範圍與斷言。沿用相符原件與清單 SHA，變動或缺項才做[選測規劃](../bdd-test-plan/SKILL.md)。同單新回饋按[本批選測](references/quality-gate-batch.md)比對前輪。

## 執行與複測

1. 清單 SHA-256、受測版本及範圍均符合既有獨立審核 PASS 才可沿用。否則依[驗證階段](references/execution-workflow.md)及[送審規劃](references/scenario-planning.md)列手段與證據。小型 TARGETED 派唯讀規劃一次，其餘依序兩次。審核者獨立於規劃與執行者，合併文件審核仍分記結論。
2. 送審時並行盤點本機設定。服務 owner 依[環境準備](../bdd-environment-prepare/SKILL.md)先共用，新啟動預設 Docker，先驗有效設定。依[環境確認](references/environment-confirmation.md)核實目標及權限。範圍 PASS 後，專用測試環境自動授權查詢及必要測資新增，無須測前詢問。缺依據或帳密列阻塞。
3. 依[派工契約](references/parallel-bdd.md)先派核心異動及必要前置，一組也派實測子代理，無法派工記阻塞。測資 owner [共用查補](../bdd-fixture-prepare/SKILL.md)，只有可立即獨立處理的缺口才[並行準備](references/service-data-preparation.md)。交接各組首個核准情境所需的測資與狀態，就緒即可開跑。主代理記範圍核准到首個情境開跑的時間。
4. 按[實測手段](references/local-execution.md)交接本組操作與證據。Web UI 用具名 Microsoft Playwright CLI，無法操作列阻塞。API 核對角色。已授權回寫才按[逐條標準](references/issue-reply-criteria.md)在結果可見時附圖，同畫面共用，遮罩登記。修正後核對實際版本再複測。

## 報告、接續與交付

最後複測或實測存證後，主代理只問一次[是否保留本次新增測資](references/fixture-retention.md)。無新增、已回滾或已有指示就不問。未指定的分支與交付操作保持原狀。

用檔案編輯工具寫 Feature 與 [REPORT.md](references/reporting.md)。每輪依[紀錄指引](references/verification-record.md)執行 `verification --record --brief`。報告、紀錄與證據留在本機 `.bdd/<單號>-<主題>/`，已追蹤輸出依授權[遷移](references/version-control.md)。

本批或指定整單的失敗、阻塞、未執行皆零且證據齊備，才記全過並派獨立子代理[審核結果報告](../bdd-result-audit/SKILL.md)。授權回寫時再做[一致性審核](references/closeout.md)，兩審 PASS 後由專責子代理逐條寫入並回讀。每次回寫或更正須由獨立於寫入者的子代理[核對線上回覆](../bdd-issue-reply-audit/SKILL.md)，PASS 後依條件處理服務與分支。
