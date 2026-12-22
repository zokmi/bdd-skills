# 4C 場地測資記憶驗收基準

在 Windows 上從本儲存庫根目錄執行。示範使用合成的專案登入、唯讀查回與獨立暫存目錄，實際使用本機 Windows 保護和五個 Node.js 程序。無須登入或建立產品帳號。

```sh
node experiments/pdd-schedule/memory/demo.mjs
node --test skills/bdd-local-test/tests/fixture-memory.test.mjs
```

[示範程式](demo.mjs)以甲場地已有 09:00–10:00、乙為空作為前置，沿用 [C# 四個固定案例](../tests/Program.cs)及其[規則對照](../coverage/rules.mjs)。範例核准甲乙兩個資源，只記住甲的主檔 ID。每次查回要核實甲的時段及乙為空，不會預先新增受測排程。

| 程序 | 輸入與查回 | 必要結果 |
|---|---|---|
| save | owner 確認保留，場地可見，排程符合 | saved，僅落地加密索引 |
| same | 原帳號重新登入，歸屬與排程不變 | reused，受控回呼可準備四個固定輸入 |
| different | 帳號別名相同，實際使用者已變 | miss，不交付 ID |
| changed | 原帳號查回已變為 09:00–11:00 | invalidated，不沿用 |
| again | 狀態恢復但沒有新的保留決定 | miss，不自動復活 |

四筆輸入僅表示可準備的範圍。無產品 API 實測，沒有新增 PDD 證據，禁止授予 Proven。非 Windows 顯示 unavailable。其他專案請依[接入方式](../../../skills/bdd-local-test/references/fixture-memory.md)提供已驗明的實際身分和服務端查回。
