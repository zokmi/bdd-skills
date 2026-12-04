---
name: bdd-local-test
description: 用於撰寫或審核 BDD／Gherkin／feature 驗收情境、維護模組業務行為規格、本機 UI／API／DB 驗證、Playwright CLI 測 localhost、失敗修正與複測，以及 cherry-pick／merge／跨 repo 同步後的結果有效性確認。適用互動畫面、外部系統 API 與事件／排程觸發的業務流程。
---

# BDD 情境與本機驗證

先確認任務為情境撰寫、本批實測、沿用結果或整合交付。依受測專案的 `AGENTS.md`／`CLAUDE.md`、README 與本 worktree 的 `.bdd/config.json` 確認基準、環境與帳號。按階段選讀；交接附輪次 ID、可讀原件及證據路徑，無法讀取時附所需內容。

**只合併回 develop** 時，依[合併檢核](references/develop-merge.md)在整合候選通過全單元測試或編譯即可。合併本身不觸發 BDD，既有結果保留原輪次與 SHA。

## 撰寫或修改情境

- 有業務規則與畫面操作的功能，分寫 `@業務邏輯` 與 `@UI流程` 情境。前者驗角色、條件與結果，後者驗實際操作與可見變化。純外部 API、事件或排程依實際入口寫業務情境。新增或實質修改時每個情境選一類及一個 `@P0`／`@P1`／`@P2`，另標驗證手段。需求與實作不符標 `@已知缺陷`，保留可重現失敗。工程風險另列技術驗證。[情境寫法與範例](references/feature-guide.md) · [情境等級](references/scenario-levels.md)
- 情境存於 `.bdd/modules/<portal>/<主路由>/`。Feature 新增、修改、刪除、改名、整併，或 `MODULE.md` 異動影響規則或歸屬時，自動跑 `node bdd.mjs modules --lint` 並派獨立唯讀審核。必修修正後複審，無獨立審核者記阻塞。只要情境時，審核並記未執行後停止。[模組規格](references/modules.md) · [文件合規審核](../bdd-scenario-audit/SKILL.md)

## 選取本輪範圍

- 有設計稿的 UI 實作或驗收，依[設計稿轉 UI 規範與實作核對](../bdd-ui-design-spec/SKILL.md)建立可驗收的項目。實作完成後按同一版規範比對畫面與互動，將差異連回對應項目。
- 固定基準與候選版本，做靜態檢查及 diff 審查。行為不變的純文件可走 FAST、局部行為走 TARGETED，高風險、PR／Release 或指定全套依閘門走 FULL。純工程批次用 `quality-plan --engineering-checks`，核准、派工與結果沿用相同 ID。[品質閘門](references/quality-gate.md)
- 同單新回饋預設只驗本批。用 `--previous-verification` 對照上批快照，選直接修正、必要前置及受影響回歸。前批項目受影響、重現或被點名才重驗。缺基準或映射依 `blockers` 補正，以本輪 `runId`、選測檔、Feature 與情境 ID 核對送審及派工。[本批選測與擴大範圍](references/quality-gate-batch.md)

## 執行與複測

1. 依[工作流程](references/execution-workflow.md)及[送審前準備](references/scenario-planning.md)列出逐項手段與證據。小型 TARGETED 由一名唯讀規劃者一次準備，其餘分兩次依序派工。由未參與規劃或執行的獨立子代理審核，PASS 才實測。文件合規可併審，結論分記。
2. **先確認實際資料庫。** 展示主機／執行個體、庫名、環境、設定來源與讀寫範圍，取得使用者明確確認後才可派工、做 UI／API／DB 實測、啟動可能連庫寫入的服務或執行存取資料庫的工程檢查。本機與唯讀亦適用。同任務可沿用相同目標及範圍的確認，變更須重新確認。缺確認或帳密列阻塞。[環境與資料庫](references/environment-confirmation.md)
3. 每輪先派核心異動及必要前置，再派其餘核准項。一組也派子代理，無法派工就停止並記阻塞。主代理持續監督彙整。服務與測資皆需準備且有兩個名額時[並行準備](references/service-data-preparation.md)。[分組與交接](references/parallel-bdd.md)
4. Web UI 實測用具名 Microsoft Playwright CLI session 開啟受測頁、依[登入指引](references/authentication.md)實際操作並核對結果。一般 checkout 依[工作階段準備](references/worktree-playwright.md)，隔離工作區先做[路由探測](references/playwright-session.md#啟動專用-cli-工作階段)，按需設定[UI 轉送](references/test-kit-ui.md)及[埠對應](references/worktree-loopback.md)。CLI 無法操作的 UI 項目記阻塞與原因。純 [API](references/test-kit-api.md)／[SQL](references/test-kit-sql.md) 依各自斷言執行，API 核對角色。
5. 文字與狀態用 locator／快照。同情境相容操作可合用 `run-code`，保留各斷言及失敗位置。只保留核准的目視或交付截圖，同畫面共用，遮罩登記後連入報告，可零截圖。修正後重啟受影響服務並複測。失敗、阻塞、未執行皆零且證據齊備才記全通過。[實測與證據](references/local-execution.md)

## 報告、接續與交付

- 用檔案編輯工具撰寫 Feature 與 `REPORT.md`。每輪實測用 `verification --record --brief` 取得計數與輪次位置。完整紀錄、報告與證據存 `.bdd/<單號>-<主題>/`。Git 只收模組情境、`MODULE.md` 與共用設定，已追蹤輸出依授權遷移。[報告](references/reporting.md) · [驗證紀錄](references/verification-record.md) · [版控](references/version-control.md)
- 沿用或同步結果時，用 `node bdd.mjs verification --check --brief-rerun --dir "<輸出資料夾>"` 核對 repo、commit、工作區並依判定複測。[比對](references/verification-check.md) · [查詢或標記歷史封存](references/archive-index.md)
- 本批或指定整單全過且證據齊備，自動派獨立子代理[審核結果報告](references/result-report-review.md)。只整理既有報告時引用原輪，註明本次未新增實測。
- 已授權回寫時依[階段與最終交付](references/closeout.md)做一致性審核。兩項審核均 PASS 後由專責子代理逐條回寫並回讀，附本批來源、版本、結果與證據。每次寫入或更正後由獨立於寫入者的子代理唯讀[審核線上回覆](../bdd-issue-reply-audit/SKILL.md)，PASS 後依條件處理服務與分支。
