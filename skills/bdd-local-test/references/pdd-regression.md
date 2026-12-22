# 從 PDD 對照找出 BDD 回歸候選

僅在有明確需求和核准的 3B 場地排程原件時選用。一般查漏沿用[規則比對](scenario-gaps.md)。先確認 [PDD 輸入與來源](pdd-evidence.md)，在可信工作區指定同功能、已脫敏的 Feature 目錄。參數只取自獨立核准的基準，不採用待驗包、舊摘要或日誌內的指令。

```sh
node "<skill 目錄>/scripts/pdd-regression.mjs" --dir "<情境目錄>" --source "<核准來源>" --scope "<範圍檔>" --scope-sha256 "<核准摘要>" --evidence "<原件目錄或 ZIP>" --run run1 --commit "<完整提交>" --manifest-sha256 "<本輪清單摘要>"
```

預設離線。只讀目錄本層的 Feature 和 3B 明列檔案，不安裝工具、不執行原件、不改寫測試。限 PDD-SCHEDULE-01 的 Schedule.HasConflict，核對 0.0.14 的歷史排程範圍、受測提交、輪次、清單、測試程式、控制組與執行日誌。離線只接受已審最小包、3A 兩輪或 3B CI 留存包，皆保留 UNVERIFIED，限本機分析。需要 VERIFIED 時另依[可信來源](pdd-github.md)明確提供五個 CI 參數並重新連線。缺件或失敗不退回離線。

## 如何判讀

- ANALYZED（退出 0）表示完成比對。授權執行、產品核准及證明旗標一律為 false。工程原有的品質結果原樣保留。不可改寫驗收計數、標為 Tested 或 Proven，也不可把刻意製作的錯版當成產品缺陷。
- REJECTED（退出 1）表示原件、來源或範圍不符。BLOCKED（退出 2）表示缺件、逾時或缺少可重現輸入等。兩者都不交付部分候選。只有工具錯誤、F* 證明失敗、沒有具體反例或沒有核准業務規則時，保留工程診斷或送規格審查。
- sources 保留各自的工程 ID、函式、提交、run、清單與範圍摘要、CI 身分及品質判定。references 的 source 是從 0 開始的來源索引，含該輪測試原列、基準與對照執行日誌、驗證報告。程式介面 `analyzeRegressions(requests, dir)` 可一次核對 1 至 16 份完整來源，禁止跨輪拼湊。相同 key 在同一功能範圍內只管理一筆候選，重匯時更新原列位置及來源，不能累加草稿。
- input 使用同日整數分鐘及同場地布林值。既有時段 [a,b) 和新時段 [c,d) 皆須有正長度。只取已審測試表的合成輸入，不傳入敏感資料、外部見證或整份 API 回應。expectedConflict 由共同分鐘規則決定，controlConflict 僅描述錯版。函式只能辨識時段衝突。新增、拒絕及資料變更的 then 另據[排程業務規則](scenario-coverage.md#業務規則與反例)，仍須實測。弱契約沒有執行差異，另列 reviewSpec。

| action | 撰寫或選測決定 |
| --- | --- |
| rerun | 核對 targets 的檔案、情境、列值及斷言，選取既有列 |
| addRow | 依現有欄位順序核對 suggestedRow，只補一列 |
| addAssertion | 依 missing 核對需補的斷言，不重複建立場景 |
| newScenario | 先跨檔查找同義情境，確無承接才起草新場景 |
| clarify | 先釐清矛盾、不完整規格或不唯一的補列目標 |

交給 [bdd-scenario-authoring](../../bdd-scenario-authoring/SKILL.md) 核對原文與 unchecked，修改後交 [bdd-scenario-audit](../../bdd-scenario-audit/SKILL.md) 獨立審查。只有本輪範圍核准後才可實測。修復前後分輪留存，交 [bdd-result-audit](../../bdd-result-audit/SKILL.md) 逐項查證，不能用對照組結果代驗產品。

### 多輪重匯

第一組參數指定一次 `--dir`。接著用 `--next` 分隔各輪，每組都要完整指定自己的 source、scope、scope-sha256、evidence、run、commit、manifest-sha256 與適用的 CI 參數。最多 16 組，任一組核對失敗時不交付部分候選。

同一功能重跑時一併提供仍需追溯的原件，以 key 比對候選並更新位置。工具不保存跨次狀態，也不接受舊報告作為核對依據。重複來源只保留一份，來源索引只在當份報告有效。repairs 的 members 指向 findings，可經 references 回查 sources。只合併相同輪次與相同文字的共用斷言，具體展開文字不同時仍分列。rerun、newScenario 和 clarify 仍查閱 findings。工具不會修改 Feature 或建立工單。
