# 重用表單與時序操作

重複登入、開頁、依 ID 搜尋與表單操作先用[專案設定](project-ui.md)，只為設定無法表達的操作編寫下列片段。

在核准的具名 session 完成身分、租戶、版本與[轉送](test-kit-ui.md)核對。沿用專案的 locator、業務條件與自有測資，勿將密碼、個資或權杖嵌入腳本。這些操作限授權的實測組使用，勿放入唯讀批次。優先沿用專案既有腳本，缺少才從 [ui-actions.mjs](../scripts/ui-actions.mjs) 匯入。

## 一般表單

以下為本輪私有目錄的 build.mjs。將匯入路徑換成技能檔案 URL。只包裝可信且不引用外部變數的函式。調整目標、業務鍵、成功與載入條件，先確認訊號不會殘留。重開須讀回同一筆資料。程式只接受單一請求命中，回應後仍須驗證畫面。

```js
import { writeFileSync } from 'node:fs';
import { buildUiSnippet } from '<skill>/scripts/ui-actions.mjs';

const source = buildUiSnippet(async (page, ui) => {
  const rows = [
    { locator: page.getByLabel('名稱'), value: '測試甲' },
    { locator: page.getByLabel('區別'), type: 'select', value: 'B' },
  ];
  return ui.saveAndReopen({
    rows, save: page.getByRole('button', { name: '儲存', exact: true }),
    match: r => r.method() === 'PUT' && new URL(r.url()).pathname === '/api/items/42',
    saved: page.getByText('儲存成功', { exact: true }),
    reopen: page.getByTestId('edit-42'),
    loaded: page.getByTestId('item-42-loaded'),
  });
});
writeFileSync('row.js', source, { flag: 'wx' });
```

```sh
node build.mjs
playwright-cli -s=<名稱> run-code --filename=row.js
```

自有 Node 程式可直接呼叫 `createUiActions(page)`。文字與原生單選欄位支援 `await ui.fill(rows)`、`await ui.verify(rows)`。填寫前先查原生選項是否唯一且可用。父子連動選項分段填寫，等子項載入再填。自訂下拉、格式轉換、需分段截圖時拆用上述方法與專案操作。重開欄位不同可另傳 expected。核對失敗只列欄位序號。

## 單筆真實回應延遲

若驗收要求先點第二筆再收到第一筆回應，在上述函式內改用下段。需同版 slot API 轉送。一般等待回應時省略 beforeRelease。match 須同步回傳布林值，依實際來源、方法、路徑及業務鍵縮小範圍。相同路徑不同資料時比對請求內容，勿輸出原文。

```js
const reply = await ui.clickAndWait(page.getByTestId('edit-42'),
  r => r.method() === 'GET' && new URL(r.url()).pathname === '/api/items/42',
  { beforeRelease: page.getByTestId('edit-43'), timeout: 8000 });
if (reply.status !== 200) throw Error('第一筆查詢失敗');
await page.getByTestId('item-43-loaded').waitFor({ timeout: 5000 });
return reply;
```

核對 request、held、clicked、response 順序與最終畫面，另依核准清單保留去敏的目標、命中次數、斷言及截圖。事件只描述單次呼叫，不代表整列通過。多筆同時延遲、跨頁或需延遲前端資源時另寫專案操作。失敗或逾時不自動重點，留證並按[代表列規則](ui-first-row.md)處理，寫入結果不明先查回。
