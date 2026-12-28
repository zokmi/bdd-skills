# UI 樣式驗收

有設計基準時先跑[區域比對與覆蓋檢查](design-check.md)，單點量測補驗特定規格。

從工單、缺陷重現步驟、設計稿及核准規格找出外觀承諾。即使沒有設計稿或標籤，只要涉及字體、邊框、顏色、間距、對齊、遮擋、裁切或不同狀態與螢幕下的排版，就按承諾逐項驗收。純文案變更免加樣式斷言。

## 撰寫與審核

在 `@UI流程 @UI` 加輔助標籤 `@樣式驗證`，依[情境標籤](feature-guide.md#情境標籤)保留編號與等級。寫清楚規格來源、元素、視窗尺寸、狀態及可核對的預期。缺依據列待確認，禁止用受測頁面或目前 CSS 推定正確答案。只驗文字、漏掉指定屬性或只寫「樣式正確」列必修。

以下片段的數值只示範如何引用規格。

```gherkin
# 依據 UI-01 報名頁桌面版
@RG-01 @P2 @UI流程 @UI @樣式驗證
場景：報名按鈕的正常狀態
  假設 使用者符合報名資格
  當 使用者以 1440 × 900 CSS px 開啟報名頁
  那麼 顯示可操作的「立即報名」按鈕
  而且 按鈕的上邊框為 1px 實線
  而且 按鈕字級為 16px，左內距為 16px
  而且 按鈕左緣與左側取消按鈕右緣相距 12px
```

## 實測與採證

1. 在核准清單逐項列出斷言。實際切換指定視窗及狀態，例如焦點、滑鼠移入或停用。確認元素唯一、可見、字型載入和版面穩定後量測。
2. 用 `getComputedStyle()` 讀取各側邊框寬度、線型、色值、字級或內距。元素距離與對齊用 `getBoundingClientRect()` 比較相應邊緣。只套用規格允許的誤差。另依需要目視核對遮擋或陰影，依[遮罩規範](screenshot-masking.md)保存核准圖片。
3. REPORT 按情境及規格 ID 記錄版本、視窗、狀態、目標、屬性、預期、實測、判定及證據位置。文字、class 名稱、原始 CSS 或單張截圖均無法替代數值量測。
4. 任一必要值不符即失敗，另列缺測項。僅補情境列未執行，無法量測列阻塞。缺證據不得認列通過或沿用，須補測。報告宣稱通過但確認缺證據時，報告審核列 FAIL。

## 在具名 Playwright CLI 工作階段量測

先以 `resize 1440 900` 設定視窗，完成操作及文字驗證。從本技能目錄執行下列 Node ESM 範例，將標準輸出以 UTF-8 存為本輪的 `style.js`。選擇器須換成當前畫面的唯一元素。

```js
import { measureStyles, assessStyles } from './scripts/lib/ui-style-assertions.mjs';
const input = {
  selector: '#register',
  rules: [
    { property: 'border-top-width', expected: '1px' },
    { property: 'border-top-style', expected: 'solid' },
    { property: 'font-size', expected: '16px' },
    { property: 'padding-left', expected: '16px' },
    { property: 'gap-x', from: '#cancel', expected: '12px' },
  ],
};
console.log(`async page => {
  const input = ${JSON.stringify(input)};
  const values = await page.evaluate(${measureStyles}, input);
  const viewport = await page.evaluate(() => [innerWidth, innerHeight]);
  return { viewport, selector: input.selector,
    ...(${assessStyles})(input.rules, values) };
}`);
```

執行 `playwright-cli -s=<本輪名稱> run-code --filename=<本輪目錄>/style.js`，逐列核對回傳的 `checks` 與實際視窗。命令成功只表示已執行。僅 `status=PASS` 且條件及覆蓋相符才採認，`INCOMPLETE` 須補測。工具錯誤或視窗不符也須重測。

`gap-x` 為目標左緣減參考右緣，`gap-y` 為目標上緣減參考下緣。其餘用 CSS 屬性名稱與計算後的字串，支援不透明三或六位 HEX 與 RGB 比對。規格允許時才加數字欄位 `tolerance`（CSS px）。插件維護者可將 `BDD_STYLE_PLAYWRIGHT` 設為本機 Playwright 的 `index.mjs` 檔案 URL，執行 `node --test tests/ui-style-assertions.test.mjs` 連同 Chrome 回歸測試。
