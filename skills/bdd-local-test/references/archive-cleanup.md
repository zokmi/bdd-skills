# 清理工作區證據

預設合併收尾須重新核對[issue 交付條件](archive-predelivery.md)，即使 ZIP 已是 `uploaded-verified` 亦同。工具的 `prune` 判定只涵蓋本機封存，須同時滿足適用的交付與涵蓋條件才可套用。

**先核對副本**

- 以索引定位 Redmine 附件。若保存 ZIP，重新讀取並核對 ZIP 的 SHA-256，確認待清理圖片可從附件取回。另存並驗證 ZIP 的報告、驗證紀錄與情境。無法確認副本的圖片保留。若 ZIP 混有未確認圖片，須先驗證選擇性清理結果才可移除原檔。
- 工具讀取同 repo、同主題且已登記 `uploaded-verified` 的實際 ZIP，逐檔核對 SHA-256。`evidence/` 的每個檔案與 `evidence.zip` 每個項目均須有對應副本。匯入後轉 WebP 的原圖需有工具逐像素驗證後登記的來源雜湊。舊匯入缺登記，保留無法以相同內容核對的原圖。

**預覽後套用**　`--topic` 逐字比對 `.bdd/` 直屬目錄完整名稱，無效或找不到即停止。省略會處理指定工作樹的全部主題。單一主題核對預覽後，用相同名稱套用。

```bash
node "<skill 目錄>/scripts/bdd.mjs" prune --repo . --topic "5410-orders"
node "<skill 目錄>/scripts/bdd.mjs" prune --repo . --topic "5410-orders" --apply
```

多主題可用 `prune --repo . --compact`。每筆取 `topic`、`action`、`bytes`，原因讀 `reasons[item.reasonIndex]`（從 0 起）。主題路徑為 `repo/.bdd/<topic>`。`coveredBy` 依原順序列封存，省略表示空陣列。`--apply --compact` 以相同格式回報實際結果。

**保留與復原**　報告、情境、遮罩紀錄及 Git 已追蹤的證據保留。`keep` 依 `reason` 核對。中斷留下 `.bdd-prune-*` 時先確認程序已結束，逐一比對暫存內的 `evidence/`、`evidence.zip` 與原路徑，保留兩邊仍需復原的檔案。
