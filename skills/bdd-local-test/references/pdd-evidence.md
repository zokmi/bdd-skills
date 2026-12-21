# 3B 選用｜核對 PDD Kit 排程證據

只在明確指定 3A 試點時執行。受測專案維護範圍和原件。工具以 Node.js 20 以上執行，預設只讀本機檔案並輸出 JSON。明確選用 [GitHub Actions 來源核對](pdd-github.md) 才連線讀取 GitHub 官方 API。兩種模式都不執行原件所載的命令，不安裝驗證器，也不寫入報告、派工、回執或驗證紀錄。**目前仍禁用 `Proven`。**

## 如何引用

在核准時固定範圍檔的 SHA-256。範圍記錄工程 ID、目標、前後置條件、允許假設、四列反例、工具版本及各來源檔雜湊。只有原本就符合條件的 batch 工程項才可沿用以下五欄。業務情境仍依原流程選入及驗收。

```json
[{
  "id": "PDD-SCHEDULE-01",
  "path": "src/Schedule.cs",
  "action": "核對同一提交的排程函式、共同分鐘、反例及三份品質結果",
  "expected": "保留原生規格缺口，分別列出程式與補強規格檢查",
  "evidence": "REPORT.md#pdd-schedule-01、evidence/proofs/PDD-SCHEDULE-01/sidecar.json 與核准範圍 SHA-256 fbc1f8aca1d055fabf8449902630a2af30aad0bdc93e2a2df2bb95427c08cac3"
}]
```

`path` 必須在受測專案的本批差異內。沒有對應工程項時，只能附旁路紀錄，不得新增計數。上述雜湊對應試點範圍，並非正式產品核准。

## 核對順序

範圍與原生 JSON 採 UTF-8 無 BOM、兩格縮排、LF 換行與單一結尾換行。不可有重複鍵。時間需保留 UTC 毫秒與結尾 `Z`。ZIP 與個別檔案必須是無其他硬連結的一般檔案。

1. 從已核對的外部紀錄取得預期完整提交、輪次和本輪 `SHA256SUMS` 本身的 SHA-256。核准前不預填結果，匯入時不可從待驗包自行取得預期值。僅持有 ZIP 而無可信來源時保留阻塞。
2. 使用 [pdd-evidence.mjs](../scripts/pdd-evidence.mjs) 核對。參數 `--source` 指向獨立取得的受測來源，`--scope` 是範圍檔，`--scope-sha256` 是核准時的摘要。`--evidence` 是包含輪次子目錄的資料夾或 3A ZIP。`--run` 給子目錄名，例如 `run1`，`--commit` 和 `--manifest-sha256` 給外部預期值。使用隔離且唯讀的來源，不接受連結或由其他工作同步修改的目錄。
3. 若要在受測專案留存，將標準輸出另存為 UTF-8 的 `evidence/proofs/PDD-SCHEDULE-01/sidecar.json`。在同一位置保存已檢查可交付的範圍與原件包，或引用受控原件位置及摘要。輸出的 `files` 是相對於原件包的路徑。原始紀錄可能含命令、主機路徑與其他資訊，交付前另做機密審查。原件變更須重發清單並重新核對。
4. 從 BDD 封存還原後，使用原來的外部基準重新核對其中的 3A 包。不可將旁路 JSON 單獨當作驗收結果，也不能拿整份 BDD 封存當作 3A 原件包。

| 核對結果 | 結束碼 | 處理方式 |
| --- | --- | --- |
| MATCHED | 0 | 這份紀錄吻合 3A 對照實驗。原生規格仍為 FAIL 6/9，程式 PASS 4/4，補強規格 PASS 9/9。不可自動通過任何工程項。 |
| REJECTED | 1 | 來源、範圍、目標、格式或判定不一致，拒絕沿用。依 reason 追查，不能直接判產品有缺陷。 |
| BLOCKED | 2 | 缺件、未提供外部基準、逾時、執行不完整或待審。補齊或重跑後再核對。 |

目前只支援 `pulse-csharp` 0.0.14 的 `Schedule.HasConflict`。核對器逐項驗證結構化變異、存活位置及品質判定。對未提供穩定結構的日誌，以 3A 兩輪共同的已審內容為基準，僅正規化暫存路徑和暖機耗時。格式、輸入或版本改變時須另審。明列核對的原件以外，例如其他輪次與冷安裝紀錄，不在判定範圍。

3A 是本機容器紀錄，無法由這批原件證實遠端 repo、workflow、run ID、attempt、乾淨 checkout 或提交簽署。舊原件維持 `ciIdentity: UNVERIFIED`。只有新產生並通過 GitHub 來源核對的證據才能回傳 `ciIdentity: VERIFIED`。所有結果皆為 `grantsProof: false`。
