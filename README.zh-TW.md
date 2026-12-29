<!-- markdown-translator:70912ae0f71c3153c360c3ffb8e991c4dc43ebfa94b47c4746b31a89ae4d731e -->
# BDD Skills

[English](README.md)·[繁體中文](README.zh-TW.md)

一個 Claude Code 和 Codex 插件，用於編寫繁體中文 Gherkin 場景、規劃和運行本地驗收測試以及審查或存檔其證據。

## 安裝

**克勞德代碼 2.1.275+**· 在互動式會話中運作。

```text
/plugin install bdd-skills --marketplace zokmi/bdd-skills
```

**法典**· 在終端機中運作。

```sh
codex plugin marketplace add zokmi/bdd-skills
codex plugin add bdd-skills@zokmi-bdd-skills
```

預覽[只讀運行查詢](skills/bdd-local-test/references/run-query.md)和`run status`或者`run next`。這些命令檢查本地批次而不聲明工作。
對於協調批次，請使用[本地保留和復原](skills/bdd-local-test/references/run-coordination.md)。
使用[運行時間、角色總結和 Markdown 報告](skills/bdd-local-test/references/run-insights.md)追蹤第一個操作和最長的等待時間。

## 先決條件

* 在可信的插件根目錄執行 `npm install -g . --ignore-scripts` 安裝 CLI，需 Node.js 20 以上與 Git。更新後重新安裝，核對 `bdd --version` 與插件版本。
* 所有 BDD 指令一律使用 `bdd`，例如 `bdd modules --lint`。用 `Get-Command bdd` 或 `command -v bdd` 核對安裝路徑。命令缺失或版本不符時停止並修復安裝，禁止直接執行入口腳本。Windows 效能試跑工具需要 PowerShell 7。
* 在 Windows 上，Node.js CLI 也指派工作樹 IP、準備隔離的 Playwright CLI 會話​​並停止經過驗證的工作樹程序。它使用 Windows .NET Framework C# 編譯器編譯一個小助手，用於本機檔案鎖定和進程檢查。
* 使用`bdd mask-evidence`註冊並檢查螢幕截圖掩碼，`bdd archive`建立 ZIP，以及`bdd extract`來恢復它們。 ZIP 運作時隨插件一起提供。使用 Windows System.Drawing 將矩形蒙版套用至現有影像。
* 使用`bdd archive-index`列出、匯入或標記檔案，`bdd recompress`轉換存檔的螢幕截圖，以及`bdd prune`預覽證據清理。經過`--apply`執行經過驗證的清理計劃。
* 本地 UI 測試使用 Microsoft 的 Playwright CLI 和 Node.js 20 或更高版本以及 Chrome。安裝 CLI`npm install -g @playwright/cli@0.1.25`並檢查它`playwright-cli --help`。即時 BDD 運行還需要子代理支援。[Playwright CLI 安裝](https://github.com/microsoft/playwright-cli#installation)
* 在 Node.js 18.2+ 上將內建路由和 API 工具導入為 ES 模組。對於使用的現有腳本`require()`，參見[測試套件遷移說明](skills/bdd-local-test/references/test-kit.md)。安裝`mssql`在使用捆綁的 SQL Server 工具進行測試的專案中。無損 WebP 存檔轉換需要具有 Pillow 13.0.0+ 和 WebP 支援的 Python。

## v6 實測工作流程

主控用 [`bdd run plan` 與 `bdd run finish`](skills/bdd-local-test/references/run-closeout.md) 串接選測與整輪送審。結案預覽逐案核對證據及釋放狀態，明示套用才新建報告草稿。

使用 [bdd run prepare 與 bdd run execute](skills/bdd-local-test/references/workflow-cli.md) 串接服務就緒、測資查補、API 批次和登入後動態 UI 驗證。單獨操作可用 [bdd env prepare](skills/bdd-environment-prepare/references/start-service.md)、[bdd fixture batch](skills/bdd-local-test/references/fixture-cli-batch.md)、[bdd api batch](skills/bdd-local-test/references/api-cli-batch.md)、[bdd ui batch](skills/bdd-local-test/references/ui-cli-batch.md)。除單獨準備服務外，這些批次預設只預覽。測資補建與 API 新增分別授權，API 寫入須取得獨占執行權，每筆回查後才繼續。

在受測專案使用已安裝的 `bdd`。以下以 R1 為例，目錄須指向同一輪原件。

```sh
bdd run --help
bdd run schedule --dir "<派工根目錄>" --run-id R1 --slots 3 --preview
bdd run batch --dir "<派工根目錄>" --run-id R1 --file queries.json
bdd run explain --dir "<派工根目錄>" --run-id R1
```

- [整輪調度](skills/bdd-local-test/references/run-schedule.md)按核准順序、剩餘名額及資源選組。主代理確認後用同一組參數將 `--preview` 換成 `--apply <token>` 批次領取。工作端仍須核對並執行 start。
- [批次查詢](skills/bdd-local-test/references/run-batch.md)在同一份快照查詢進度、等待與報告，依清單逐項回傳結束碼及耗時。
- [整輪分析](skills/bdd-local-test/references/run-explain.md)串接選測、核准、首案、末案與交付。缺少時刻以 null 表示，可先單獨分析 profile.json。

## 特徵

* 記錄業務規則（`@業務邏輯`）和使用者互動（`@UI流程`）在傳統的中國小黃瓜中。當某個功能同時包含兩者時，請涵蓋兩者。外部API、事件、定時作業可以單獨有業務場景。[功能指南和範例](skills/bdd-local-test/references/feature-guide.md)
* 對於小型單模組有針對性的更改，一名規劃人員會選擇場景並記錄如何驗證每個斷言。獨立評審員在測試前檢查計畫。[範圍選擇](skills/bdd-local-test/references/scenario-planning.md)·[審查](skills/bdd-local-test/references/scenario-review.md)
* 在本地驗證真實的 UI、API 和資料庫行為。隔離工作樹並保留可追蹤的報告和經過編輯的證據。
* 獨立審核場景範圍、可驗證性、需求覆蓋範圍和格式。

## 技能

* [`bdd-scenario-authoring`](skills/bdd-scenario-authoring/SKILL.md)— 編寫或修改功能檔案和模組規格。對於僅文件請求，請提供已審核的場景及其執行狀態。
* [`bdd-test-plan`](skills/bdd-test-plan/SKILL.md)— 選擇變更的場景和工程檢查。提供候選人、選擇理由、主張和差距以供審查。
* [`bdd-docker-config`](skills/bdd-docker-config/SKILL.md)— 為被測專案建立或修復 Dockerfile、Compose 檔案和環境範例。報告執行的靜態檢查。使用`bdd-local-test`當請求也要求進行現場驗收測試時。
* [`bdd-environment-prepare`](skills/bdd-environment-prepare/SKILL.md)— 檢查現有服務、驗證 Docker 設定並移交經過驗證的端點。
* [`bdd-fixture-prepare`](skills/bdd-fixture-prepare/SKILL.md)— 重複使用固定裝置並填補第一個場景的授權空白。
* [`bdd-local-test`](skills/bdd-local-test/SKILL.md)— [自動選擇啟動模式](skills/bdd-environment-prepare/references/start-service.md)，依序共用、原生、Docker、Podman，也可用 `--mode` 指定。[驗證撰寫設置](skills/bdd-docker-config/references/compose-bdd.md#啟動前檢查)在開始服務之前。在經過驗證的測試環境中自動建立缺少的共用夾具。最終運行後，詢問一次是否保留新創建的燈具（如果有）。使用證據報告[診斷準備時間](skills/bdd-local-test/references/preparation-diagnosis.md).
* [`bdd-verification-check`](skills/bdd-verification-check/SKILL.md)— 將先前的驗證輪次與目標結帳進行比較，並確定哪些內容可以重複使用或需要重新測試。
* [`bdd-result-audit`](skills/bdd-result-audit/SKILL.md) — 依受測版本逐項核對斷言。用[證據分類](skills/bdd-local-test/references/reporting.md#證據分類)區分實測結果、假設與排除項目。即使測試失敗，證據仍可成立。
* [`bdd-evidence-archive`](skills/bdd-evidence-archive/SKILL.md)— 尋找、建立或恢復 BDD 檔案，預覽證據清理並在需要時套用經過驗證的清理。
* [`bdd-ui-design-spec`](skills/bdd-ui-design-spec/SKILL.md)— 將提供的設計轉換為 UI 規格。實現 UI 後，將渲染的螢幕和互動與該規範進行比較並報告差異。
* [`bdd-scenario-audit`](skills/bdd-scenario-audit/SKILL.md) — 依需求核對業務規則與 UI 互動。透過[反例](skills/bdd-local-test/references/scenario-coverage.md#業務規則與反例)找出情境可能漏掉的錯誤，再確認選測清單涵蓋必要的例表列與斷言。
* [`bdd-issue-reply-audit`](skills/bdd-issue-reply-audit/SKILL.md) — 在上傳之前查看完整的草稿，然後根據變更和 BDD 結果驗證已發佈的回覆及其附件，然後再停止服務或詢問如何處理分支。

## 及時回歸檢查

後`npm ci`， 跑步`npm run check:prompts`或完整的`npm test`。添加`-- --files`每個文件的字元和標記計數或`-- --base e48db57`與預分割的 Git 樹進行比較。

這[閱讀清單和上限](tools/check-prompts.mjs)使用`o200k_base`以 LF 行結尾。每個角色對一個檔案計數一次。發現元資料是獨立的。三組範例包括調度、三個 API 工作人員和摘要。列表重疊，因此避免對行求和。這些數字不包括運行時訊息、證據、工具調用和模型輸出。
