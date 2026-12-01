# 瀏覽器 localhost 轉送

從受測 worktree 執行，設定與模組載入方式見[共通設定](test-kit.md)。

先完成 [worktree 隔離與路由探測](worktree-loopback.md)。從同一 worktree 執行：

```sh
node "<skill>/scripts/route-snippet.mjs" --prepared "<本輪準備結果 JSON>" > "<本輪輸出目錄>/route.js"
playwright-cli -s=<名稱> run-code --filename="<本輪輸出目錄>/route.js"
```

從已通過探測的同一個具名 CLI session 執行上述片段，再以 `goto` 導覽。原埠與有效埠相同時，也可用 node "<skill>/scripts/route-snippet.mjs" <slot IP>。前端與 API 埠各取自 kit.routing。驗證服務端確實收到了請求，並比對版本。

自有 Playwright 腳本從 scripts/lib/routing.mjs 匯入 routeLocalhostToSlot，呼叫 await routeLocalhostToSlot(context, { ...kit.routing, ip, portMappings })。ip 和 portMappings 取自本輪準備結果的 preflight.ip 與 portMappings。函式與 CLI 片段使用相同的 context route。重裝時更新同一 handler 的設定，保留註冊順序。空清單只解除安裝工具自己的 handler。若既有 context mock 與轉送匹配同一 URL，可使用 page.route，或在首次安裝轉送後註冊該 context mock 以取得優先序。

前端直接改寫目的位址，API 由 context.request 代送。HTTPS API 的憑證例外限於該次 slot 請求，代送不跟隨重新導向。轉送涵蓋 HTTP(S)，**不轉送 WebSocket（HMR）**。需要 HMR 時使用已驗證的瀏覽器 resolver。服務工作者攔截的請求也不會經過 Playwright route，受測情境需要時，以 serviceWorkers: 'block' 建立本輪 context 並確認這符合情境需求。
