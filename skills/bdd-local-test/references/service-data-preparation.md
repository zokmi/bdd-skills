# 主代理按首案安排準備

範圍 PASS 後驗[環境與權限](environment-confirmation.md)，按首案斷言、resources、dataScope、dependsOn 備前置。純 API 能備料只備服務與身分。需瀏覽器才開 session。無相依工程項直接跑。

1. 按資源 ID 指定唯一 owner。服務按[相容條件](service-startup.md)共用，測資按[查補](fixture-lookup.md)沿用。同資料連寫或狀態衝突才查[序列安排](fixture-sequence.md)。各組另驗自身角色、租戶、可見性與路由。
2. 有名額且雙方各有可立即獨立做的授權工作才並行。建置中先查其他就緒來源。全等同一 API 時由 owner 驗就緒再交授權組查補。滿額記原因並序測。
3. 於 instructions 指向的本輪報告或交接紀錄按組與 attempt 列首案核准 ID、測資 ID 與狀態（無則填無）、證據或待交付者。待前案產生 ID 先列來源情境與所需狀態，由 owner 補值。
4. 依核准順序、階段回寫及依賴放行。商品 P 已上架且同租戶可見，建單不影響斷言即可查 P。查該訂單才等 ID 與狀態。保留時間、數量、服務紀錄、實際代理及清理者供[報告](reporting.md)。

有快照按名額查[就緒摘要](run-query.md)，分配缺口才加 `--needs`。先派就緒組，缺口不等於缺資料。
