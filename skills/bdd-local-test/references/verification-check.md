# 比對既有驗證紀錄

接續有 verification.json 的驗收、查核舊報告，或 cherry-pick／merge／跨 repo 同步後，在**目標 repo** 執行比對。`--dir` 可指向來源 repo 報告。僅合併 develop 依[合併檢核](develop-merge.md)。

```bash
node "<skill 目錄>/scripts/bdd.mjs" verification --check --brief-rerun --dir "<輸出資料夾>"
```

工具以 origin URL、第一個 remote 的順序辨識 repo；兩端都無 remote 才核對工作區名稱與 Git 歷史。比對受測檔在目前 HEAD 的內容，受測當時或目前的相關未提交異動皆須重測。Commit 依序判 `same`（HEAD 可達原 SHA）、`patch`（patch ID 相符）、`subject`（僅標題相符）、`missing`。後三種依紀錄路徑找非合併 commit，`--search-depth` 預設 3,000 筆。

| stdout verdict／退出碼 | 處理 |
|---|---|
| `current`／0 | 同 repo、同 HEAD、受測檔乾淨。沿用原輪結果；新增或改變的斷言仍實測。 |
| `still-valid`／0 | 同 repo、HEAD 前進、受測 commit 皆可達且檔案未變。保留原輪、原 SHA 與結果，可另記新 HEAD。 |
| `rerun`／1 | 跨 repo、cherry-pick、檔案改變或 commit 缺漏；原證據失效。依[需求及實作](workflow-and-scenarios.md#2-蒐集事實需求與實作都要看)與本批 diff 界定指定版本的實測。 |
| `no-record`／2 | 缺紀錄，無法確認舊結果的版本，依 `rerun` 處理。若為 stderr `error`，先排除命令或紀錄錯誤。 |

**選回執格式**

- `--brief` 和 `--brief-rerun` 可併用，`current`／`still-valid` 皆回兩端版本、原輪結果與 `sameCommitCount`。重測時 `--brief` 列全部對照；`--brief-rerun` 保留原因和路徑，有同 SHA 才以 `sameCommitCount`、`commitExceptions` 縮短 `commits`。還原時[選讀原輪 commit 清單](verification-round.md)，依零起算 `index` 套用例外；其餘沿用原 `subject`、`source` 與 `target` 均為原 `sha`，狀態 `same`。
- 大量例外且接手者可讀原件，用 `--compact-rerun`。可單獨搭配 `--check`，與上述選項併用時優先。重測保留完整原因、路徑、兩端版本，`commitMatches` 引用原輪零起算索引；其餘判定與 `--brief` 同。保存 UTF-8 JSON 回執以[還原精簡比對](verification-round.md#還原精簡比對)，`--exceptions-only` 只取例外索引、原標題與兩端版本。無原件直接用 `--check` 取完整對照。

**接續與重測**

- 同批即使有效仍按原清單完成未結項。新回饋重建本批範圍，統計只計本次實測。舊問題保留原狀，直接涉及、再次失敗或相關阻塞解除才列入本批複測。
- 最終完整驗證重跑該輪閘門選定的全部情境；開發回饋依階段限縮。相同 patch 在不同周邊程式仍可能改變行為。
- `missing` 核對來源與目標，照跑所需情境；確有缺漏時在報告〈同步對照〉列 commit 與實測結果供決定補同步。`subject` 比較兩端實際 diff；跨 repo 無法直接比對時逐檔檢查差異。
- 跨 repo 重新[確認環境、資料庫與帳號](environment-confirmation.md)。新證據加 `R<輪次>_`（如 `R2_IC-05_列表單價顯示.png`）保留舊輪檔案。舊 `evidence.zip` 依封存指引保留核對；接續本機封存用 `node "<skill 目錄>/scripts/bdd.mjs" extract --archive <封存檔> --to <repo>/.bdd`。[還原既有封存](archive-maintenance.md#還原既有封存)
