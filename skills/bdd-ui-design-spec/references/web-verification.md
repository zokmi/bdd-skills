# 以 Playwright CLI 核對設計

用具名 Microsoft Playwright CLI session 開啟候選頁。一般 checkout 依[工作階段準備](../../bdd-local-test/references/worktree-playwright.md)，隔離工作區先做[路由探測](../../bdd-local-test/references/playwright-session.md#啟動專用-cli-工作階段)。記候選版本或工作樹狀態、路由、主題、角色及測資。

- **寬度**　`resize <寬> <高>` 後讀 `window.innerWidth`／`innerHeight`（CSS px）。稿件明定斷點時，在切換兩側各取一個可區分規則的寬度，例如「小於 768」驗 767 與 768。只有手機與桌面畫稿時，各驗提供的寬度。匯出圖量尺寸前核對倍率。
- **同一狀態**　先等該狀態的可見標記，字型影響尺寸時再等載入。用 `snapshot`／locator 核對文字；同畫面、viewport 與狀態的 bounding box 或 computed style 可在一次 `run-code` 讀取，依 ID 回實值及單位。切換狀態後另取觀察。
- **狀態轉換**　依[實際操作指引](../../bdd-local-test/references/local-execution.md)在同一 session 依最新快照操作。要驗短暫狀態時，在觸發前備好對該狀態的觀察，讓同一次送出涵蓋處理中與終態。漏看時保留待驗；須重跑涉及寫入的操作，先取得可重設的已授權測資。
- **沿用證據**　同輪 BDD 已在相同版本、角色、viewport、資料與設計條件完成相同操作時，將原始觀察連到 Feature 與規格 ID，只補尚缺的斷言。共用元件出現在不同畫面時，保留各適用畫面的觀察，再判該 ID 的覆蓋。
