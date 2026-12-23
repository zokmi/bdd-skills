# 批次交接與短工程檢查

選測時先檢查同一候選、工作區及測試程序能否共用。相同套件內、互不影響、無外部相依的短工程項，可在送審前規劃成同一組。須能以固定測試清單或名稱逐項回查原始結果。已核准的不同組不得自行合併。需要獨立權限、資源隔離、測資、先後順序或執行端無法逐項查回時，維持原分組。

## 主代理

沿用[批次建立](dispatch-batch.md)的 assignment.json。只取本輪確認就緒、可立即派送的組。一次產生各組交接資料，無須每組重讀整批。只用已核實的環境與測資代碼，經由本組原件或 owner 查回。嚴禁把自由文字、網址、個資、登入資料、命令或憑證放進摘要。

```json
{
  "version": 1,
  "runId": "R1",
  "groups": [
    {
      "groupId": "rules",
      "attempt": 1,
      "assignmentSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "environmentRefs": ["build-1"],
      "fixtureRefs": [],
      "engineeringChecks": ["display", "period"]
    }
  ]
}
```

將範例替換為本輪實際資料。assignmentSha256 用核准派工原件的 SHA-256。只有同組純工程合併才填 engineeringChecks，按核准順序逐一列 ID。一般組留空陣列。批次限 128 組、512 KiB，單組摘要限 4096 位元組，引用代碼限 96 個英數、點、連字號或底線，首字限英數或底線。

```sh
node "<skill>/scripts/bdd.mjs" run handoff --dir "<本輪目錄>" --run-id R1 --batch "<批次清單.json>"
```

僅於結束碼 0 才使用回傳的 tickets。按 groupId 和 attempt 配對，僅交付本組 ticket、實測指引及原件位置。它與單組 --dispatch 擇一，不會取得執行權。發生寫入中斷或競爭時保留原件，先核對各組有無實際送出，勿直接重派。

## 送出與接收

可整合 JavaScript 的執行端從 scripts/lib/run-handoff.mjs 匯入下列函式。無法掛接派送介面時沿用[單組計時](run-handoff.md)，不得補猜時刻。

```js
// 主代理在真正呼叫派送介面前
sendHandoff(ticket);
await sendToWorker(ticket, assignmentFile);

// 本組執行端收到後立即執行
const summary = receiveHandoff(ticket, assignmentFile);
process.env.BDD_HANDOFF_DIR = summary.workerDir;
```

接收端核對票據、摘要與派工原件的內容雜湊、契約及身分。原件限普通檔案且不超過 8 MiB。雜湊不能取代既有核准清單、版本、權限及就緒檢查。共用資料依 environmentRefs、fixtureRefs 確認對應 owner 原件、角色、狀態與時效。失效或缺項只補受影響項。送出與接收各一次，若傳送失敗先確認有無實際收到。接續需保留原回執，不要覆蓋時間。

## 純工程批次

已通過上述查核且允許使用同一測試程序時，在專屬工作程序中呼叫。每份已接收的摘要只能執行一次，即使準備失敗也須另開 attempt 並核對本次原件。下例的兩個回呼由可信任的專案腳本提供，清單文字不得直接當作命令。

```js
const rows = await runEngineeringBatch(summary, verifyEnvironment, runAndReadTests);
```

verifyEnvironment 接受環境代碼清單，核對本次版本與共同準備，只跑一次，不符即拋出例外。runAndReadTests 接受核准工程 ID 清單，一次執行並讀取原始報告，逐項回傳含 id、passed 布林值與證據位置的物件。不得僅按程序結束碼推定全部成功。測試程序因部分斷言失敗退出時，若有完整報告仍逐項回傳。無法辨別則拋出例外。缺項、重複、未核准項與非布林結果均拒收。保持原採納和獨立審核流程。

## 查回

沿用 run handoff --dir 和 --run-id。批次額外列出建檔至送出 dispatchToSendMs、送出至接收函式開始 sendToReceiveMs、接收至原件核對完成 readMs、核對完成至首操作 readToFirstMs。單位毫秒，缺值或倒置為 null。送出至接收包含排隊與執行端啟動，readMs 只量程式讀取核對，不含模型閱讀。共享環境準備記 planning，合併測試程序記一次 engineering，逐項結果另查原報告。
