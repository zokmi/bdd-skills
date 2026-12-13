---
name: bdd-local-test
description: 以 Playwright CLI、API 或 DB 執行及複測本機 BDD 驗收，協調本輪環境、測資與派工，產出實測報告；可依既有紀錄診斷首個情境的準備與等待耗時。
---

# BDD 本機實測與複測

先讀受測專案的 `AGENTS.md`／`CLAUDE.md` 與 README。依本次交付選入口。交接附輪次 ID 與可讀的原件、證據位置，對方無法讀檔才附所需內容。

| 本次交付 | 從哪裡開始 |
|---|---|
| 只合併回 develop | 依[合併檢核](references/develop-merge.md)在整合候選跑全單元測試或編譯。既有 BDD 結果保留原輪次與 SHA。 |
| 新增或修改 Feature／模組規格 | 依[情境撰寫](../bdd-scenario-authoring/SKILL.md)交付文件與獨立審核結果；只檢查既有文件則用[情境合規審核](../bdd-scenario-audit/SKILL.md)。 |
| 只列本批該驗什麼 | 用[選測規劃](../bdd-test-plan/SKILL.md)交付選入與略過的依據、斷言及缺口。 |
| 新增或修正 Docker／Compose 設定 | 依[Docker 設定](../bdd-docker-config/SKILL.md)交付檔案與靜態檢查結果。另有實測需求時，以修改後的候選版本接續選測。 |
| 判定舊結果能否沿用 | 在目標 checkout 做[驗證紀錄比對](../bdd-verification-check/SKILL.md)，保留原輪次與 SHA。 |
| 整理或核對既有報告 | 整理依[報告指引](references/reporting.md)註明本次未新增實測。判斷證據能否支持結論用[結果報告審核](../bdd-result-audit/SKILL.md)。查詢或還原歷史 ZIP、預覽清理用[證據封存](../bdd-evidence-archive/SKILL.md)。 |
| 分析首案準備過久 | 依[準備耗時診斷](references/preparation-diagnosis.md)從既有紀錄追查等待來源、受影響的組別與情境。 |
| 本批或整單實測 | 固定基準、候選版本及本 worktree 的 `.bdd/config.json`。若也要補寫情境，先完成上述文件與審核，再接續本輪選測及執行。 |

## 選取本輪範圍

- 有設計稿的 UI 實作或驗收，先依[UI 規範](../bdd-ui-design-spec/SKILL.md)建立可驗收項目，實作後按同版 ID 核對。
- 依[選測規劃](../bdd-test-plan/SKILL.md)固定本輪範圍與斷言。已有計畫時核對本輪候選、需求與範圍，沿用相符的選測原件與清單 SHA，僅補變動或缺項。同單新回饋按[本批選測](references/quality-gate-batch.md)比對前輪。

## 執行與複測

1. 核對本輪清單的 SHA-256、受測版本與範圍。三者均符合既有獨立審核 PASS 時，直接接續環境確認。需要編製或重審時，依[驗證階段](references/execution-workflow.md)與[送審前準備](references/scenario-planning.md)列逐項手段與證據。小型 TARGETED 一次派唯讀規劃者，其餘依序派兩次，由獨立於規劃與執行者的審核者確認。合併文件合規審核時分記結論。
2. 送審時並行盤點本機設定。服務預設用 Docker，依[啟動指引](references/service-startup.md)先驗證有效設定。依[環境確認](references/environment-confirmation.md)核實目標及權限。範圍 PASS 後，專用測試環境自動授權查詢及必要測資新增，無須測前詢問。缺依據或帳密列阻塞。
3. 依[派工契約](references/parallel-bdd.md)先派核心異動及必要前置，一組也派實測子代理，無法派工記阻塞。共用相容服務與測資，只有可立即獨立處理的缺口才[並行準備](references/service-data-preparation.md)。交接各組首個核准情境所需的測資與狀態，就緒即可開跑。主代理記範圍核准到首個情境開跑的時間。
4. Web UI 用具名 Microsoft Playwright CLI 實際操作；一般 checkout 依[工作階段準備](references/worktree-playwright.md)，隔離工作區另驗[路由](references/playwright-session.md#啟動專用-cli-工作階段)。需要登入再讀[登入指引](references/authentication.md)。CLI 無法操作時記該項阻塞。純 [API](references/test-kit-api.md)／[SQL](references/test-kit-sql.md)按斷言執行，API 核對角色。
5. 依[本機實測](references/local-execution.md)用 locator／快照驗文字與狀態，同情境相容操作合用 `run-code`，保留個別斷言與失敗位置。已授權 issue 回寫時，依[逐條回覆驗收標準](references/issue-reply-criteria.md)在 UI 結果可見時擷取必要附圖，同畫面共用，遮罩登記後入報告。修正後核對實際提供的版本再複測。

## 報告、接續與交付

實測與複測全部結束、保存結果後，主代理只問一次[是否保留本次新增測資](references/service-data-preparation.md#測後保留決定)。無新增、已回滾或已有指示就不問。未指定的分支與交付操作保持原狀。

用檔案編輯工具寫 Feature 與 `REPORT.md`。每輪依[驗證紀錄](references/verification-record.md)用 `verification --record --brief` 取得計數與位置。[報告](references/reporting.md)、紀錄及證據存 `.bdd/<單號>-<主題>/`；Git 收模組情境、`MODULE.md` 與共用設定，已追蹤輸出依授權[遷移](references/version-control.md)。

本批或指定整單的失敗、阻塞、未執行皆零且證據齊備，才記全過並派獨立子代理[審核結果報告](../bdd-result-audit/SKILL.md)。授權回寫時再做[一致性審核](references/closeout.md)，兩審 PASS 後由專責子代理逐條寫入並回讀。每次回寫或更正須由獨立於寫入者的子代理[核對線上回覆](../bdd-issue-reply-audit/SKILL.md)，PASS 後依條件處理服務與分支。
