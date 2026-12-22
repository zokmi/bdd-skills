# 本機加密測資記憶

每個專案自行決定是否啟用，預設關閉。沿用專案登入、[本機帳密](test-account.md)、[瀏覽器狀態](authentication-state.md)、SSO 及 MFA。專案負責授權與即時查回，沒有第二套帳號。僅在已核准的測試環境與資料範圍內使用。純規劃、等候授權或保留待決時不得為了填快取去查詢或建資料。

## 接入專案查補工具

由受信任的專案工具匯入[測資記憶介面](../scripts/lib/fixture-memory.mjs)，在登入後建立。先按[環境確認](environment-confirmation.md)從本輪派工及實際服務取得 repo、前端 url、api、environment、databaseTarget、tenant、role、account 帳號別名與 dataScope 陣列。資料範圍用派工的資源 ID，未啟用時不需要提供這些資料。只用已核實的測試代號，不放帳密、連線字串、權杖、個資或正式帳號。

```js
const memory = fixtureMemory({
  ...verifiedScope, enabled: policy.fixtureMemory === true, ttlMs: policy.ttlMs,
  session: currentProjectSession, read: readAuthorizedFixture,
});
const { status } = await memory.reuse(request, useInCurrentPreparation);
```

- session 在專案既有登入狀態中取當前 account、穩定的 subject、tenant、role、本輪獲准的 dataScope 與 authorized 布林值。帳號別名和使用者主體各自核對。授權來自本輪確認的服務端身分、權限與派工，不讀舊快取或採信使用者提供的旗標。
- request 含 type、測試 alias、resourceId、已知 owner、requiredState。狀態使用可穩定比較的短代號，涵蓋本輪必要前置，例如具體排程的標準化結果。資源需在 dataScope 內。僅允許擁有者已確定、專案核准的穩定主檔。
- read 只接收 type、resourceId、id，使用當前專案連線和權限唯讀查回。回傳服務端或受信連線核實的 id、type、resourceId、target（實際資料庫）、owner、tenant、role、subject、visible、authorized、state。核對實體、可見性與本輪狀態。不可複製傳入值充當查回，禁止寫入或在這裡預先建立正式要測的預約。
- reuse 完整符合才把 id 交給同程序受控備料回呼。該回呼只使用本輪已授權的操作，不寫日誌、不向模型傳遞 ID，不在持有鎖時再次操作索引。回傳值一律丟棄。operation-failed 表示回呼發生例外，先查回原操作，勿自行重送。未命中、失效、忙碌或保護不可用時依[測資查補](fixture-lookup.md)處理，不能推定產品資料不存在。讀取不延長期限，跨輪命中不算實測或 Proven。
- 完成[保留決定](fixture-retention.md)後，唯一 owner 用 `await memory.remember({ ...request, ...retained })` 自動保存。retained 取本輪盤點的 id、tenant、target（與 databaseTarget 相同）、origin（created 或 existing）、state（ready）、decision（keep）及專案明確核准的 reusable（true）。僅在再次查回符合時保存。未保留、借用、回滾、撤回、狀態不明或已刪除，依原歸屬呼叫 `await memory.invalidate(request)`，確認失效。決策衝突、刪除失敗或仍有人使用時先停止沿用，保留原盤點。
- `await memory.forget()` 忘記同專案、同環境、同登入者與資料範圍的整個分區。只操作本機索引。無法完成清除時，先停用並交回 owner，不能宣稱已清除。

## 管理與限制

在目標 Git 工作樹執行。CLI 只接受管理動作，不接受測資輸入或解密匯出。

```sh
node "<skill 目錄>/scripts/bdd.mjs" fixture-memory status
node "<skill 目錄>/scripts/bdd.mjs" fixture-memory prune
node "<skill 目錄>/scripts/bdd.mjs" fixture-memory forget-project
```

status 只報索引分區數，不保證資料有效。prune 僅清理驗證過的到期項目。forget-project 依使用者明確要求移除目前專案所有分區，包含共用 Git 目錄的 worktree。命令不連產品、不清資料庫。busy、partial、unavailable 皆須查明原因。鎖檔不可因超時自行刪除。

Windows 使用者私有目錄位於 `%LOCALAPPDATA%/bdd-skills-fixtures-v1`，設為本人專用 ACL。依 Git common directory、前端 origin、完整 API 基底、環境、DB、租戶、角色、帳號別名、實際主體及 dataScope 分區。網址須使用 HTTPS 或本機回圈 HTTP。每次寫入新 AES-256-GCM 金鑰，用 [DPAPI CurrentUser](https://learn.microsoft.com/en-us/dotnet/api/system.security.cryptography.dataprotectionscope) 保護，分開登入狀態與測資用途。索引只保存定位摘要、必要 ID、歸屬與預期狀態摘要、來源及查證與到期時間。ttlMs 上限 86400000 毫秒，預設 24 小時。

同一 Windows 使用者下的工具和專案介面仍須受信任。無法確認保護、權限或登入範圍時不持久化，回原當輪準備流程。不得複製快取、金鑰、解密值或原始回應至 Git、對話、日誌、報告、附件及封存。只交付脫敏狀態，正式證據依本輪實測另外取得。
