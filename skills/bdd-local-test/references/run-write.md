# 獨占寫入與查證

沿用[本組執行權](run-coordination.md)的組別與 claim 參數。

1. 每次建單前先 `begin-write --resource <data ID> --operation <64 位小寫 SHA-256>`。限已授權、dataScope 內獨占寫入。操作鍵以環境、租戶、操作與穩定業務鍵計算，跨輪與重試不變。僅此次成功者可送一次，搭配服務端冪等鍵。無法確認時禁止送出或重送。
2. 以業務鍵回查，在 assignment.json 同層保存 `write-<操作鍵>.json`，再 `resolve-write`。工具只驗回執與檔案雜湊，人工核對證據、目標與結果。已建立填 committed 並沿用，無法確定就保持待查。確認原程序停止且請求不可能再生效，完成[中斷及停止回執](run-recovery.md)後，才可填 absent。

```json
{"claimId":"<本次 ID>","operation":"<操作鍵>","checked":true,"outcome":"committed","evidence":"lookup.json","evidenceSha256":"<查證檔 SHA-256>"}
```

查無寫入時，resolve-write 會保留停止回執及已存結果的雜湊。release 前勿改寫原件；若原件已變動，須找回並核對原始版本。

evidence 填該 attempt 下獨立非空查證檔的相對路徑，不可拿派工、結果或釋放回執代替。若回查回執另列 runId、groupId 或 attempt，須與原執行權一致。
