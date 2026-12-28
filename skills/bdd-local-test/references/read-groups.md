# 多組公開文字驗收

適用於 [runDaily](run-profile.md) 的同輪本機靜態頁。已知來源、版本、匿名身分、租戶與隔離槽必須相同，需求限唯一 heading 或 status 的精確文字。使用可信宿主產生的固定清單，禁止傳入工單原文、帳密、登入狀態或任意指令。每組需要一份 [UI 票據](ui-batch.md) 及其環境、代理兩份回執，宿主不得代簽。

只有同意共用程序、無重新導向、無額外路由或環境設定、允許預開空白頁時才傳 shared。權限、登入、寫入、互動、樣式與截圖走原完整流程。需程序層隔離時省略 shared。不同範圍分開執行。宿主事先限制網路目的地，導覽後核對網址無法阻止重新導向。

```js
// groups 由已核准的清單產生。preparation 是每組獨立交付的票據。
const groups = approved.map(({preparation, url, tenant, isolationId, checks}) => ({
  preparation, url, tenant, isolationId, role:'anonymous', checks,
}));
const rows = await run.readGroups({
  groups, openBlank, verify, timeoutMs:120000, signal,
  shared:{name:controlName, viewport:{width:1280,height:720}},
});
```

- checks 沿用 readText 的 id、role、text。每組最多 128 項，每次最多 128 組。名稱、輪次與組別須可獨立追溯。
- openBlank(name) 建立符合[具名隔離規格](ui-strategy.md)的全新空白 Chrome，回傳 name、run、close。只允許本次保留、未使用的名稱。優先用已驗證版本的 openResidentSession。啟動失敗由工廠清理，關閉成功須等到執行端完成確認，錯誤應拋出。控制端與各組均不得有預載腳本或共享狀態。按控制端名稱與各組邏輯名稱登記對照。
- verify(groupId) 在操作前及取證回傳後獨立查驗宿主的服務版本、權限、目標及本輪邏輯工作階段，回傳 url、version、role、tenant、isolationId、session。不可直接照抄預期。末次核對時 Context 可能已經釋放，頁面網址由命令內逐項核對。
- 省略 shared 或只有一組時每組使用各自程序。核准共用時，首組領票後可同時啟動空白控制頁並等候回執。前案末段一併釋放 Context，可準備下一張空白頁。未領票、未取得雙回執或未核實權限不能導覽。每組自行建立新 Context，停用下載與 Service Worker，禁止保留 Cookie。
- 若首次建立或後組空白預建不支援，只有確認無殘留 Context 且控制端清理完成，才能將尚未執行的組別改用獨立程序。已執行的組別不重播。其他錯誤立即中止。
- 回傳 groupId、session、mode、observed。交付時把實際值與核准斷言逐項核對，保留原件。錯誤時 completed 僅包含已完成組，unconfirmed 是尚未完整確認的組別。即使清單為空，控制端清理失敗仍須判為阻塞。查 cause 保留原例外，不記錄原文到計時或公開報告。不可重送。

## 計時

僅末組查證完全獨立於瀏覽器時，可在 shared 內加上 `parallelFinalCheck:true`。末組 Context 確認釋放後，並行核實宿主與關閉控制端。兩者必須完成，任一失敗均阻塞。依賴瀏覽器、下載或尚待擷取畫面的查證不可開啟。一般自建的 openResidentSession 可另選 `singleSocket:true`，沿用該次關閉探測連線發送 stop，等候回執與工作端退出。未驗證版本不可用。兩項均不變更逾時。

browserStartMs 與 browserCloseMs 分別統計實體啟動與關閉。首組建立 Context 的探測、宿主查驗等成本仍計入整輪，最後一段 uiActionMs 含釋放與可能的空白預建。cliCalls 是宿主經此入口的啟動、命令和關閉呼叫數，不含工廠內部的額外備援。不得把分段時間直接相加。

agentReceiptMs 只在已核實環境回執且仍需等待代理回執時量到，未等待為 null。它不是排程器的 agentWaitMs。目錄事件只提早喚醒，漏通知或不支援時仍在原 100 毫秒輪詢上限內安排重查，收到事件後重讀身分及原件，依原逾時及中止規則處理。
