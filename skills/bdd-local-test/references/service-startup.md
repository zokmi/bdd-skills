# 共用服務

先[確認環境與資料庫](environment-confirmation.md)。範圍 PASS 後按首案分批備端點。單獨準備限明確授權服務。讀受測 worktree 的 `.bdd/config.json`，優先用[內建轉送、createApi、已啟用的 createDb](test-kit.md)。

## 選擇本輪啟動方式

本機匿名唯讀靜態前台可用[建置快取](build-host.md)。

無依賴免啟動。[自動](../../bdd-environment-prepare/references/start-service.md)依序共用、原生、Docker、Podman。指定不遞補。

依斷言與前置去重 UI、API 和上游。查端點、就緒紀錄或 slot。核對產物、設定、資料授權與路由，相符即可跨組、批次或 worktree 共用。SHA 不同須以產物雜湊或建置輸入（含依賴及未提交異動）證明相符。熱重載期間固定來源。派工與結果填實際版本及網址。

只改 UI 共用已驗 API。序測兩版待釋放再切自有實例。僅產物、設定或狀態衝突須並存才另開。借用由原 owner 維護。

容器 owner 依[設定驗證](../../bdd-docker-config/references/compose-bdd.md#啟動前檢查)核對有效參數。限本輪已驗且設定、環境、profile、路由未變才沿用。相容服務啟動中由原 owner 探測，勿重開。缺少或不相容才[補齊服務](service-launch.md)。隔離環境仍核對[工作區與 slot](worktree-loopback.md)。

## 交付就緒資訊

同輪端點、版本、程序、設定及路由未變可引已驗資源 ID、owner 和去敏證據。新啟、變動、複測或缺證據交原 owner [驗端點](service-readiness.md)。設定不證明就緒。
