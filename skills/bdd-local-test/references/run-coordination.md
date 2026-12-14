# M2 本機並行調度與續測

接續[本輪查詢](run-query.md)。僅限可信、同一台機器、所有代理都遵守以下流程的批次。CLI 管理執行權，不代跑測試、不停止服務、不呼叫業務 API。借用服務只解除本組占用。舊輪或混用舊代理時僅人工核對，禁止自動重派。

## 共用登記目錄

指令接在 `node "<skill 目錄>/scripts/bdd.mjs" run` 後。首次由主代理執行 `init`，保存 registryId。預設使用個人家目錄下的 .bdd-run-registry，可用 BDD_RUN_REGISTRY_DIR 指定絕對路徑。全體客戶端與可能共用資源的各輪都要使用同一目錄。只用支援硬連結的本機私有磁碟，不用雲端同步或網路磁碟。已存在勿重建，從 000000000000.json 的 event.registryId 核對。序號、雜湊或身分異常停止派工，保留原件查證。勿刪改紀錄或切換空目錄來解除占用。

在 run-state.json 根層加入以下 coordination 欄位，持續保留。全員接入且核實目標後才填 true。

```json
{
  "coordination": {
    "version": 1,
    "registryId": "<init 回傳值>",
    "allParticipants": true,
    "targets": {
      "api": "service:shop-test:5410",
      "order": "data:shop-test:tenant-a:order-key"
    }
  }
}
```

每個資源 ID 對應實際共用目標。相同端點或同租戶同筆資料跨輪用相同識別，不能用組名、版本或 attempt 隔開衝突。使用穩定代碼，不存連線字串、憑證、個資。服務版本另核對，僅相容唯讀者可共用。瀏覽器 isolationId 獨占。目標及全員參與須由負責者核實。

## 每組取得執行權

1. 用 `next` 取建議。以下操作都帶 `--dir <派工根目錄> --run-id <本輪 ID> --group <組別>`。先 `claim --assignment-sha256 <本組 assignmentSha256>`。只接受本次成功回執的 claimId。競爭失敗或回執遺失先重查，不能拿別人的 claimId 開跑。
2. 後續操作都帶 `--claim-id <claimId>`。保持 idle，重核前置後 `start` 成功才執行，隨即更新觀察為 running。獨立組各自取得，毋須等別組完成。狀態改變須更新快照。過期、版本漂移或失聯時保留占用。
3. 每次建單前先 `begin-write --resource <data ID> --operation <64 位小寫 SHA-256>`。限已授權、dataScope 內獨占寫入。操作鍵以環境、租戶、操作與穩定業務鍵計算，跨輪與重試不變。僅此次成功者可送一次，搭配服務端冪等鍵。無法確認時禁止送出或重送。
4. 以業務鍵回查，在 assignment.json 同層保存 `write-<操作鍵>.json`，再 `resolve-write`。範例中的 evidence 是相對本 attempt 的非空查證檔。須人工核對證據內容、目標與結果。工具只核對回執與檔案雜湊。已建立填 committed 並沿用，無法確定就保持待查。確認原程序停止且請求不可能再生效，完成下述中斷及停止回執後，才可填 absent。
5. 依[採納規則](parallel-summary.md)交齊原件並更新 completed、resultSha256 與 released。`finish` 重新核對通過與釋放，成功才解除依賴。整輪仍需獨立審核。

```json
{"claimId":"<本次 ID>","operation":"<操作鍵>","checked":true,"outcome":"committed","evidence":"lookup.json","evidenceSha256":"<查證檔 SHA-256>"}
```

## 失聯、失敗或切換客戶端

`resume --preview --dir <派工根目錄> --run-id <本輪 ID> [--group <組別>]` 唯讀列出 action。retain 保留已核實結果，review-plan 重審版本，restore-prerequisite 補前置，verify-write 查原寫入，contact-owner 核對原負責者，check-result-and-release 查原件。確認原執行者仍在工作時不得接管。

無法正常完成時由主代理 `interrupt`，不會解鎖。核實原程序停止、保存原 attempt 的 result.json，並於同層放置符合 [resource-release 契約](../schemas/resource-release.schema.json)的 resource-release.json。requestId 填 claimId，savedResult 相對本組 outputDir，兩檔都須逐項確認資源已釋放。先結清待查操作，再 `release`。若需重試，保留舊檔、重新核准適用範圍，建立較大 attempt 重新取得執行權。無法核實時保留占用，逾時不自動解鎖。

需角色摘要、耗時或報告時，依[M3 記錄時刻](run-insights.md)在 claim 前補必要前置，正式操作後登記 first-operation。

缺少觀察時仍保留實際目標占用。未登記的結果或執行中派工綁定漂移時，先核對原件與所有參與者，確認後才可新增派工。

查無寫入時，resolve-write 會保留停止回執及已存結果的雜湊。release 前勿改寫原件；若原件已變動，須找回並核對原始版本。

回查證據須使用該 attempt 下獨立的非空檔案，不可拿派工、結果或釋放回執代替。若回查回執另列 runId、groupId 或 attempt，須與原執行權一致。

同一 runId 仍有舊清單或其他根目錄的執行權時，coordinationEnabled 會停用。遇到 verify-participants，先回原派工根目錄查明占用與釋放狀態，不可另建登記目錄繞過。
