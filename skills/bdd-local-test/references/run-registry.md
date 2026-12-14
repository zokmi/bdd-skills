# 共用登記目錄

主代理首次執行 `node "<skill 目錄>/scripts/bdd.mjs" run init` 保存 registryId。所有客戶端及共用資源的各輪統一用 ~/.bdd-run-registry 或 BDD_RUN_REGISTRY_DIR 絕對路徑。限支援硬連結的本機私有磁碟，禁用雲端同步或網路磁碟。已存在勿重建，從 000000000000.json 的 event.registryId 核對。序號、雜湊或身分異常停止派工，保留原件查證。勿刪改紀錄或切換空目錄來解除占用。

在 run-state.json 根層加入以下 coordination 欄位，持續保留。全員接入且核實目標後才填 true。

```json
{
  "coordination": {
    "version": 1,
    "registryId": "<init 回傳值>",
    "allParticipants": true,
    "targets": {
      "api": "service:shop-test:5410",
      "product-P": "data:shop-test:tenant-a:product-p"
    }
  }
}
```

每個資源 ID 對應實際共用目標。相同端點或同租戶同筆資料跨輪用相同識別，不能用組名、版本或 attempt 隔開衝突。使用穩定代碼，不存連線字串、憑證、個資。服務版本另核對，僅相容唯讀者可共用。瀏覽器 isolationId 獨占。目標及全員參與須由負責者核實。

核實後回[執行權](run-coordination.md)。
