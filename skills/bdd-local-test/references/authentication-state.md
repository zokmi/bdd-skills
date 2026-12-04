# Playwright 私有登入狀態

## 選取及載入

先用專案指定的 Playwright storage state。Windows 未指定位置時用 `%LOCALAPPDATA%/bdd-skills/auth/<識別鍵>.json`。識別鍵取下列固定順序的 UTF-8 JSON 陣列 SHA-256：Git common directory 的絕對路徑、前端有效 origin、API 有效基底 URL、已確認的環境及資料庫目標、租戶、角色、測試帳號別名。無法明確對應各欄時只沿用本輪 session。主機或有效埠改變應重新登入，保留原快取的 origin 與 cookie。

不同 worktree 各自匯入。並行共用帳號須確認不會互踢或共用可變伺服器狀態。瀏覽器主機及載入端須能存取該私有檔。

- 一般 session 用 `playwright-cli -s=<名稱> state-load "<私有狀態檔>"`。
- 隔離工作區可將 `--storage-state <私有狀態檔>` 交給 `prepare-worktree-cli`，由 `cli-session` 在路由探測通過後載入。

載入後[核對帳號、角色及租戶](authentication.md#決定起始狀態)。

## 保存已驗證狀態

以 `playwright-cli -s=<名稱> state-save "<私有暫存檔>"` 寫入使用者私有目錄的唯一暫存檔，再由本組管理者原子替換自己的快取。平行組不可覆寫彼此的檔案。依賴 sessionStorage 或無法序列化時，用同輪 session 或專案登入流程。狀態檔及 token 不得進入 repo、BDD 證據、封存或附件。
