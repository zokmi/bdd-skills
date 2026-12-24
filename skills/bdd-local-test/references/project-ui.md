# 跨輪重用專案 UI 操作

每輪從受測 worktree 根目錄執行。路徑取自本輪核准頁面，範例值不可沿用。

```powershell
$bdd = '<技能目錄>/scripts/bdd.mjs'
```

## 首次登入、查詢與表單操作

先從受信任的同一應用、同一頁面操作擷取設定。已有固定 Playwright 腳本就先用 learn，原生表單要產生完整 search、form 契約時，優先在首次已核准的代表列[觀測實際操作](ui-observer.md)。已有同路徑設定時回報 matched，核對所需能力，缺欄位時保留原檔另行比對。若多個應用共用相同路徑，分開各自的測試根目錄或明確指定已核對檔案。

```powershell
node $bdd project-ui learn --page /orders --input "$run/login.js" --input "$run/orders.js"
```

learn 只讀靜態文字。依呼叫順序辨識 login 路徑、帳密與按鈕，搜尋欄和查詢、編輯、儲存等按鈕放在 locators，表單欄位優先依 name 命名。若無搜尋欄或靜態選單可用，補 --ready 指定穩定 CSS。限已審核、無機密、無動態選擇器的腳本，先排除註解、範例及無關流程，核對產出的定位器再執行。自訂元件按用途映射到專案既有操作函式。不得從定位名稱推測 API 或自動送出登入或寫入。

## 已有單頁版面量測腳本

先核對腳本來源、版本、網址、頁面定位、所有操作與本輪證據目錄。只對可信、循序、單頁唯讀的 Playwright 片段使用 prepare。若舊檔內含舊截圖路徑，先在本輪副本更換。不要執行未審查的附件或直接覆寫原件。

```powershell
node $bdd project-ui prepare --page /list --origin $origin --input "$run/list.input.js" --output "$run/list.js"
playwright-cli -s=$session run-code --filename="$run/list.js"
```

每列直接 prepare，免另跑 discover 或 init。首次從 `async (page) => { ... }` 內唯一獨立一行的 `await page.waitForSelector('main .row');` 擷取靜態 CSS，就緒條件沿用首筆可見定位方式，建立 tests/bdd-ui 下的最小設定。確認選擇器不含個資、測資或動態值，並能表示本項檢查所需狀態。後續依 --page 唯一命中時沿用。多份命中、設定無效或無法判讀時停止，改用下方明確設定流程。只產生片段，不執行輸入，不推測登入、請求或儲存操作。

執行時保留原有選擇器等待並核對頁面。直接呼叫 locator 的 scrollIntoViewIfNeeded 後，緊接的小於一秒正整數等待改等字體與兩次繪製。單一 evaluate 以 querySelector 設定 scrollLeft 為零、傳入位置或最右端時，改等實際位置。逾時即失敗。其他未辨識的操作及一秒以上等待照舊。若短等待本身是驗收條件、量測載入時序、並行操作或跨頁腳本，保留原腳本，不用 prepare。

## 其他專案操作

同組同頁只探索一次。已知操作與路徑時直接執行 verify 等命令，省略 discover。

```powershell
node $bdd project-ui discover --page /items
node $bdd project-ui verify --page /items --origin $origin --input "$run/row-1.json" --output "$run/row-1.js"
```

省略設定檔時，open、search、verify、save 自動比對 `tests/bdd-ui/*.json` 的 page.path。只有唯一命中才產生片段，仍須核對本版應用、身分、租戶、路由與成功條件。省略 --page 時整個目錄須只有一份設定。登入必須明確指定可信檔案。探索不登入、不提交表單，也不執行專案程式。

discover 只回狀態與命中檔名。matched 可沿用。missing 先查專案既有工具，沒有時使用[共用腳本](ui-actions.md)及[代表列](ui-first-row.md)，不強迫建立檔案。ambiguous 或 invalid 不猜測，核對後明確指定有效檔案。探索不跟隨連結，不讀其他工作樹、舊報告或測資。

## 首次建立

在專案既有測試來源目錄維護一頁一檔，預設探索目錄用 `tests/bdd-ui/`，其他位置直接指定檔案。範例中的目錄須已存在。可省略 login、search 或 form，form 依賴 search。僅保存可共用的相對路徑、選擇器、請求規則和欄位名稱。勿保存帳密、個資、測資、主機、角色狀態或上輪結果。依[版控規則](version-control.md)分離本輪輸出。

```powershell
$bdd = '<技能目錄>/scripts/bdd.mjs'
$profile = 'tests/bdd-ui/items.json'
node $bdd project-ui init $profile
# 依實際頁面調整設定後核對
node $bdd project-ui check $profile
```

對照[設定範例](../assets/examples/project-ui.json)。page.ready 選空清單時仍可見的元素。search.query 指 GET 參數或 POST 本文的頂層欄位。search.key 與 edit 位於每列內，主鍵文字須完全相符。form.loaded 必須在指定 ID 的資料載入後才可見，save 和 fields 相對於這個容器；saved 為本次成功後才出現的頁面訊號。form.path 必須含 `{id}`。若成功後變更主鍵、跳頁、使用自訂下拉或不同請求格式，改用[共用腳本](ui-actions.md)實作差異。

## 動態頁面與專案元件

page.required 可填登入或權限載入後才會顯示的必要欄位，page.busy 填可同時出現多個的載入遮罩。一般操作先等 ready、required 可見與全部遮罩消失，搜尋再等實際輸入欄。條件逾時先核對身分與畫面，不自行重新登入或重送。若「載入時可否操作」就是驗收目標，改用[時序操作](ui-actions.md)，不可等遮罩消失才開始計時。

自訂選單、彈窗等額外定位器可放在同一設定的頂層 locators，例如 `{"picker":"[data-test=picker]","dialog":"[role=dialog]"}`。名稱與文字由專案維護。以 `buildUiSnippet(async (page, ui, controls) => { /* 使用 controls.picker */ }, profile.locators)` 傳入，不要擷取工具原始碼、拼接腳本或將專案選擇器寫進插件。

## 每輪登入

依[登入規則](authentication.md)確認本輪授權、環境、資料庫、具名 session 與轉送。只用已審閱的可信設定。已驗明登入狀態可跳過登入。若使用 [Windows 測試帳密](test-account.md)，先停用登入記錄與跟蹤，確認登入網址與三個選擇器。下例參數須替換成本輪已核實的值。

```powershell
$origin = 'http://localhost:3000'
playwright-cli -s=g1 goto "$origin/login"
node $bdd project-ui login $profile --origin $origin --session g1 --environment local-test/test-db --tenant tenant-a --role editor --account primary
```

login 立即執行一次。submitted 只表示送出，需在同一 session 核對帳號、角色、租戶。登入本身為驗收目標時遵守指定初態與手段。身分不符或頁面異常先停止，勿自動重送。

## 每列執行

僅使用本輪核准的非敏感測試代碼與合成資料。私有輸入與產生的 JS 都含本輪值，勿提交或作為證據。指定本輪私有目錄內未使用的輸出檔名，產生失敗不得執行舊檔。origin 填已確認的瀏覽器來源，不含路徑。不同 API 來源另給 `--api-origin`，填轉送前的請求來源。

| 操作 | 輸入 JSON | 產生的腳本行為 |
| --- | --- | --- |
| open | 不傳 input | 從同來源開頁並確認就緒 |
| search | `{"id":"42"}` | 開頁、查詢並確認唯一主鍵列 |
| verify | `{"id":"42","values":{"title":"測試甲"}}` | 搜尋、開啟並核對指定欄位 |
| save | `{"id":"42","values":{"title":"測試乙","area":"B"}}` | 搜尋、填寫、儲存一次、重開核對 |

一次選擇符合驗收的操作即可。從乾淨清單開始，避免先跑 search 再重複查詢。下例只核對，不儲存。

```powershell
node $bdd project-ui verify $profile --origin $origin --input "$run/row-1.json" --output "$run/row-1.js"
if ($LASTEXITCODE -eq 0) { playwright-cli -s=g1 run-code --filename="$run/row-1.js" }
```

save 限已授權的自有測資，依[寫入登記](run-write.md)處理相依與結果不明。這些片段用於成功路徑，搜尋命中不證明清單已依條件完整更新。逐列另核對業務斷言與截圖。需要中途留證、負例或特殊時序時拆用原操作。只重用設定與方法，每輪重新建立輸入、執行與留證。
