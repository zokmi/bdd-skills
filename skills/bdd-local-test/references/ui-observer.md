# 從代表列建立完整設定

適用於既有 Playwright 測試。先核對環境、授權、帳號範圍與本輪自有 ID。只在原本已安排的操作旁加入觀測，勿為擷取設定另外登入、建立或儲存資料。使用不同工作階段時分開建立觀測器。

```js
import { createUiObserver } from '<skill>/scripts/ui-observer.mjs';
import { publishUiProfile } from '<skill>/scripts/lib/project-ui.mjs';

const observer = createUiObserver(page, { origin, apiOrigin, id });
try {
  // 在登入頁已就緒時呼叫，已登入可省略。
  await observer.login();
  // 原本的登入、搜尋與核對結果動作，取得本列搜尋的 Playwright Response。
  await observer.search(searchResponse);
  // 原本的編輯動作完成並確認載入同一筆 ID。
  await observer.editor();
  // 原本的儲存成功且 UI 及業務結果核實。
  await observer.saved(saveResponse);
  const result = await publishUiProfile(observer.profile());
} finally {
  observer.dispose();
}
```

只需搜尋時略過 editor 與 saved。登入用單一原生帳號、密碼與送出控制項。搜尋要有唯一對應本列 ID 的輸入框、GET 或 POST 頂層條件、表格主鍵與編輯鈕。編輯容器以 data-id 綁定同一筆，欄位用穩定 name 或 id。儲存需要本次編輯後的成功回應、路徑中唯一的 ID 段及由隱藏轉可見的成功訊號。欄位命名、支援的選擇器與實例見[原生操作實測](../tests/project-ui-live.mjs)。

只在可信任的同一頁面執行。呼叫端須確認回應由指定操作觸發，HTTP 成功仍須另核對業務結果。遇到多重命中、權限未就緒、跨頁、非標準請求或缺少穩定定位時，保留證據並改用[專案操作](project-ui.md)的 locators。失敗不可重送。只保存核對過的靜態名稱與路徑，不保存輸入值、憑證或原始回應。
