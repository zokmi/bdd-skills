# 第三階段評估｜讓 BDD 報告引用可重驗的形式化證明

後續決策見 [3C 受控開放評估與整合計畫](pdd-phase-3c-plan.md)。v5.13.0 已加入 3C-1 資格試算與 3C-2 獨立審核試點。正式服務部署暫緩，3C-3 未啟用，仍禁止授予 Proven。

評估日為 2026-12-21。基準是 bdd-skills [v5.11.0](https://github.com/zokmi/bdd-skills/tree/6f79b75c87282b5b27f565d10910af8114d56555) 與 PDD Kit [0.0.14](https://github.com/githubnext/pdd-kit/releases/tag/0.0.14)。本文保留延續[前兩階段](pdd-adoption-plan.md)的原始提案。

v5.12.1 已完成 [3A 試點](../experiments/pdd-schedule/README.md)與 [3B 端到端驗證](../experiments/pdd-schedule/3b/github-run.md)。範圍限 C# 排程範例，沒有驗證產品程式。當時 3C 尚未啟用，所有結果維持 `grantsProof: false`，禁用 `Proven`。

## 決策摘要

**建議先做一個可退出的試點。** 由受測專案維護規格、證明和 Linux CI，bdd-skills 只負責記錄核准範圍、核對證據及審核結論。先驗一個實際上線的純函式。預設關閉，不要求所有使用者安裝 PDD Kit、不變更既有四項計數、不增加必備 Skill。

| 決策 | 建議與理由 |
| --- | --- |
| 先證明什麼 | 優先從決定能否新增排程的服務端函式開始。以既有 SC-01、SC-02 評測樣本示範。尚未提供產品 repo，函式名稱、技術棧、輸入域均待選案確認。 |
| 何時值得投入 | 規則穩定、風險高、前後條件清楚、可獨立建置，且能直接驗證交付程式。若要另寫一份別種語言的實作才能通過，只能當工具展示。 |
| 暫不導入 | UI 文字與導轉、ORM、外部服務、SQL 升級及並行交易仍跑原驗收。兩筆時段判斷的證明不涵蓋查詢完整性、授權、儲存與交易隔離。 |
| 何時開放 Proven | 先旁路收集結果，再測試證據核對與獨立審查。三者都達標才只對指定程式性質開放。任一必要步驟無法核實時不授予。 |

## 上游能力與平台

GitHub Next 將 PDD Kit 定位為[研究原型](https://github.com/githubnext/pdd-kit#project-status)。固定發布版本、驗證器、工具檔雜湊與建置環境，升級時重跑相容性案例。CLI 可以安裝不代表每種驗證器都能執行。

| 對象 | 可行性 | 需要先驗證的條件 |
| --- | --- | --- |
| C# 純領域函式 | 有條件可行，建議使用 glibc Linux x64 | Pulse for C# 使用 palcs 與 F*。該版 [安裝程式](https://github.com/githubnext/pdd-kit/blob/0.0.14/packages/core/src/backends/pulse-csharp/setup.ts)排除原生 Windows 與 musl Linux。確認專案 SDK、依賴與編譯輸入，核對 Release 和 palcs 實際編譯同一份程式，跑 IL 檢查。Windows 專用依賴無法隔離時先停止。 |
| TypeScript 純函式 | 可作工具試點，正式核對放 Linux | LemmaScript 把 TypeScript 和契約轉成 Lean。先核對[可忠實轉譯的子集](https://github.com/githubnext/pdd-kit/blob/0.0.14/apps/codex/.plugin-root/skills/lemmascript-typescript/SKILL.md)，限制安全整數、運算結果與外部呼叫。Windows 的 report 會跳過 claimcheck。Angular 顯示端通過不能替代 C# 寫入端。 |
| 多方協定、並行預約 | 後續另案 | TLA+ 可檢查模型及重播軌跡。即使 TLC 在指定模型範圍通過，也不能把產品實作標為 Proven。模型反例先交叉確認，再送審作為回歸案例。 |
| bdd-skills 自身 | 適合接收證據 | 本版主體為 Node.js `.mjs`，兩個 C# 檔案處理 Windows 主機與圖像遮罩。這些程式沒有產品的排程規則。保留現有 Node 版本支援，證明工具另置於受測專案的 CI 工作。 |

上游依據見 [0.0.14 驗證器、信任檢查與 CI](https://github.com/githubnext/pdd-kit/blob/0.0.14/packages/core/docs/proof-backends.md)、[規格品質](https://github.com/githubnext/pdd-kit/blob/0.0.14/packages/core/docs/spec-quality.md)及[工具發布清單](https://github.com/githubnext/pdd-kit/releases/tag/tools-2026.12.20)。本機有 Node 24.22.1 和多版 .NET SDK，本次 PATH 未找到 pdd-kit、lsc、lean 或 palcs。未下載工具，未量測證明耗時。

## 試點規格與反例

**待業務確認的假設**：輸入是已歸一到同一時間軸的兩筆有效排程，時間使用有界整數分鐘，開始嚴格早於結束，採左閉右開區間，允許相接。兩個場地識別碼已在可比較的同一租戶範圍。若傳入的只有「是否同場地」布林值，證明不涵蓋該值的計算。

以舊排程 A、新排程 B 說明。函式回傳衝突，**若且唯若**場地相同且存在一個整數分鐘同時屬於兩個區間。實作可用 `A.start < B.end && B.start < A.end` 再核對場地。以共同分鐘定義規格，可獨立檢查漏判與誤判。不能把「必定不重疊」放進前置條件，否則排除了要檢查的輸入。空區間、時區解析、無效 ID 及輸入驗證另列適用案例。

| 現有例子（甲已有 09:00–10:00） | 函式預期 | 需要抓出的錯誤 | 仍須實測 |
| --- | --- | --- | --- |
| [SC-01](../skills/bdd-scenario-audit/evals/fixtures/schedule/01-rejected.feature) 甲 08:30–10:30 | 衝突 | 只檢查新起點 | 拒絕新增且資料前後相同 |
| [SC-02](../skills/bdd-scenario-audit/evals/fixtures/schedule/02-accepted.feature) 甲 10:00–11:00 | 不衝突 | 將相接誤判為重疊 | 僅在甲新增一筆 |
| SC-02 乙 09:00–10:00 | 不衝突 | 忽略場地 | 僅在乙新增一筆，甲不變 |

**已做的有限測試**：用暫時的 JavaScript 範例，取端點 0 至 5 中所有起點小於終點的 15 個區間。舊、新各選一個，乘同場地與不同場地兩種情況，共 450 組。逐一查 0 至 4 是否有共同分鐘，與比較式比對，差異為 0。三種刻意錯誤依表格順序分別有 50、40、155 組差異。此結果只說明樣本有辨識力，未驗證產品程式。

## 接入 v5.11.0 的位置

| 流程 | 建議改動 | 不可跨越的邊界 |
| --- | --- | --- |
| [情境撰寫與反例](../skills/bdd-local-test/references/scenario-coverage.md) | 在既有承諾對照附需求位置、交付函式、前置條件、精確性質、例表值、假設與不可涵蓋項。先要求 PDD Kit 僅規劃，確認後才修改受測專案及產生證明。 | 不把 Gherkin 自動視為邏輯規格。規格與產品預期抵觸時重審，不為了通過而縮小輸入域。 |
| [獨立情境審查](../skills/bdd-scenario-audit/references/reviewer.md) | 將第二階段反例轉成契約正反例測試，核對每個分支可達，拒絕後資料不變等條件繼續列 BDD 斷言。 | 先證明規格能分辨三種錯誤。程式錯誤、規格太弱、工具故障分開處理。 |
| [選測](../skills/bdd-local-test/references/quality-gate-engineering.md)及[核准清單](../skills/bdd-local-test/schemas/approved-plan.schema.json) | 旁路期不更動派工。正式試行只在符合條件的 batch 加一個工程項，業務變更仍列受影響情境。核准計畫中以 evidence 指向事先固定的證明範圍清單及雜湊。 | non-batch、驗收整單或僅重跑未異動程式，先另附 CI 佐證，不灌入工程計數。未來有必要才擴充契約。 |
| [執行與報告](../skills/bdd-local-test/references/reporting.md) | 在產品 CI 執行證明。本機讀取受信任的同版輸出，依工程 ID 和性質列證據。試行通過後同步更新 [REPORT 範本](../skills/bdd-local-test/assets/REPORT-template.md)。 | 保留通過／失敗／阻塞／未執行。每個已核准工程項只算一次，證明步驟不逐步加分。已證明函式不讓未跑的 API 情境變通過。 |
| [結果審核](../skills/bdd-result-audit/SKILL.md)、[回覆](../skills/bdd-local-test/references/issue-reply-criteria.md)與[封存](../skills/bdd-local-test/references/archive-creation.md) | 先由獨立審核者重查來源、版本、實際目標、假設和反例。只開放審核通過的工程性質使用 Proven。PM 回覆維持業務用語及原有不宣稱形式化證明的限制。 | 單靠新增雜湊無法確認證據來源。驗證 ZIP 內的清單和原件可取回並重驗，缺件不放行。 |

### 已驗證的契約邊界

用模擬資料直接呼叫 [approvedPlan](../skills/bdd-local-test/scripts/lib/parallel-validators.mjs) 及 [validateEngineeringChecks](../skills/bdd-local-test/scripts/lib/engineering-checks.mjs)。v3 batch 帶 selections 和以下五欄工程項可通過結構驗證。換成 non-batch 或加 `proofId` 均被拒絕。路徑檢查接受本批變更的程式檔，拒絕未改動檔案及 Feature。這六項檢查未執行實際派工、回執或封存。

```json
[
  {
    "id": "PDD-SCHEDULE-01",
    "path": "src/Overlap.cs",
    "action": "核對同一提交的 Overlap 函式證明與已核准反例",
    "expected": "同場地且有共同分鐘時才回傳衝突，所有必要檢查通過",
    "evidence": "REPORT.md#pdd-schedule-01 及核准範圍清單的 SHA-256"
  }
]
```

以上路徑與 ID 是示例。實際送審填入清單雜湊，核准前只固定輸入及預期，不能預填尚未產生的結果雜湊。業務變更依現有 `--impact-scenario` 選入相關情境，`--engineering-checks` 只收合格的變更路徑。試點不將 `Proven` 寫入 [result v2](../skills/bdd-local-test/schemas/result.schema.json) 的 status，也不修改 verification v3。

## 證據核對與失敗處理

建議分兩份資料。受測專案版控內保存「核准範圍」，記函式完整名稱、來源、規格、輸入域、反例、允許假設及工具版本。執行後在本輪輸出 `evidence/proofs/<工程ID>/` 保存獨立的結果清單、已遮罩原件及雜湊。這是建議的新格式，PDD Kit 不會自動產出這套 BDD 清單。

1. **身分與版本**。由預先核准的受測 repo、CI workflow、run ID、attempt 取得證據，核對實際 checkout 的完整 SHA、來源樹、建置參數及工具版本。第一版僅接受乾淨提交。PR 合併測試 SHA 與受測 HEAD 不同時不得沿用。核准範圍、規格、工具或假設改變均重審重跑。
2. **確實檢查目標**。每個核准性質對到已驗函式及規格，不接受空目標、漏檔或改驗模型。核對後端完整證明、診斷、信任清單及規格品質。C# 的 [palcs 診斷](https://github.com/githubnext/pdd-kit/blob/0.0.14/packages/core/src/backends/pulse-csharp/index.ts)可能在退出碼 0 時仍有未證明的假設。拒絕未核准的信任項、略過及未完成證明。
3. **安全取得**。受測專案 CI 固定下載來源及雜湊，分離可修改程式的規劃工作與唯讀審核。報告輸入視為資料，不執行其中命令。核對來源與檔案雜湊，阻擋越界路徑、連結及憑證外洩，工作區和封存都使用可定位的脫敏證據。試點先驗證原生輸出格式，未確認穩定介面前不解析任意自由文字來放行。
4. **獨立審核**。將核准清單與結果原件清單分別綁到既有[審核回執](../skills/bdd-local-test/references/review-result.md)。報告作者先交證明候選，審核者確認必要條件後才採用 Proven。審核後若改寫最終報告，重新核對最終版本與回執，避免自我引用雜湊。

| 狀況 | 工程項或審核結論 |
| --- | --- |
| 同版同目標完整證明、假設核准、品質通過、證據可追溯且獨審通過 | 正式啟用後工程項可通過，僅該性質列 Proven。相依假設另列 Trusted，API／DB 觀察各自列 Tested。 |
| 有效反例、契約不成立、信任或品質檢查明確失敗 | 必要工程檢查失敗。只有重現或確認違反需求時才判產品缺陷。 |
| 驗證器缺失、逾時、不支援、缺必要原件或品質待審 | 已派工但無法判定列阻塞，根本未執行列未執行。不得改寫成不適用或用 Tested 代替必需證明。 |
| 版本不符、原件遭改動、空驗證或報告過度宣稱 | 拒絕沿用，已確認錯誤的報告審核 FAIL。僅缺件且尚無已知錯誤時 BLOCKED。 |
| 證明成立但拒絕後仍寫入 DB | 函式結論可保留，該情境失敗，整體不得宣稱通過。 |

## 分批實施與退出條件

**3A　先驗證工具與規則，不改正式流程。** 在隔離的受測專案副本挑一個真正執行決策的函式。先用固定版 `pdd-kit tool backend <來源檔>::<函式>` 確認支援，依該版後端的 `install`、`ready`、`knowledge` 建置。需要安裝時先按專案授權處理。讀取 `knowledge` 的完整 CI 指令，將審核過的 trust gate 版控，另跑 `trust-gate --check` 核對版本，不能以此代替實際證明與信任檢查。

在乾淨 Linux runner 重現兩次。比較正確版、三個可編譯錯版及一個刻意放寬的規格。核對反例確實造成預期性質失敗，不能把編譯錯誤當作抓到反例。執行上游 `mutate`、`spec-quality`，三個手工案例不取代官方品質要求。若有等價變體待不同模型家族審核，保留待審。記錄冷啟動下載量、暖機時間、每次修訂人力與 CI 失敗原因。無法同版證明、需放寬需求或必須信任待證函式本身，停止於此。

**3B　旁路匯入，不放行 Proven。** 以 3A 取得的真實輸出製作最小化樣本，先只支援一個後端和一個版本。規劃獨立的唯讀核對模組與選用指引，從既有工程項連到結果原件。測試正確、版本漂移、規格變更、空目標、錯誤假設、工具逾時、偽造成功、舊報告及封存還原。非試點專案不下載工具、不讀額外長指引。輸出不穩定或來源無法驗真時維持旁路。

**3C　受控開放。** 僅在專案明確啟用且 3A、3B 通過後，協調修改 reporting、REPORT 範本、結果與回覆審核及 evals。預設關閉、舊報告相容。核對「證明成立但實測失敗」與「實測通過但必要證明缺失」兩個方向。要求跨輪重跑、ZIP 還原、原計數與證據定位均正確，並通過 `npm run check:prompts`、`npm test` 及獨立複審。停用時保留歷史原件，不再授予新 Proven。已核准為必要的證明若需撤回，先重審範圍。

**進入下一階段前的決策**：確認由哪個受測專案和函式負責規則、相接與無效輸入的正式需求、可用 Linux runner 及可接受的 CI 時間。先取得試點數據，再決定是否值得維護第二個後端或支援 non-batch。第一批不承諾版本號或全專案強制導入。
