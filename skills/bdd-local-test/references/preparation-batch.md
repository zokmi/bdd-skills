# 同輪準備與交接

在可信 Node.js 宿主的 [runDaily](run-profile.md) 操作內選用。先按核准計畫確認環境、實際服務版本、資料庫、角色與讀寫權。任何項目尚未就緒時分批處理。不可為湊批延遲已就緒項目或略過原件與個案證據。

## 建置與服務

`createBuildHost` 的 `host.runReady({revision, recipe, isolationId}, checks)` 接受同一來源、安裝、建置參數與隔離槽的 1 到 16 個獨立回呼。僅用於可並行、無登入、無副作用的靜態前台查驗。每個回呼接收與 host.run 相同的凍結回執，須核實實際回應、版本及自己的預期值。各自完成後依輸入順序交付。每批前後重新驗證來源、產物、端點與新挑戰值，來源變更時重建。發現漂移即阻塞，失敗時等候各項結束再釋放。宿主結束仍須在 finally 等候 host.close()。

## 穩定前置測資

限本輪唯一測資負責者，使用同一實際登入與經授權的專案 API。不得合併可變狀態、情境交易、權限差異或逐案隔離資料。多個程序或不同的 runDaily 不共用防重送紀錄，仍須依專案流程取得唯一寫入權。

```js
const rows = await run.fixtures({ project, scope, requests, authenticate, readMany, createOne });
const tickets = await run.handoffs(batchFile);
```

- scope 包含 environment、databaseTarget、url、api、tenant、role、account、dataScope。authenticate() 每次重新核實以上欄位，另回傳實際 subject、authorized 與撤權狀態。只傳測試代號，不傳帳密、個資、原始回應或權杖。
- requests 為 1 到 128 筆，每筆只含 type、resourceId、alias、owner、requiredState。前三欄相同才去重，歸屬或條件相衝即中止。
- readMany(items) 查回每個鍵的 type、resourceId、alias、owner、tenant、target、role、subject、authorized 與 evidence。target 為資料庫識別。查有資料回傳 status 為 found、id、visible 為真與實際 state。經授權完整查證確實不存在才回傳 status 為 missing，省略 id、visible、state。拒絕、漏回、重複或無法判定均須阻塞。id 與 evidence 限 1 到 96 字元短代碼，英數或底線開頭，其餘可含點及連字號。
- 預設唯讀。確認可寫，scope 與當前登入均明示 writeAuthorized 且登入者具 fixtureOwner 時，才依序呼叫 createOne(item, missingEvidence)。專案回呼負責依既有規範標記待寫、執行授權 API、留存原件及核銷，回傳 id 與 evidence。不得以查無資料取代寫入授權。應使用專案的唯一鍵或條件新增，遇衝突中止。
- 補建後重查全批。依需求順序交付 item、id、evidence，新增另附 created、missingEvidence、creationEvidence。同鍵別名重複只盤點一次。提交不明即停止寫入，嘗試查回已送出的鍵，核對錯誤的 attempted 與 checked 並按原流程追蹤，禁止自行重送或當成可清理的新增資料。撤權後不可查回。查補結果只供準備，逐案驗收、最終盤點與清理照常執行。

補建回傳的 ID 若與本批同類資源的既有或先前新增資料重複，立即停止寫入並查回已送出項目。不得以不同別名重複認領同一筆資料。

## 代理交接

run.handoffs 使用[批次交接](handoff-batch.md)同一份原件與檢查，只建立本輪獨立票據。handoffMs 僅涵蓋宿主建票。依原派工流程核實各組版本、送出與接收標記，純工程組可交給 [scheduleEngineering](engineering-scheduler.md)。預檢限同批共用計畫讀取，實際派送與執行仍各自核對，任何錯誤不得重送。
