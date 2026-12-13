# BDD 的 Compose 埠與上游

**參數在哪裡生效**　啟動 shell 的同名變數優先於 `--env-file`。範例明明有值卻回報必填參數為空時，檢查目前程序是否已設定空字串，在測試子程序中清除該變數再驗。應用要在容器內讀到的變數，須由映像或服務的 `environment`／`env_file` 提供。敏感值只驗來源與是否提供。[Compose 變數插值](https://docs.docker.com/compose/how-tos/environment-variables/variable-interpolation/)

**從哪裡呼叫**　宿主上的 Playwright CLI 與 API 用戶端使用對外發布的 URL。服務內部監聽可由容器網路到達的位址；同一 Compose 網路中的 proxy／SSR 使用服務名稱與容器埠。借用既有 API 時，依呼叫端所在位置選擇可達的既有端點，並核對 TLS、Origin 與實際目標。容器中的 `localhost` 指容器自身；瀏覽器無法用 Compose 的內部服務名解析上游。

**工作樹隔離**　從本輪 [slot 或工作樹 manifest](../../bdd-local-test/references/worktree-loopback.md) 取得宿主 IP 與有效埠。寫可共用的設定時用參數承接，以專案名稱區分需要獨立啟動的實例。以下範例假設 API 在容器內監聽 8080。

```yaml
ports:
  - "${BDD_BIND_IP:?set BDD_BIND_IP}:${BDD_API_PORT:?set BDD_API_PORT}:8080"
```

變數由本輪啟動端提供。一般單 checkout 按專案的 localhost 設定。只在覆寫檔新增 loopback 映射，可能仍會保留原本對所有介面發布的埠。需要完整替換時，可在支援的 Compose 版本用 `ports: !override`，並同時驗證基礎設定與合併設定。[Compose 合併規則](https://docs.docker.com/reference/compose-file/merge/)

**依賴與資料**　共用 DB 或 API 已在外部運行時，設定其既有連線來源。Compose 自行管理的依賴需要就緒才可用時，以有效的 `healthcheck` 配合 `depends_on.condition: service_healthy`。評估專案名稱變更是否會讓既有具名資料卷改指新的空卷；保留原資料與來源。兩個工作樹需要不同 UI 時，仍可借用同一相容 API。[共用條件](../../bdd-local-test/references/service-startup.md) · [Compose 就緒條件](https://docs.docker.com/compose/how-tos/startup-order/)

**核對有效設定**　針對容器埠和宿主埠不同、兩份覆寫檔或兩個工作樹，分別核對最終綁定、服務內部上游與資料卷。交付時省略展開後的私密值。實際啟動時由服務負責者記 Compose project、service、容器 ID、版本與借用狀態。收尾僅處理本輪擁有且已釋放的容器；宿主的 Docker 轉送程序與共用資料卷保留。[Compose 設定檢查](https://docs.docker.com/reference/cli/docker/compose/config/) · [服務釋放條件](../../bdd-local-test/references/service-stop.md)


## 啟動前檢查

在受測專案根目錄依實際順序帶入所有 `-f`、`--profile`、`--env-file`、`-p` 及 `--project-directory` 選項。同設定的服務合併執行下列工具，成功時免另跑 `config --quiet`。只驗語法或需定位解析錯誤才用 `--quiet`。

```sh
node "<bdd-docker-config 目錄>/scripts/check-compose.mjs" -f compose.yaml -f compose.bdd.yaml --env-file .env.bdd --service portal --publish 127.0.0.19:15200:8080 --upstream API_ORIGIN=http://catalog-shared-api:5000
```

`--publish` 用本輪 loopback IP、有效宿主埠與容器埠，含多個 TCP 映射時逐一列出。無發布埠的內部服務改用 `--internal`。工具只呼叫 `docker compose config --format json`，獨立版可指定可信的 `--compose-bin` 執行檔。成功只印服務與對應埠。退出碼 2 時排除解析、服務、額外綁定或不支援的網路模式等問題後再驗。

已知上游由容器環境變數提供時，用 `--upstream` 逐項核對非敏感網址，勿帶密碼、查詢字串或 token。另在本機核對其他上游、volume、秘密來源、建置入口與健康檢查。預設 profile 未載入的服務不會出現在結果內，另驗會用到的 profile。保留檔案順序、profile、檢查結論與脫敏後的端點，禁止貼出插值後的完整 JSON。容器啟動後仍須核對實際路由與版本。

相同設定的多個服務可在同一命令依序指定，例如 `--service portal --publish 127.0.0.19:15200:8080 --service api --internal`。每組從 `--service` 開始。只解析一次，按指定順序回傳陣列。任一組失敗時整批不輸出回執。

啟動前加 `--dependencies`，回傳 `services` 與依有效 `depends_on`、`links`、`volumes_from` 與 `network_mode`／`ipc`／`pid` 的 `service:` 引用遞迴找到的額外服務名稱 `additional`。核對這些服務是否已共用，再決定啟動範圍。清單不代表實際啟動或就緒，外部容器及專案外依賴另行核對。

需要沿用具名資料卷時，在該服務加 `--volume orders-data=/var/lib/postgresql/data`。等號左側填已核實的實際卷名，右側填容器掛載路徑。即使 Compose 別名不變，也要比對專案名稱變更後的有效卷名。此檢查不查引擎，啟動前仍須核實既有卷存在與歸屬；bind mount 另核實宿主路徑。

`--dependencies` 也檢查額外服務會發布的埠。主機網路、未限定 loopback 的發布或重複的 IP 與 TCP 埠須先處理。僅限容器內部開放的埠不算宿主衝突。

多工作樹可用 `--expect-project bdd-a` 比對實際解析的專案名稱，不覆寫 Compose 選擇。需要指定映像時在對應服務加 `--image postgres:16`，逐字比對合併後的 image。執行中映像 ID 和實際版本仍須另驗。

使用 `--dependencies` 或 `--startup-order` 時逐條核對等待條件。若要求 `service_healthy` 卻明確停用或寫錯健康檢查，先修正再啟動。未設定可能沿用映像，仍須確認執行中的就緒狀態。

本機啟動須至少一個副本。多副本共用固定主機埠或容器名、相依服務在隔離或借用網路上發布埠時，先調整服務配置。

需要規劃首案啟動時用 `--startup-order`，包含相依檢查，另列 `startupOrder`。各層可並行，共用服務只列一次。依實際就緒或完成條件放行下游，保留 Compose 自身排程，不逐層重啟。循環相依會停止輸出。

掛載既有測資時，唯讀來源用 `--volume-ro NAME=/path`，需要寫入的測試庫用 `--volume-rw NAME=/path`。兩者同時驗證實體卷名、容器路徑與掛載模式；只核對身分可沿用 `--volume`。

指定服務間會核對固定容器名，開啟相依檢查時也涵蓋間接相依。若與其他專案的執行中容器撞名，仍需另查引擎。

需逐服務判斷何時放行時加 `--wait-conditions`，依 `waitConditions` 核對已啟動、健康或成功結束及是否可選。未啟用的可選服務略過。服務已啟動仍須核對業務端點。

確認本輪同版實例與所有必要健康條件後，可在 `--startup-order` 重複加 `--ready-service db`。保留完整檢查及排序，`pendingOrder` 只列剩餘啟動批次。此為規劃資訊，不代替執行中探測或成功結束證據，也不改寫 Compose 行為。

同版、同環境的一次性前置有成功退出證據且產物仍有效時，可搭配 `--startup-order --completed-service seed`。僅適用於所有引用都要求成功結束的相依，不適用於執行中服務或本次指定的啟動目標。只調整待辦清單，不會改寫 Compose。

只派發剩餘工作時加 `--startup-order --pending-only`。仍驗整張圖，只回傳 pendingOrder；有 `--wait-conditions` 時僅列待辦之間的條件。空清單代表沒有待啟動服務，仍須核實業務就緒。
