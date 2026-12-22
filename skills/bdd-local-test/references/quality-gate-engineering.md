# 工程檢查

同單回饋若只改 CI、工具或其他工程行為，可在本輪輸出目錄建立 UTF-8 JSON 檔，以 `--engineering-checks "<本批>/checks.json"` 加入選測。以下範例驗證 CI 的工作矩陣。

```json
[{
  "id": "build-matrix",
  "path": ".github/workflows/build.yml",
  "action": "以本批設定產生工作矩陣並列出各工作",
  "expected": "矩陣各包含一個 Windows 和 Linux 工作",
  "evidence": "保存矩陣輸出及兩個工作的名稱"
}]
```

每筆 ID 唯一，`path` 對應本批 Git 差異，數項斷言可共用路徑。涉及業務行為時併用 `--impact-scenario`，Feature 異動仍核對實際情境。確認全部改動與必要回歸後加 `--impact-complete`。純工程輪也能依選測檔派工；文件變更明列的檢查照常執行。單組交接只取分配到的工程 ID。[工程檢查選讀](quality-plan-preview.md)

僅指定 3A 試點時選讀 [PDD 證據旁路核對](pdd-evidence.md)。不改計數或證據等級。需將已核對的排程對照交回情境撰寫時，使用[反例轉回歸](pdd-regression.md)。

明確要求 3C-1 排程資格試算時，另用 `scripts/pdd-qualification.mjs --help`。歷史對照選 `--profile 3b`，本機正例選 `--profile 3c-1`。可信正例用 `--profile 3c-1-ci`，須依[來源核對](pdd-github.md)提供該版核准範圍、政策、受測提交及原始 ZIP，缺項不退回本機。VERIFIED 與 PASS 同時成立仍不授予 Proven，不寫入派工、回執或報告。

明確要求 3C-2 排程範例時用 `scripts/pdd-review.mjs --help`。工程 evidence 指向 applicability.json 和固定摘要。先核對派工、核准範圍及 execution-scope，再由主代理重算結果清單，另依[回執規則](review-result.md)核對 pdd-proof。核准與獨審摘要分別從受信任管道取得。模擬角色只供演練，禁止授予 Proven，不增加工程計數。

明確要求遮罩產品試點時依[事前授權與回執管理](pdd-mask-review.md)使用 `scripts/pdd-mask-review.mjs`。舊原件只供 history。新提交必須先核對獨立登錄與簽章，再執行 CI、重算與獨審。禁止授予 Proven。
