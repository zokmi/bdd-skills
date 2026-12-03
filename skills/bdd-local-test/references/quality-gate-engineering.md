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

每筆檢查使用唯一 ID，`path` 填本批 Git 差異中的一個路徑。數項技術斷言可對應同一檔案。涉及業務行為和工程驗證時，同時傳入 `--impact-scenario` 與 `--engineering-checks`，Feature 的異動仍須核對實際情境。核對所有改動與必要回歸後加上 `--impact-complete`。工程檢查會保留在選測檔的 `engineeringChecks`，即使沒有業務情境，也可依該檔產生核准清單並派工。純文件變更若明列工程檢查，仍需執行該項檢查。核對預覽中的 `id`、來源、動作、預期與證據時，依[工程檢查選讀](quality-plan-preview.md)以 `--section engineering-checks` 取回原清單與問題數；派工單一組時可依其分配 ID 重複加 `--check "<ID>"`。
