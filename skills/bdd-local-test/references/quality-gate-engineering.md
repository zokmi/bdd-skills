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

僅指定 3A 試點時選讀 [PDD 證據旁路核對](pdd-evidence.md)。不改計數或證據等級。
