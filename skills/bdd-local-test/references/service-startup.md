# 服務管理者的本機環境準備

實測或派工前先完成[環境與資料庫確認](environment-confirmation.md)。範圍審核及環境確認通過後，依[服務與測資分工](service-data-preparation.md)派服務管理者。從受測 worktree 的 `.bdd/config.json` 取設定，優先用內建轉送、`createApi` 與已啟用的 `createDb`。能力不足才寫本輪腳本。[內建工具](test-kit.md)

## 選擇本輪啟動方式

只準備本批斷言或前置實際會用到的服務及其上游。例如純 API 查訂單，可沿用同版 API 並核對其資料目標；若前置要走畫面登入，才連同 UI、proxy 及瀏覽器一起準備。

| 工作區與入口 | 準備方式 |
| --- | --- |
| 一般單專案主 checkout | 沿用專案 localhost。需要瀏覽器操作或前置才準備[一般具名 Playwright CLI session](worktree-playwright.md)。 |
| 隔離工作區，全輪純 API | 依[隔離服務與 slot](worktree-loopback.md#服務與-slot)一次取得原埠對應。核對服務版本、真實身分與資料範圍。 |
| 隔離工作區，有 UI 操作或前置 | 以[本輪 CLI 準備回執](worktree-playwright.md#準備-playwright-cli-設定)取得 IP 與所有服務有效埠，各組共用該對應。UI 組以自己的具名 session [通過探測](playwright-session.md#啟動專用-cli-工作階段)後再導覽。 |

worktree 自動隔離，多專案主 checkout 加 `--isolate`。多組需要瀏覽器時[批次準備工作區](worktree-playwright.md#批次準備多個工作區)。從包含本輪異動的工作區建置，依有效埠啟動服務及設定 API／proxy／SSR。

## 交付就緒資訊

管理者核對實際監聽位址、程序歸屬、HTTP 回應與版本。有 UI 呼叫 API 時核對請求進入本輪 API。將原 URL、原埠與有效埠、占用判定、實際網址及版本證據記入報告，交測資與實測代理共用，有效埠留供清理。

同批就緒資訊可供多個情境使用。複測時由管理者比對候選、服務程序與設定，確認端點仍提供該版；未變可沿用現行服務及埠對應。重建、重啟、程序或路由改變後，更新受影響服務及其呼叫鏈的證據。帳號、DB 權限或版本證據有缺口時只阻塞相依情境。

`npm run build` 報占埠時查 `prebuild`、`build`、`postbuild` 與子程序。純建置可並行。dev server、preview 或 SSR 用本輪埠，能拆時先 build 再啟動。建置會呼叫 API 或將 URL 寫入產物時，建置程序也須設定本輪 API 目標。
