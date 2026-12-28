# 截圖保留與遮罩

## 保留哪些截圖

依核准清單暫存驗證截圖，登記本輪路徑及最終 SHA-256，同一張圖可由多個斷言共用。只為即時判讀而擷取的截圖放在本輪暫存位置，含個資時先遮罩再查看，判讀後立即刪除。issue 驗收明確需要的遮罩截圖才上傳 Redmine，回讀附件並將連結記入報告。issue 更新完成且已刊登回覆審核 PASS 後，依[本機截圖清理](closeout-cleanup.md)刪除該階段所有驗證截圖，含未上傳者。只留非圖片紀錄，不封存。

## 遮罩設定

以下範例在受測 worktree 的 `.bdd/config.json` 指定需遮蓋的元素與座標。

```json
{
  "mask": {
    "required": true,
    "selectors": [".header-avatar", ".user-name", "[data-pii]"],
    "rects": [
      { "name": "header-avatar", "glob": "*_SB-10_*.png", "rect": [1220, 0, 1440, 80], "color": "#FFFFFF" }
    ]
  }
}
```

`selectors` 填實際需遮蓋的 CSS 選擇器。`rects` 供 Windows 補救既有圖片，座標依序為左、上、右、下，單位是像素。`required` 預設為 `true`，缺少有效登記的圖片會被拒絕封存。

## 截圖時遮罩

建立本輪 `evidence/`，從受測 worktree 使用實際操作畫面的具名 Playwright CLI session。隔離測試先完成[路由探測](playwright-session.md#啟動專用-cli-工作階段)。

```sh
node "<skill 目錄>/scripts/bdd.mjs" cli-screenshot --session "<本輪 session 名稱>" --filename ".bdd/123-結帳/evidence/R2_IC-05_結帳結果.png" --target "#checkout-result"
```

一般取證允許互斥選擇器，至少一項須可見。頂層逗號分項核對，含原先零筆的項目。先固定遮罩節點，再捲動定位目標並量測。節點更換、重排，或截圖前後視窗捲動量、遮罩位置或尺寸改變時，清除暫存、不發布、不重拍。瞬時變化及手動截圖仍須人工複查。設計比對另依[設計指引](design-check.md)要求每項唯一可見。

`--target` 截取指定區塊，省略時截取 viewport，也可用 `--full-page` 截取整頁。預設使用 CSS 像素，`--scale device` 可保存裝置解析度。CLI 不在 PATH 時，用 `--cli-path "<playwright-cli.js 絕對路徑>"` 指定。證據使用新的 PNG 或 WebP 檔名，需要座標補遮罩時使用 PNG。

個別頁面缺少適用的共用 selector 時，在同一 session 用 `run-code` 於截圖當下遮蓋該頁所有個資欄位。以下選擇器與輸出路徑須換成本輪實值，Windows 路徑使用 `/`。

```sh
playwright-cli -s="<本輪 session 名稱>" run-code "async page => {
  const fields = page.locator('.account-email:visible, .contact-phone:visible');
  if (await fields.count() === 0) throw Error('找不到可見的遮罩欄位');
  await page.screenshot({ path: '<本輪 evidence 絕對路徑>/R2_IC-05_結帳結果.png', mask: [fields], maskColor: '#000' });
}"
```

## 登記與核對

1. 逐張確認帳號名稱、頭像、Email、電話等均已遮蓋，再登記 `--method css`。`masking.json` 記錄當下的 SHA-256，檔案變動後須重新核對。同一批圖片可共用一次登記，但須使用相同方式，且 `--pattern` 只涵蓋該批檔名，例如 `'OR-07_R2_*'`。將回傳的 `marked` 清單與本批檔名核對。

   ```sh
   node "<skill 目錄>/scripts/bdd.mjs" mask-evidence --dir <輸出資料夾> --mark --pattern 'R2_*' --method css
   ```

2. 整張畫面確認沒有個資時，可用 `playwright-cli -s=<名稱> screenshot --filename="<本輪證據絕對路徑>.png"` 另存新檔，登記時使用 `--method exempt --note '<理由>'`。同批豁免的理由須適用於每張圖片。有疑慮時按含個資處理。
3. Windows 上若已有未遮罩的截圖，使用 `mask.rects` 塗色並自動登記。

   ```sh
   node "<skill 目錄>/scripts/bdd.mjs" mask-evidence --dir <輸出資料夾> --apply
   ```

   重跑同一批規則時，可加 `--brief`。仍逐檔核對原圖雜湊，`applied` 保留本次實際套用的完整路徑；已登記且內容相同的命中圖片只回傳 `skippedAlreadyMaskedCount`。要列出這些圖片的路徑時使用原命令。

4. 分批處理時，`--apply` 和 `--status` 可用同一個 `--pattern` 限定目標，回執的計數只含符合的圖片。矩形遮罩限單幀圖片，多幀證據請在擷取時遮罩。上傳前用 `mask-evidence --dir <輸出資料夾> --status --brief` 核對全部圖片。依 `problems` 處理未登記（`unmasked`）或已變更（`stale`）的項目。`--status` 可查逐張結果。

保存後依[本輪截圖驗證審核](screenshot-review.md)核對可讀性、受測版本與預期結果；報告保留本輪結論。
