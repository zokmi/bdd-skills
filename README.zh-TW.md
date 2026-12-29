<!-- markdown-translator:57cf92b06fc30023d4f5949fec243a8cc3ec4cff3e3399100deb0a5c4c3f385a -->
# BDD Skills

[English](README.md) · [繁體中文](README.zh-TW.md)

這套 Claude Code 與 Codex 插件可用繁體中文撰寫 Gherkin 情境、規劃及執行本機驗收測試，並審查或封存測試證據。

## 安裝

**Claude Code 2.1.275+** · 在互動式工作階段執行。

```text
/plugin install bdd-skills --marketplace zokmi/bdd-skills
```

**Codex** · 在終端機執行。

```sh
codex plugin marketplace add zokmi/bdd-skills
codex plugin add bdd-skills@zokmi-bdd-skills
```

使用[唯讀查詢](skills/bdd-local-test/references/run-query.md)查看批次狀態。`bdd run status` 和 `bdd run next` 都不會領取工作。
需要協調多組工作時，請參閱[本機資源保留與復原](skills/bdd-local-test/references/run-coordination.md)。
使用[耗時分析、角色摘要與 Markdown 報告](skills/bdd-local-test/references/run-insights.md)追查首次操作及最長等待時間。

## 先決條件

- 在受信任的插件根目錄執行 `npm install -g . --ignore-scripts` 安裝 CLI，需 Node.js 20 以上及 Git。每次更新後核對 `bdd --version` 與插件版本。
- 一律使用 `bdd` 執行 BDD 命令，例如 `bdd modules --lint`。用 `Get-Command bdd` 或 `command -v bdd` 核對路徑。命令不存在或版本不符時先修復安裝。Windows 效能測試工具需要 PowerShell 7。
- 在 Windows 上，CLI 會分配工作樹 IP、準備隔離的 Playwright CLI 工作階段，並停止已確認歸屬的工作樹程序。原生檔案鎖與程序檢查工具由 Windows .NET Framework C# 編譯器建置。
- 用 `bdd mask-evidence` 登記及檢查截圖遮罩、`bdd archive` 建立 ZIP、`bdd extract` 還原封存檔。插件已內含 ZIP 執行環境，套用矩形遮罩至既有影像則使用 Windows System.Drawing。
- 用 `bdd archive-index` 列出、匯入或標記封存檔，`bdd recompress` 轉換封存截圖，`bdd prune` 預覽證據清理。確認清理計畫後才加上 `--apply` 執行。
- 本機 UI 測試使用 Microsoft Playwright CLI、Node.js 20 以上及 Chrome。執行 `npm install -g @playwright/cli@0.1.25` 安裝，再以 `playwright-cli --help` 核對。實際 BDD 驗收另需支援子代理。[Playwright CLI 安裝說明](https://github.com/microsoft/playwright-cli#installation)
- 內建路由和 API 工具可在 Node.js 18.2 以上以 ES 模組匯入。既有腳本使用 `require()` 時請參閱[測試工具遷移說明](skills/bdd-local-test/references/test-kit.md)。使用內建 SQL Server 工具時，在受測專案安裝 `mssql`。無損 WebP 封存轉換需要 Python、Pillow 13.0.0 以上及 WebP 支援。

## v6 實測工作流程

主控用 [`bdd run plan` 與 `bdd run finish`](skills/bdd-local-test/references/run-closeout.md) 串接選測與整輪送審。預覽會核對證據及資源釋放狀態，明示套用才新建報告草稿，既有報告不會被覆寫。

使用 [bdd run prepare 與 bdd run execute](skills/bdd-local-test/references/workflow-cli.md) 串接整輪流程，也可分別執行 [bdd env prepare](skills/bdd-environment-prepare/references/start-service.md)、[bdd fixture batch](skills/bdd-local-test/references/fixture-cli-batch.md)、[bdd api batch](skills/bdd-local-test/references/api-cli-batch.md) 和 [bdd ui batch](skills/bdd-local-test/references/ui-cli-batch.md)。先預覽 JSON 計畫，確認後再套用。已授權的 POST 批次須先取得獨占執行權，每筆寫入經回查後才繼續。動態 UI 批次會重驗登入身分，只允許核准的讀取操作。補建測資須另取得授權。

請使用已安裝的 `bdd`，執行 `bdd run --help` 查閱可用操作。

- [整輪調度](skills/bdd-local-test/references/run-schedule.md)使用 `bdd run schedule --dir DIR --run-id R1 --slots 3 --preview` 預覽派工。主控確認後將 `--preview` 換成 `--apply TOKEN` 批次領取。工作端仍須核對派工並登記開始。
- [批次查詢](skills/bdd-local-test/references/run-batch.md)使用 `bdd run batch --dir DIR --run-id R1 --file queries.json` 在同一份快照執行唯讀查詢。
- [整輪分析](skills/bdd-local-test/references/run-explain.md)使用 `bdd run explain --dir DIR --run-id R1` 查看各階段耗時、交接延遲及缺漏的量測。

## 功能

- 使用繁體中文 Gherkin 記錄業務規則（`@業務邏輯`）及使用者互動（`@UI流程`）。涉及兩者的功能須同時涵蓋，外部 API、事件和排程作業可只寫業務情境。[Feature 指引與範例](skills/bdd-local-test/references/feature-guide.md)
- 小型單模組 TARGETED 變更由一名規劃者選測，逐項記錄斷言驗證方式。實測前由獨立審查者核對計畫。[選測範圍](skills/bdd-local-test/references/scenario-planning.md) · [審查](skills/bdd-local-test/references/scenario-review.md)
- 在本機驗證 UI、API 及資料庫的實際行為。隔離工作樹並保留可追溯的報告及去敏證據。
- 獨立審查情境範圍、可驗證性、需求覆蓋與格式。

## 技能

- [`bdd-scenario-authoring`](skills/bdd-scenario-authoring/SKILL.md) — 撰寫或修訂 Feature 檔和模組規格。只要求文件時，交付已審核情境及其執行狀態。
- [`bdd-test-plan`](skills/bdd-test-plan/SKILL.md) — 依變更選出情境及工程檢查項目，交付受測候選、選測理由、斷言與缺口供審查。
- [`bdd-docker-config`](skills/bdd-docker-config/SKILL.md) — 建立或修復受測專案的 Dockerfile、Compose 檔和環境範例，回報已執行的靜態檢查。需要實際驗收時另使用 `bdd-local-test`。
- [`bdd-environment-prepare`](skills/bdd-environment-prepare/SKILL.md) — 檢查既有服務、驗證 Docker 設定並交接已查證的端點。
- [`bdd-fixture-prepare`](skills/bdd-fixture-prepare/SKILL.md) — 重用既有測資，依授權補齊首案所需資料。
- [`bdd-local-test`](skills/bdd-local-test/SKILL.md) — 自動[選擇啟動方式](skills/bdd-environment-prepare/references/start-service.md)（重用、原生、Docker、Podman），也可用 `--mode` 指定。啟動前先[驗證 Compose 設定](skills/bdd-docker-config/references/compose-bdd.md#啟動前檢查)。在已確認的測試環境中按授權補建共用測資。若有新增資料，最後一輪結束後一次確認是否保留。使用證據報告[診斷準備耗時](skills/bdd-local-test/references/preparation-diagnosis.md)。
- [`bdd-verification-check`](skills/bdd-verification-check/SKILL.md) — 比對先前驗證輪次與目標工作樹，判定可重用與需複測的項目。
- [`bdd-result-audit`](skills/bdd-result-audit/SKILL.md) — 依受測版本逐項核對斷言。用[證據分類](skills/bdd-local-test/references/reporting.md#證據分類)區分觀測結果、假設及排除項。測試失敗也可有有效證據。
- [`bdd-evidence-archive`](skills/bdd-evidence-archive/SKILL.md) — 尋找、建立或還原 BDD 封存檔，預覽證據清理，受委託後套用已查證的清理計畫。
- [`bdd-ui-design-spec`](skills/bdd-ui-design-spec/SKILL.md) — 將設計轉為 UI 規格，實作後逐項比對畫面及互動並回報差異。
- [`bdd-scenario-audit`](skills/bdd-scenario-audit/SKILL.md) — 依需求核對業務規則與 UI 互動，用[反例](skills/bdd-local-test/references/scenario-coverage.md#業務規則與反例)找出可能遺漏的錯誤，再檢查計畫是否涵蓋必要範例列及斷言。
- [`bdd-issue-reply-audit`](skills/bdd-issue-reply-audit/SKILL.md) — 上傳前審查完整草稿。發布後核對回覆和附件是否符合變更及 BDD 結果，再停止服務或詢問分支處理方式。

## 提示詞回歸檢查

執行 `npm ci` 後，執行 `npm run check:prompts` 或完整的 `npm test`。加上 `-- --files` 可逐檔列出字元與 token 數量，加上 `-- --base e48db57` 可與拆分前的 Git 樹比較。

統計採用的[閱讀清單與上限](tools/check-prompts.mjs)使用 `o200k_base` 與 LF 換行。每個角色對同一份檔案只計一次，探索用的中繼資料另計。三組範例包含派工、三名 API 工作端及彙整。清單彼此重疊，請勿直接合計各列。統計不含執行期間訊息、證據、工具呼叫與模型輸出。
