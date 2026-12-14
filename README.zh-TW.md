<!-- markdown-translator:bea10eebc7f9f043886ce6b466b9f98f4c9cad62df0830220e0ea9a0d717151b -->
# BDD Skills

[English](README.md) · [繁體中文](README.zh-TW.md)

在 Claude Code 與 Codex 撰寫繁體中文 Gherkin 情境、規劃並執行本機驗收，以及審核或封存驗證證據。

## 安裝

**Claude Code 2.1.275 以上** · 在互動工作階段執行。

```text
/plugin install bdd-skills --marketplace zokmi/bdd-skills
```

**Codex** · 在終端機執行。

```sh
codex plugin marketplace add zokmi/bdd-skills
codex plugin add bdd-skills@zokmi-bdd-skills
```

批次派工可用[唯讀查詢](skills/bdd-local-test/references/run-query.md)的 `run status` 查看本輪進度，或用 `run next` 查看首個可執行項目。查詢不占用資源或啟動服務。
多代理共用資源時可選用[本機並行調度與中斷恢復](skills/bdd-local-test/references/run-coordination.md)。
用[耗時分析、角色摘要與報告](skills/bdd-local-test/references/run-insights.md)追查首案和就緒後最長等待。

## 前置需求

- 模組檢查、品質計畫、驗證紀錄與並行測試摘要使用 Git 和 Node.js。命令入口是 `skills/bdd-local-test/scripts/bdd.mjs`。
- 從 v3.3.0 升級的自動化腳本，請將原有 PowerShell 入口改為 Node 子命令。例如 `bdd-modules.ps1 -Lint` 改為 `node skills/bdd-local-test/scripts/bdd.mjs modules --lint`。
- Windows 的 Node.js CLI 亦負責分配 worktree IP、準備隔離的 Playwright CLI 工作階段及停止已確認歸屬的程序。CLI 會呼叫 Windows .NET Framework 的 C# 編譯器，建立處理原生檔案鎖與程序查詢的小工具。
- 用 `bdd.mjs mask-evidence` 登記或檢查截圖遮罩，`bdd.mjs archive` 建立 ZIP，`bdd.mjs extract` 還原封存。插件已內附 ZIP 套件。依座標對既有圖片補遮罩使用 Windows 的 System.Drawing。
- 用 `bdd.mjs archive-index` 查詢、匯入或標記封存，`bdd.mjs recompress` 重新壓縮歷史截圖，`bdd.mjs prune` 預覽可清理的證據。核對清單後加上 `--apply` 才執行清理。
- 本機 UI 測試使用 Microsoft 的 Playwright CLI，需要 Node.js 20 以上與 Chrome。執行 `npm install -g @playwright/cli@0.1.25` 安裝，再用 `playwright-cli --help` 確認指令可用。BDD 實測也需要子代理派工支援。[Playwright CLI 安裝說明](https://github.com/microsoft/playwright-cli#installation)
- Node.js 18.2 以上可用 ESM 匯入內建轉送與 API 工具。既有腳本若使用 `require()`，請參閱[實測工具遷移說明](skills/bdd-local-test/references/test-kit.md)。使用內建 SQL Server 工具時，在受測專案安裝 `mssql`。封存截圖轉成無損 WebP 時，需要 Python 和支援 WebP 的 Pillow 13.0.0 以上版本。

## 特色

- 依模組撰寫繁體中文 Gherkin。有業務規則與畫面操作的功能，同時涵蓋 `@業務邏輯` 和 `@UI流程`。純外部 API、事件與排程可只寫業務情境。[情境寫法與範例](skills/bdd-local-test/references/feature-guide.md)
- 小型單模組 TARGETED 變更由一名規劃者一次選取情境並列出各斷言的驗證手段，再由獨立審核者核對計畫後實測。[範圍選取](skills/bdd-local-test/references/scenario-planning.md) · [情境審核](skills/bdd-local-test/references/scenario-review.md)
- 在本機驗證真實 UI、API 與資料庫行為，隔離 worktree，並保存可追溯的報告與遮罩後的證據。
- 獨立審核情境範圍、可判定性、需求覆蓋與格式。

## 技能

- [`bdd-scenario-authoring`](skills/bdd-scenario-authoring/SKILL.md) — 新增或修訂 Feature 與模組規格。只要文件時，交付已審情境並註明執行狀態。
- [`bdd-test-plan`](skills/bdd-test-plan/SKILL.md) — 依異動選取情境與工程檢查，交付候選版本、選入與略過理由、斷言及待補缺口。
- [`bdd-docker-config`](skills/bdd-docker-config/SKILL.md) — 為受測專案新增或修正 Dockerfile、Compose 檔及環境參數範例，交付檔案與靜態檢查結果。另有本機驗收需求時接續 `bdd-local-test`。
- [`bdd-environment-prepare`](skills/bdd-environment-prepare/SKILL.md) — 核對共用服務、驗證 Docker 設定並交付實際端點與就緒證據。
- [`bdd-fixture-prepare`](skills/bdd-fixture-prepare/SKILL.md) — 按首案共用與補建已授權測資，交接 ID、狀態及缺口。
- [`bdd-local-test`](skills/bdd-local-test/SKILL.md) — 本機實測與複測優先共用服務，新服務預設用 Docker，啟動前[驗證 Compose 設定](skills/bdd-docker-config/references/compose-bdd.md#啟動前檢查)。核實專用測試環境後[自動補建共用測資](skills/bdd-local-test/references/environment-confirmation.md#必要測資預設授權)，測後只問一次是否保留本次新增測資。可依報告[診斷準備耗時](skills/bdd-local-test/references/preparation-diagnosis.md)。
- [`bdd-verification-check`](skills/bdd-verification-check/SKILL.md) — 將舊驗證輪次與目標工作區比對，列出可沿用的結果及需複測的範圍。
- [`bdd-result-audit`](skills/bdd-result-audit/SKILL.md) — 獨立核對本機報告的證據是否支持受測版本的逐項結論。
- [`bdd-evidence-archive`](skills/bdd-evidence-archive/SKILL.md) — 查詢、建立或還原 BDD 封存，預覽證據清理，依授權套用已核對的項目。
- [`bdd-ui-design-spec`](skills/bdd-ui-design-spec/SKILL.md) — 依設計稿產生 UI 規範，實作完成後逐項比對實際畫面與互動，記錄差異。
- [`bdd-scenario-audit`](skills/bdd-scenario-audit/SKILL.md) — 唯讀檢核情境文件，逐條對照業務規則、UI 互動及對應情境，回報缺口位置與修正建議。
- [`bdd-issue-reply-audit`](skills/bdd-issue-reply-audit/SKILL.md) — 停止服務或詢問分支處理方式前，核對 issue 上實際刊登的回覆與附件是否符合本次調整與 BDD 實測結果。

## 提示詞用量回歸檢查

執行 `npm ci` 後可用 `npm run check:prompts`，完整 `npm test` 也會檢查。加 `-- --files` 列各檔字元與 token 數，加 `-- --base e48db57` 與拆分前的本機 Git 版本比較。

[讀取清單與上限](tools/check-prompts.mjs)採用 `o200k_base` 並統一換行為 LF。同一角色每檔計一次，探索階段的名稱和描述另計。三組 API 範例含派工、三份實測組指引與彙總。各列有重疊，不宜加總。數值不含實際對話、證據、工具呼叫及模型輸出。
