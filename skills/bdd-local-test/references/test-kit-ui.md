# 瀏覽器 localhost 轉送

從受測 worktree 的[共通設定](test-kit.md)取得 `kit.routing`。在[通過探測的具名 session](playwright-session.md) 安裝轉送後，再以 `goto` 導覽：

```sh
node "<skill>/scripts/route-snippet.mjs" --prepared "<本輪準備結果 JSON>" > "<本輪輸出目錄>/route.js"
playwright-cli -s=<名稱> run-code --filename="<本輪輸出目錄>/route.js"
```

原埠與有效埠相同時可用 `node "<skill>/scripts/route-snippet.mjs" <slot IP>` 產生片段。核對前端及 API 實際收到的請求與服務版本。

自有 Playwright 腳本從 `scripts/lib/routing.mjs` 匯入 `routeLocalhostToSlot`，呼叫 `await routeLocalhostToSlot(context, { ...kit.routing, ip, portMappings })`。兩參數取自準備結果的 `preflight.ip` 及 `portMappings`。重裝會更新原 handler 並保留順序，空清單只移除工具的 handler。若 mock 匹配相同 URL，用 `page.route` 或於首次轉送後註冊 context mock，讓 mock 優先。

前端改寫目的位址，API 由 `context.request` 代送。HTTPS 憑證例外限該次 slot 請求，API 保留原始重新導向回應。WebSocket／HMR 使用已驗證的瀏覽器 resolver。Service Worker 攔截的流量會略過 Playwright route；情境允許時以 `serviceWorkers: 'block'` 建立 context。
