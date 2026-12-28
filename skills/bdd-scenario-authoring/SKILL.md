---
name: bdd-scenario-authoring
description: 依需求新增、改寫或整併 BDD／Gherkin Feature，維護所屬 MODULE.md、情境編號與業務規格，交付可審核的情境文件。
---

# 撰寫 BDD 情境

依[設計比對](../bdd-local-test/references/design-check.md)分畫面引用規格。標題、說明、按鈕列須斷言區域內數量與順序，例如「頁籤內只有一個二級標題」，只驗文字存在會漏掉重複區塊。

確認需求與模組後，依[業務規則與反例](../bdd-local-test/references/scenario-coverage.md#業務規則與反例)核對同功能既有斷言。送審附承諾對照及缺口，Feature 只寫具體行為與可觀察結果。有 PDD 排程原件時依[反例轉回歸](../bdd-local-test/references/pdd-regression.md)核對後再選列。

先讀受測專案的指引與需求原件，核對本批異動及既有情境。依[模組規格](../bdd-local-test/references/modules.md)定位 `.bdd/modules/<portal>/<主路由>/`。依[情境標籤](../bdd-local-test/references/feature-guide.md#情境標籤)撰寫，修改沿用原 ID 並移除舊工單標籤；新增依模組前綴取下一號，退役的 ID 留在 `removed`。模組歸屬有疑義時依[範圍與來源](../bdd-local-test/references/workflow-and-scenarios.md)處理。

依[Feature 寫法](../bdd-local-test/references/feature-guide.md)把需求寫成可判定的結果。功能同時承諾業務規則與 UI 互動時，各用獨立 ID 驗業務結果與可見變化。純 API、事件或排程依實際入口寫業務情境。實作偏離已確認的需求時保留需求預期，標示已知缺陷。

有具體規則時先跑[自動查漏](../bdd-local-test/references/scenario-gaps.md)。逐項確認範圍與語意，優先沿用原 ID 補例表或斷言，待確認項保留疑問。

模組查詢與取號共用[插件 CLI](../bdd-local-test/scripts/bdd.mjs)。參考指引中的 `<skill 目錄>` 指插件的 `skills/bdd-local-test`。在受測 repo 執行 `node "<插件根目錄>/skills/bdd-local-test/scripts/bdd.mjs" modules --next-id --module <模組>`。多筆新增依序配置並核對衝突。

Feature 或模組規則變更後，把需求、候選版本、diff 與檔案位置交[獨立情境審核](../bdd-scenario-audit/SKILL.md)。同版合併審查時共用一次 lint 結果；依授權補正必修後複審。文件交付列出路徑、ID、審核結論與缺口，註明「產品未實測」。使用者只要檢查既有文件時直接走唯讀審核；同時委託實測時，將相同候選與審核紀錄交給[本機實測](../bdd-local-test/SKILL.md)接續。
