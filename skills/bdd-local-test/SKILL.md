---
name: bdd-local-test
description: 撰寫與審核 BDD／Gherkin 驗收情境，維護模組業務規格，以 Playwright CLI、API 或 DB 在本機實測與複測，並核對 cherry-pick／merge／跨 repo 同步後的結果有效性。
---

# BDD 情境與本機驗證

先讀受測專案的 `AGENTS.md`／`CLAUDE.md` 與 README。依這次交付選入口；交接附輪次 ID 與可讀的原件、證據位置，對方無法讀檔才附所需內容。

| 本次交付 | 從哪裡開始 |
|---|---|
| 只合併回 develop | 依[合併檢核](references/develop-merge.md)在整合候選跑全單元測試或編譯。既有 BDD 結果保留原輪次與 SHA。 |
| 查舊報告、同步後沿用結果 | 在目標工作區依[驗證紀錄比對](references/verification-check.md)查原輪。只整理報告時標明本次未新增實測；需要複測才進入本輪選測。查舊封存用[封存索引](references/archive-index.md)。 |
| 產生或修改情境 | 依下節核對需求與斷言。若只交情境，完成獨立審核並記「未執行」即交付。 |
| 本批或整單實測 | 固定基準、候選版本及本 worktree 的 `.bdd/config.json`，依下列選測、審核、環境確認與實測順序進行。 |

## 撰寫或修改情境

依[範圍與需求來源](references/workflow-and-scenarios.md)定位 `.bdd/modules/<portal>/<主路由>/`。有業務規則及互動畫面時分寫 `@業務邏輯` 與 `@UI流程`，各驗規則結果或操作後的可見變化。外部 API、事件或排程依實際入口驗業務結果。新增或實質修改的情境各選一種類型、一個 `@P0`／`@P1`／`@P2` 及驗證手段。需求與實作不符標 `@已知缺陷` 並留重現方式；工程風險另列技術驗證。[情境寫法](references/feature-guide.md) · [等級](references/scenario-levels.md)

Feature 增刪修、改名、整併，或 `MODULE.md` 異動影響歸屬或規則時，派獨立唯讀[文件合規審核](../bdd-scenario-audit/SKILL.md)。由審核者在候選工作區執行一次 `modules --lint` 並核對內容。修正後重審，缺審核者記阻塞。[模組規格](references/modules.md)

## 選取本輪範圍

- 有設計稿的 UI 實作或驗收，先依[UI 規範](../bdd-ui-design-spec/SKILL.md)建立可驗收項目，實作後按同版 ID 核對。
- 依[品質閘門](references/quality-gate.md)檢查靜態結果與 diff。行為不變的純文件可選 FAST，局部變更選 TARGETED；高風險、PR／Release 或指定全套依閘門走 FULL。純工程批次用 `quality-plan --engineering-checks`，核准、派工與結果共用 ID。
- 同單回饋依[本批選測](references/quality-gate-batch.md)用 `--previous-verification` 比對前輪。選直接修正、必要前置及受影響回歸，前批受影響、重現或被點名才重驗。先補 `blockers`，按本輪 `runId`、選測檔與項目 ID 送審及派工。

## 執行與複測

1. 依[驗證階段](references/execution-workflow.md)及[送審前準備](references/scenario-planning.md)列逐項手段與證據。小型 TARGETED 一次派唯讀規劃者，其餘依序派兩次；獨立於規劃與執行者審核 PASS 才實測。合併文件合規審核時分記結論。
2. 送審時可並行盤點本機設定。依[環境確認](references/environment-confirmation.md)展示已核清的實際主機／執行個體、庫名、環境、設定來源與本輪讀寫範圍，取得明確同意，含本機與唯讀。範圍 PASS 且取得適用授權後才派實測或啟動可能連庫寫入的服務。同任務、同 repo、目標與範圍相同可沿用原確認。缺確認或必要帳密列阻塞。純讀檔或建置的工程組查明全程無 DB 相依，記不適用及依據。
3. 依[派工契約](references/parallel-bdd.md)先派核心異動及必要前置，一組也派實測子代理，無法派工記阻塞。共用相容服務與測資，只有可立即獨立處理的缺口才[並行準備](references/service-data-preparation.md)。交接各組首個核准情境所需的測資與狀態，就緒即可開跑。主代理記範圍核准到首個情境開跑的時間。
4. Web UI 用具名 Microsoft Playwright CLI 實際操作；一般 checkout 依[工作階段準備](references/worktree-playwright.md)，隔離工作區另驗[路由](references/playwright-session.md#啟動專用-cli-工作階段)。需要登入再讀[登入指引](references/authentication.md)。CLI 無法操作時記該項阻塞。純 [API](references/test-kit-api.md)／[SQL](references/test-kit-sql.md)按斷言執行，API 核對角色。
5. 依[本機實測](references/local-execution.md)用 locator／快照驗文字與狀態，同情境相容操作合用 `run-code`，保留個別斷言與失敗位置。已授權 issue 回寫時，依[逐條回覆驗收標準](references/issue-reply-criteria.md)在 UI 結果可見時擷取必要附圖，同畫面共用，遮罩登記後入報告。修正後核對實際提供的版本再複測。

## 報告、接續與交付

用檔案編輯工具寫 Feature 與 `REPORT.md`。每輪依[驗證紀錄](references/verification-record.md)用 `verification --record --brief` 取得計數與位置。[報告](references/reporting.md)、紀錄及證據存 `.bdd/<單號>-<主題>/`；Git 收模組情境、`MODULE.md` 與共用設定，已追蹤輸出依授權[遷移](references/version-control.md)。

本批或指定整單的失敗、阻塞、未執行皆零且證據齊備，才記全過並派獨立子代理[審核結果報告](references/result-report-review.md)。授權回寫時再做[一致性審核](references/closeout.md)，兩審 PASS 後由專責子代理逐條寫入並回讀。每次回寫或更正須由獨立於寫入者的子代理[核對線上回覆](../bdd-issue-reply-audit/SKILL.md)，PASS 後依條件處理服務與分支。
