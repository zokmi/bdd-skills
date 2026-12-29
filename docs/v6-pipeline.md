# v6 多輪 CLI

`bdd run pipeline` 在一次 CLI 執行中依序處理 2 至 8 輪。每輪只接受一個派工組，使用獨立目錄、計時、核准及工作流程。多組的原有流程仍可用 `bdd run session`。主控程序以 UTF-8 JSONL 交付一行，讀完該行回執再送下一行。

## 使用方式

```powershell
$queue = ConvertTo-Json -Compress -InputObject @(
  @{ dir = 'C:\bdd\run-a'; runId = 'A' }
  @{ dir = 'C:\bdd\run-b'; runId = 'B' }
)
bdd run pipeline --rounds 2 --queue $queue --allow-record
```

這個例子只處理派工與結案。呼叫端先建立各輪私有目錄，並在程序開始前指定未建立的專用登記目錄 `BDD_RUN_REGISTRY_DIR`。第一輪 `init` 建立登記，接續輪重驗相同登記及歷史，回傳同一個 registryId。每輪仍需依派工契約生成核准原件、指派檔與 `run-state.json`。主控不可把機密、路徑或任意命令放進 stdin 封包。

需要實際執行時，另加 `--workflow workflow.json --prepare`、選用的 `--warm-ui`，最後傳入 `--` 與原生環境參數。服務 `--prewarm` 佇列長度與順序須匹配每個 runId。使用既有的[服務預熱契約](../skills/bdd-environment-prepare/references/prewarm.md)。需要新增 API 資料時，另傳 `--allow-write` 並事先準備對應授權。只使用已安裝的 `bdd`。

- 第一輪使用既有的 `BDD_API_*`、`BDD_UI_*`、`BDD_FIXTURE_*`。第二輪用 `BDD_ROUND_2_API_*`、`BDD_ROUND_2_UI_*`、`BDD_ROUND_2_FIXTURE_*`，以此類推。由可信任的本機宿主在啟動環境提供。缺少新輪授權不沿用舊值。
- 原生服務如何驗證下一輪及移交資源由該服務的預熱協定決定。宿主仍對服務所有權、釋放及異常回收負責。指名交接後先查驗新實例和帳號再進行下一輪。
- 共享登記保留跨輪寫入去重。不同的實際任務須有不同操作鍵。同一筆寫入回執遺失時，先確認原操作結果，不可換鍵重送。
- `--warm-ui` 將空白 headless Chrome 的啟動與原生環境準備重疊。支援專屬 Job 的 Windows 具名 Playwright CLI 可共用空白控制頁，動態 UI 每輪使用新的 BrowserContext、登入及證據識別。未支援的環境走原本的逐輪路徑。匿名操作不透過共用頁面登入。
- 等待完整輸入封包超過 180 秒會中止多輪管線。正在進行的操作仍受各自時限管理。輸入中斷、序號或輪次不符、清理異常或非零回執時停止。不得重送寫入。若已領取後才發生錯誤，使用 `bdd run status` 核對原始登記及執行權再復原。最後一輪收到回執後仍須確認程序退出碼，瀏覽器清理失敗不可視為通過。

## 封包順序

每一筆均包含 `runId`、`seq` 與 `action`。每輪序號重新從 1 開始。範例為首輪有環境準備、動態操作及存證的順序。

| 序號 | 動作 | 主控的責任 |
| ---: | --- | --- |
| 1 | `init` | 綁定該輪及登記簿，更新該輪觀察狀態 |
| 2 | `prepare` | 限首輪且指定環境準備，保存服務所有權 |
| 3 | `schedule` | 以 `slots: 1` 預覽，確認唯一核准的組別 |
| 4 | `dispatch` | 傳回同一個 `slots`、`group` 和 `apply` 預覽 token。取得 `result.claim` 及 `result.start`，核實 claimId，更新觀察為 running |
| 5 | `execute` | 預覽工作清單，核對環境、API 和 UI 階段 |
| 6 | `execute` | 使用上一筆 execute 的 token 作為 `apply`，只套用一次 |
| 7 | `record` | 完成斷言後才交付完整工程結果，附上 group、claimId、checks，需要 `--allow-record` |
| 8 | `finish` | 主控先交回資源並更新結果與觀察，再以 group 和 claimId 結案 |

省略步驟時後面的序號向前遞補。收到成功結案後才可切至下一輪。若服務已準備而預熱瀏覽器失敗，應沿用 `prepare` 的所有權回執清理。領取與開始共享一次套用前的快照，但分開發布事件，開始時仍核對登記、派工與版本。唯讀工作在送出前亦核對執行權及借用身分，授權寫入沿用每筆的獨占權與查回機制。

## 階段之間的檢查

多輪管線在領取前核對核准計畫僅含一組、登記簿沿用首輪，並在切換後逐包核對前次結案事件。可以追加合法事件。歷史退回、租戶或角色不符、測資超出指定範圍、觀察過期或執行權中斷時，停止後續派送。等待健康檢查、測資或 API 回應後，下一個獨立的唯讀階段會重驗執行權。這包括寫入後的 UI。已送出的請求仍須核對結果。

## 內建計時

多輪預設啟用。單輪加 `bdd run session --auto-explain` 後，首筆須為 `init`，以第一個成功的 `finish` 結束。回執保留 `result`，附帶 `finishedAt`、`explain`、`explainMs`。計時從 CLI 收到每輪首包開始，包含等待主控的時間，呼叫端須另量程序啟動和最終清理。首輪 cliCalls 為 1，接續輪為 0。環境、API、UI 分段依實際回執計算，避免重複計入 execute 的外層時間。

不覆寫既有 profile。若結案已成功但發布計時或分析失敗，核對結案回執及原件，避免重做業務寫入。仍可使用 `bdd run explain --dir DIR --run-id ID` 讀取各輪原件。分析狀態會如實標記未量測的區間。
