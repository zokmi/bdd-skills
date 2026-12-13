# 比對既有驗證紀錄

接續有 verification.json 的驗收、查舊報告或 cherry-pick／merge／跨 repo 同步後，在**目標 repo** 執行，`--dir` 可指向來源 repo 報告。此處的 `<skill 目錄>` 是插件內的 `skills/bdd-local-test`。僅合併 develop 依[合併檢核](develop-merge.md)。

預設比對最後一輪。指定輪次加 `--index <零起算索引> --head <完整受測 SHA>`，同 HEAD 的各輪以索引區別。只加 `--head` 時核對最後一輪。版本或索引不符以退出碼 2 停止。

```bash
node "<skill 目錄>/scripts/bdd.mjs" verification --check --brief-rerun --dir "<輸出資料夾>"
```

工具依 origin、第一個 remote 的 URL 辨識 repo。兩端皆無 remote 才核對工作區名稱與 Git 歷史。比對受測檔與目前 HEAD 的內容，受測時或現在有相關未提交異動皆須重測。Commit 先查原 SHA 是否可達（`same`），再依紀錄路徑找非合併提交，依序判 patch ID 相符（`patch`）、僅標題相符（`subject`）或 `missing`。`--search-depth` 預設 3,000 筆。

| stdout verdict／退出碼 | 結論與處置 |
| --- | --- |
| `current`／0 | 同 repo、同 HEAD、受測檔乾淨。沿用原輪結果，新增或改變的斷言仍實測。 |
| `still-valid`／0 | 同 repo、HEAD 前進、受測 commit 都可達且檔案未變。保留原輪、原 SHA 與結果，可另記新 HEAD。 |
| `rerun`／1 | 跨 repo、cherry-pick、檔案改變或 commit 缺漏，原證據失效。依[需求及實作](workflow-and-scenarios.md#2-蒐集事實需求與實作都要看)與本批 diff 界定指定版本的實測。 |
| `no-record`／2 | 缺紀錄無從確認舊版本，依 `rerun` 處理。同退出碼若是 stderr `error`，先排除命令或紀錄錯誤。 |

**選回執格式**

| 需要的對照 | 選項與讀法 |
| --- | --- |
| 重測時列全部提交 | `--brief`。有效時只回兩端版本、原輪結果及 `sameCommitCount`。 |
| 縮短相同 SHA | `--brief-rerun` 可與 `--brief` 併用，有效時同上。重測保留原因、路徑，有相同 SHA 才用 `sameCommitCount`、`commitExceptions` 縮短 `commits`。從[原輪提交](verification-round.md)按零起算 `index` 套例外，其餘保留原 `subject`，`source`、`target` 均為原 `sha`，狀態 `same`。 |
| 例外多且接手者可讀原件 | `--check --compact-rerun` 可單用此回執選項，亦優先於上述兩項。重測保留原因、路徑與兩端版本，`commitMatches` 引用原輪索引。其餘判定同 `--brief`。將 UTF-8 JSON 回執交給接手者[還原](verification-round.md#還原精簡比對)，僅查例外時加 `--exceptions-only` 取索引、原標題與兩端版本。接手者無原件時，改交 `--check` 的完整對照。 |

**接續與重測**

- 同批即使有效仍依清單完成未結項。新回饋重建範圍，只計本次實測。舊問題保留原狀，直接涉及、再次失敗或相關阻塞解除才列入複測。
- 最終完整驗證重跑該輪閘門選定的全部情境，開發回饋可依階段限縮。相同 patch 的周邊程式仍可能影響行為。
- `missing` 核對來源與目標，仍跑所需情境。確有缺漏在報告〈同步對照〉列 commit 與實測結果供決定補同步。`subject` 須比對實際 diff，跨 repo 無法直接比對則逐檔檢查。
- 跨 repo **執行複測時**重新[確認環境、資料庫與帳號](environment-confirmation.md)。新證據以 `R<輪次>_` 命名並保留舊檔。舊 `evidence.zip` 依封存指引保留核對。接續本機封存用 `node "<skill 目錄>/scripts/bdd.mjs" extract --archive <封存檔> --to <repo>/.bdd`。[還原既有封存](archive-maintenance.md#還原既有封存)
