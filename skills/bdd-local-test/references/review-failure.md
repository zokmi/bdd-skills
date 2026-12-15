# 審核失敗回執

新版另交[統一結果](review-result.md)。下列為原節點明細及 v5.7 相容檢查，單獨使用不能放行。

每次審核未通過，審核者必須回傳單一 JSON 物件。保留節點原有欄位、逐項結論與待查項，頂層加非空 `reviewFailures`。每個問題一列，依原條號、情境或工程 ID 對應，禁止只回結論、散文或日誌。通過、純建議及有依據的 N/A 沿用原格式。

以下為虛構範例，實際須讀受審原件。

```json
{
  "reviewFailures": [{
    "gate": "實測範圍審核",
    "status": "FAIL",
    "item": "R2／OR-03",
    "version": "候選 SHA 與工作區指紋",
    "kind": "code",
    "basis": "驗收 R2、核准清單第 3 項",
    "expected": "覆蓋已出貨訂單拒絕退款",
    "actual": "清單只選未出貨訂單退款成功",
    "reason": "漏選已出貨拒絕分支，移除守衛仍會通過",
    "codeEvidence": {
      "path": "src/refund.ts",
      "line": 42,
      "snippet": "if (order.shipped) return rejectRefund();"
    },
    "fix": "補選 OR-03，核對拒絕結果與未建立退款紀錄後重審"
  }]
}
```

- `gate` 填原審核節點，`version` 用主代理交付的受審版本識別（含未提交差異指紋）。`basis` 引需求條文或規範位置，`reason` 解釋實際差異如何違反預期，`fix` 列修正與複驗方式。勿把實作當需求。
- 程式、測試、Feature、設定或 SQL 相關必修用 `kind: code`。逐項給 repo 相對路徑（/）、從 1 起算的行號及該行原文，指出關鍵條件或斷言。漏實作或刪除時引用已查的呼叫點、相鄰分支或測試，並在 actual 記搜尋範圍與缺漏。截圖、錯誤摘要、檔名或推測不能替代原碼。
- 純報告、附件、回覆等無程式歸因的錯誤用 `kind: artifact`，`codeEvidence: null`，必填 `evidenceGap` 說明不適用原因，`artifactEvidence` 引確切章節、註記或附件 ID 與觀察。涉及程式行為仍須另列 code。
- 已證實必修用 FAIL（含 UI「不一致」）。原件不可讀、未取得程式證據、含秘密無法安全引用或無獨立審核者，回 BLOCKED，原節點的 UNVERIFIED／UNAVAILABLE 沿用。缺證據填 `codeEvidence: null`、`evidenceGap` 說明已查位置、缺件與取得方式。不可捏造、輸出憑證、個資或連線字串。已有 FAIL 不得因另有阻塞而降級。保留原判定，缺證據未補齊不得放行。

主代理逐項對照原件與版本。對可讀候選，在受信任的 worktree 用下列命令，從 stdin 傳入回執 JSON；不必另存檔。

```sh
node "<插件根目錄>/skills/bdd-local-test/scripts/bdd.mjs" review-check --repo "<候選工作區>" --version "<派工版本識別>"
```

0 只代表格式、版本字串與所引行文相符，仍須人工核實 SHA、工作區指紋、條號、因果及證據完整性。1 依 errors 欄位退補，2 查輸入及環境。缺列、版本漂移、無法檢查或只回文字時保留已知失敗與阻塞，退回補證，勿當 PASS。原件不可讀時仍須交付阻塞 JSON。依原授權在對話或 REPORT.md 對應審核節保留回執，複審按 gate、item 追加新版結論，不覆寫原失敗。外部回寫不直接貼內部原碼。
