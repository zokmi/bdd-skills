# BDD Skills 證據分類與業務規則審查導入計畫

**v5.13.0**　加入[3C 資格試算與獨立審核](pdd-phase-3c-plan.md)，以及[4A～4D 情境查漏、逐斷言判讀、本機加密測資記憶與排程反例轉回歸](superpowers/plans/2026-12-22-bdd-regression.md)。暫緩 3C-2 正式服務部署，沿用專案既有帳號，維持禁用 `Proven`。

v5.12.1 加入第三階段 [3A 場地排程試點](../experiments/pdd-schedule/README.md)與 [3B 證據旁路核對](../skills/bdd-local-test/references/pdd-evidence.md)。[實際 GitHub Actions 原件](../experiments/pdd-schedule/3b/github-run.md)已通過來源核對。原生規格變異仍為 FAIL（6/9），維持禁用 `Proven`。

規劃基準為 v5.10.2（`c453b74`）。v5.11.0 已將[證據分類](../skills/bdd-local-test/references/reporting.md#證據分類)與[業務規則及反例分析](../skills/bdd-local-test/references/scenario-coverage.md#業務規則與反例)納入既有技能。以下保留設計與驗收依據。兩階段均不安裝 [PDD Kit](https://github.com/githubnext/pdd-kit#read-the-report-with-your-agent)，不新增形式化驗證器。

## 現況與設計取捨

- [Feature 指引](../skills/bdd-local-test/references/feature-guide.md)已分開業務與 UI 情境。[覆蓋清單](../skills/bdd-local-test/references/scenario-coverage.md)已包含邊界、並行及拒絕後資料維持原狀。缺口在於如何從規則推導出能識別錯誤實作的案例。
- [情境審核](../skills/bdd-scenario-audit/references/reviewer.md)已有逐項承諾對照。[結果審核](../skills/bdd-result-audit/SKILL.md)已有逐項斷言與原件比對。沿用兩個審核點，分別檢查「案例能否辨識違規」與「本輪證據支持哪些結論」。
- [派工結果](../skills/bdd-local-test/references/parallel-worker-result.md)按情境或工程項交付。[result v2](../skills/bdd-local-test/schemas/result.schema.json)的情境物件禁止額外欄位，同一情境可有多項斷言。先用報告段落呈現，保留原有證據錨點、核准計畫、四項計數與 verification v3。CLI 不會自動驗證分類或反例語意。

## 第一階段　讓結論可追溯

### 寫入與判讀

1. 在 [reporting.md](../skills/bdd-local-test/references/reporting.md) 集中定義下表。在 [REPORT 範本](../skills/bdd-local-test/assets/REPORT-template.md) 的逐情境結果及工程檢查紀錄中，依「斷言／預期、實際觀察、依據類型、原件位置或理由」記錄。單一斷言可用一行，多項可共用原件。共通假設與範圍排除在實測範圍審核段記一次，由相關斷言引用。
2. 執行者沿用本輪、受測版本、分組與 attempt，保留原始觀察。彙整者在摘要列出影響判讀的假設、缺證及排除項。沿用前輪結果須標原輪與版本。既有報告唯讀相容，缺分類不追溯判錯，也不自動推定為 Tested。
3. 更新結果審核及 [Issue 回覆審核準則](../skills/bdd-local-test/references/issue-reply-criteria.md)，要求摘要和對外文字都保留影響結論的限制。沿用原審核流程，無需另開一輪。歸檔沿用原報告與證據。

| 依據類型 | 使用條件 | 禁止推論 |
| --- | --- | --- |
| Tested（已實測） | 實際執行並有同版可定位觀察。結果可以通過或失敗 | 部分輸入通過不能推及所有輸入 |
| Trusted（依賴假設） | 明列未驗證的依賴、採信原因及影響 | 不得用來滿足已核准的必要斷言 |
| Not applicable（不適用） | 依需求或核准範圍確定不適用，附來源與原因 | 環境故障、沒有時間或缺證不能排除 |
| Proven（已證明） | 兩階段保留此名稱，禁止產生新判定。未來須另訂規格、假設、版本與驗證器原件的核對要求 | 測試全綠、lint、人工推理與 AI 審查均不足 |

阻塞或未執行時依據留空並寫原因及解除條件。已知宣稱通過卻缺證、誤稱 Proven 或以假設代驗，報告審核 FAIL。必要原件不可讀且無已知錯誤時 BLOCKED。產品失敗若如實呈現，報告審核仍可 PASS。審核者不改寫原輪結果。

### 試跑與驗收

在 bdd-result-audit 與 bdd-issue-reply-audit 的 evals 增加正反例。以同一情境「API 拒絕且資料未變」試跑，只有拒絕回應時，第一項可記 Tested，第二項若缺必要資料查核就保留缺口，整案不可宣稱通過。補測另開新輪。另驗失敗有證、未執行冒充不適用、舊報告引用、摘要誇大、跨版本誤用。確認一個情境仍只計一次，原有證據連結可定位。

## 第二階段　用反例檢查規則覆蓋

1. 在 [撰寫技能](../skills/bdd-scenario-authoring/SKILL.md) 與 Feature 指引引用擴充後的覆蓋清單。新增或實質修改涉及金額、權限、狀態轉移、資料完整性或跨實體限制的業務規則時啟用。純 UI 文案沿用原檢查。既有情境盤點可套用，無須全庫改寫。
2. 每條適用規則在既有承諾對照中記錄需求位置、前置條件、不變量、成功與拒絕後置條件、可能的錯誤實作、能揭露錯誤的輸入及對應 ID／例子／斷言。先找既有覆蓋，再補缺口。共用規則只寫一次，Feature 保留具體可觀察結果，不新增標籤、強制檔頭或第二套規則編號。
3. 獨立情境審核者提出一個合理的錯誤實作，檢查哪個既有斷言會因此失敗。已確認的規則可被違反而全部案例仍通過，列必修並指明缺少的辨識條件。來源不足列待確認，禁止自行決定產品規則。lint 與語意結論分列，保留「產品未實測」。
4. 在 [選測審核](../skills/bdd-local-test/references/scenario-reviewer.md) 核對必要反例是否實際選入。文件有案例但本輪漏選，交回調整核准清單。實測後以第一階段方式逐項引用原件。未核准的探索案例先提案，不逕自擴大派工。

### 貫穿兩階段的試點（假設需求）

同場地有效排程不得重疊，允許首尾相接。既有 A 為 09:00–10:00，新排程起點須早於終點，且申請者具權限。成功後只新增一筆，拒絕後既有紀錄不變且沒有新增。

| 錯誤實作 | 可辨識的輸入 | 預期與應取證據 |
| --- | --- | --- |
| 只檢查新起點是否落在 A 內 | 同場地 08:30–10:30 | 拒絕，查核回應與資料前後狀態 |
| 把相接當作重疊 | 同場地 10:00–11:00 | 成功，查核新增一筆及 A 不變 |
| 忽略場地條件 | 另一空場地 09:00–10:00 | 成功，查核新增歸屬及原場地不變 |

這三例不能推論並行寫入安全。若需求包含並行保證，須另列同時提交及最終資料量的驗證。若相接規則尚未確認，第二列列待確認。

### 驗收與交付順序

- 第一批先試報告與結果審核。第二批再加撰寫、情境審核與選測 evals，涵蓋上述三例、缺拒絕後斷言、規則未決、已有跨檔覆蓋及純 UI。驗收時刻意移除包含區間的案例，確認語意審核能指出漏驗，恢復後可解除該發現。
- 每批執行 `npm run check:prompts`、`npm test`，另逐例執行受影響技能的 evals，保存輸入、預期、實際與差異。只通過 Node 測試不足以判定技能語意正確。對同一份試點報告核對歷史輪次、原件定位、四項計數及審核結論。
- 若後續確有跨輪查詢需求，再單獨評估結構化契約、舊版讀取與 CLI 驗證。若試點記錄負擔過高，先合併共用假設及重複證據引用，保留逐項判定能力。
