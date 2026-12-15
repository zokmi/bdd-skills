# Playwright 私有登入狀態

## 選取及載入

Windows 使用 `%LOCALAPPDATA%/bdd-skills/auth/<識別鍵>.bddstate`。請在受測 checkout 執行，工具會依 Git common directory、前端 origin、API 基底 URL、環境與資料庫、租戶、角色及帳號別名選取快取。使用本輪有效埠與完整 API 基底 URL。無法確認範圍時只沿用本輪 session。主機或有效埠改變應重新登入。

不同 worktree 各自匯入。並行共用帳號須確認不會互踢或共用可變伺服器狀態。瀏覽器主機及載入端須能存取該私有檔。

以下範例使用乾淨的本機具名 session，登入期間關閉 trace、HAR、錄影和 debug。需要支援 `browserContext.setStorageState` 的 Playwright。CLI 不在 PATH 時，save 和 load 加上 `--cli-path <playwright-cli.js 絕對路徑>`。

```powershell
$bddTool = '<skill 目錄>/scripts/bdd.mjs'
$scope = @('--url','http://localhost:3000','--api','http://localhost:5000/api/',
  '--environment','local-test/test-db','--tenant','tenant-a','--role','editor','--account','primary')
node $bddTool auth-state load @scope --session bdd-ui
```

隔離工作區用 `$file = (node $bddTool auth-state path @scope | ConvertFrom-Json).file` 查詢預期路徑。確認檔案存在才將 `--storage-state "$file"` 交給 `prepare-worktree-cli`，由 `cli-session` 在路由探測通過後載入。若快取不存在、失效或載入失敗，重新開啟乾淨 session 並完成必要探測與登入。

載入後[核對帳號、角色及租戶](authentication.md#決定起始狀態)。

## 保存已驗證狀態

身分核對後由本組管理者執行 `node $bddTool auth-state save @scope --session bdd-ui`。工具在記憶體取得 cookies 和 origins，用 AES-256-GCM 加密並以 Windows DPAPI CurrentUser 保護金鑰，再原子替換快取。平行組不可覆寫彼此的檔案。依賴 sessionStorage、非 Windows 或無法序列化時，用同輪 session 或專案登入流程。狀態檔及 token 不得進入 repo、BDD 證據、封存或附件。

## 到期及舊檔

保存後 24 小時到期，讀取不續期。載入時刪除已驗證且過期的快取。執行 `node $bddTool auth-state prune` 可清理目前使用者所有專案的過期快取，結果列出 removed 和 skipped 數量。忙碌、損毀或無法解密的檔案會保留。清理不會撤銷伺服器 session，也不會關閉已開啟的瀏覽器。伺服器可提早使登入失效。

原有明文 JSON 不會自動遷移或刪除。請重新登入並保存，確認成功後另行處理舊檔。明確指定給隔離流程的專案 JSON 仍沿用舊載入方式，不受加密及清理保護。同一 Windows 使用者權限下的程式仍可能解密快取。
