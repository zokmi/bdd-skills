# 品質閘門維護驗證

## 隔離同集基準

目前以 Node.js 22.13 以上（內建 `node:sqlite`）、已安裝的 `@playwright/cli` 及瀏覽器執行
`node skills/bdd-local-test/tests/Test-QualityBenchmark.mjs`。測試以隔離瀏覽器、
loopback HTTP 服務及臨時 SQLite 讀取同一筆訂單，分開呼叫及批次呼叫各跑三輪。

2026-11-25 在 Windows 以 Node.js 24.22.1、Playwright CLI 0.1.25 與 Chrome 實測。兩種策略各三輪，每輪六項斷言皆通過。分開呼叫每輪五次，中位數 11,538 ms；批次每輪三次，中位數 7,464 ms。兩者皆計入 `open` 與 `close`。另以錯誤的 UI 預期值執行批次測試，回報 `FAILED` 並以狀態碼 1 結束。

## Claude Code Hook 驗證

變更技能的批次操作指引後，可從插件 repo 根目錄執行下列命令。測試需要已登入的 Claude Code CLI 與上述基準測試環境。`UserPromptSubmit` Hook 會載入目前工作區的技能，讓代理選擇操作方式，並回傳該輪的斷言結果、耗時及 Token 用量。

```sh
node skills/bdd-local-test/tests/Test-QualityAgent.mjs --version candidate
```

加上 `--inject-failure` 可確認代理在錯誤預期下只執行一次，並回報 `FAILED`。
