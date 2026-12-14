# 在 PowerShell 重用派工回執

在本輪輸出目錄執行。將 `$cli` 設為 `bdd.mjs` 路徑，`$plan` 與 `$approvedSha256` 取自獨立審核的 PASS 紀錄。

## 建立並保存派工回執

```powershell
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$json = node $cli parallel-plan --plan $plan --templates ./templates.json --dispatch-order --output-dir ./dispatch-R1
if ($LASTEXITCODE -ne 0) { throw '建立派工失敗' }
$json | Out-File -LiteralPath ./dispatch-R1.receipt.json -Encoding utf8 -NoClobber -ErrorAction Stop
```

## 讀取已保存的派工路徑

新工作階段先設定 `$cli`、`$plan` 與 UTF-8 輸出。彙整前若有複測，先把 `$files` 內該組路徑換成已選的 attempt，再展開 `$assignmentArgs`。

```powershell
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$receipt = Get-Content -LiteralPath ./dispatch-R1.receipt.json -Raw -Encoding utf8 | ConvertFrom-Json -ErrorAction Stop
$files = if ($null -ne $receipt.assignments) { $receipt.assignments }
         elseif ($receipt.groupsDir -and $null -ne $receipt.assignmentPaths) {
             foreach ($file in $receipt.assignmentPaths) { Join-Path $receipt.groupsDir $file }
         } else { throw '回執缺少派工路徑' }
$assignmentArgs = foreach ($file in $files) { '--assignment'; $file }
```

## 派工前核對

新批次需核對版本、問題數與核准雜湊，通過後再依組別與依賴派工。

```powershell
$check = node $cli parallel-plan --brief --plan $plan @assignmentArgs | ConvertFrom-Json -ErrorAction Stop
if ($LASTEXITCODE -ne 0 -or $check.issueCount -ne 0 -or $check.approvedPlan.sha256 -ne $approvedSha256) {
    throw "派工核對失敗：$($check.firstIssue)"
}
```
