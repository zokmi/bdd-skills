# 比對既有驗證紀錄

接續 BDD 驗收或查核舊報告時，若已有 `verification.json` 或剛做過 cherry-pick／merge／跨 repo 同步，先在目標版本比對。僅要求合併 develop 時，直接依[合併檢核](develop-merge.md)處理。

```bash
node "<skill 目錄>/scripts/bdd.mjs" verification --check --brief-rerun --dir "<輸出資料夾>"
```

腳本在**目前所在的 repo** 執行 git 比對，`--dir` 可以指向別的 repo 裡的報告資料夾
（例如 `.bdd/` 沒跟著同步過來時，直接指向來源 repo 的那一份）。它會核對以下項目。

- 優先用 origin URL 辨識 repo，沒有 origin 時使用第一個 remote。兩邊都沒有 remote 時，核對工作區名稱與 Git 歷史。受測當時或目前的相關檔案有未提交異動，都需要重測。
- 每個受測 commit 的對照依序為 `same`（原 SHA 可從 HEAD 到達）、`patch`（patch ID 相符）、`subject`（僅標題相符）或 `missing`（搜尋範圍內找不到對應）。後三種使用記錄中的檔案路徑搜尋非合併 commit，`--search-depth` 預設 3,000 筆。
- 受測檔案在目前 HEAD 的內容是否與受測時相同。

`--brief-rerun` 與 `--brief` 可併用，在 `current`／`still-valid` 都回傳兩端版本、原輪結果與 `sameCommitCount`。遇到 `rerun` 時，`--brief-rerun` 保留全部原因與異動路徑，有同 SHA 的項目才將 `commits` 縮成 `sameCommitCount` 和 `commitExceptions`。需還原對照時，依回執[選讀該輪的 commit 清單](verification-round.md)，照原順序套用每筆例外的零起算 `index`。其餘項目沿用原 `subject`，`source` 與 `target` 均為原 `sha`，狀態為 `same`。只用 `--brief` 時，`rerun` 仍列出完整對照。

大量 commit 經 cherry-pick、只對上標題或缺少對應，且接手者能讀取原輪次時，可用 `verification --check --compact-rerun --dir "<輸出資料夾>"`。它保留完整重測原因、路徑和兩端版本，以原輪次的零起算索引回傳 `commitMatches`。此選項可單獨搭配 `--check`，與 `--brief` 或 `--brief-rerun` 併用時優先採此格式。`current`／`still-valid` 的回執與 `--brief` 相同。需要逐筆對照時，保存 UTF-8 JSON 回執，依[還原精簡比對](verification-round.md#還原精簡比對)核對原輪次並展開；排查少數例外時加 `--exceptions-only` 取得其索引、原標題與兩端版本。接手者無法讀取原件時可直接用 `--check` 取得完整對照。

依 stdout 的 `verdict` 處理。exit 0 對應 `current` 或 `still-valid`，exit 1 對應 `rerun`。exit 2 時，stdout 有 `no-record` 代表缺少紀錄；若是 stderr 的 `error`，先排除命令或紀錄錯誤。需重測時直接依下表執行。

| verdict | 意義 | 處理 |
|---------|------|------|
| `current` | 同 repo、同 HEAD、受測檔案無未提交異動 | 可追溯原輪次結果。新回饋新增或改變的斷言仍要實測。 |
| `still-valid` | 同 repo，HEAD 前進了但受測 commit 都在、受測檔案內容沒變 | 保留原輪次、原受測 SHA 與結果，可另記比對所用的新 HEAD。同單新回饋的本輪統計只計本次實測。 |
| `rerun` | 跨 repo、cherry-pick、受測檔案有變、或有 commit 缺漏 | 舊 BDD 結果失效。依[步驟 2](workflow-and-scenarios.md#2-蒐集事實需求與實作都要看)確認本次要求驗收的範圍，在指定版本實測。 |
| `no-record` | 舊報告沒有紀錄檔 | 視同 `rerun`；舊報告的結果無法證明是哪個版本驗到的 |

接續同一批時，`current` 或 `still-valid` 仍須依原清單處理未完成項目。收到同單另一批回饋時，先重建本批範圍；原輪未解問題保留原狀，只把本批直接涉及、再次失敗或已解除相關阻塞的情境列入複測。`rerun` 描述原證據的有效性，另依本批 diff 決定本輪測案。

`rerun` 的注意事項：

- **最終完整驗證依品質閘門重跑該輪選定的全部情境；開發回饋依階段限定範圍。** 內容相同的 cherry-pick 放到不同的周邊程式裡，行為仍可能不同；
  只重跑「看起來相關」的情境，等於又用推測取代驗證。
- `missing` 時核對來源異動與目標版本，本輪需要的情境照跑。確認缺少異動時，在報告〈同步對照〉列出 commit 與實測結果，供使用者決定是否補同步。
- `subject` 時比對同標題候選與來源 commit 的實際差異。無法跨 repo 執行 git diff 時比對兩邊檔案，差異處優先檢查。
- 跨 repo 時，[步驟 4 的環境安全確認](environment-confirmation.md)要重新做一次——另一個 repo 的連線字串、資料庫、帳號都可能不同。
- 輪次遞增：新一輪的證據檔名加 `R<輪次>_` 前綴（如 `R2_IC-05_列表單價顯示.png`），不覆蓋前一輪的證據。
  舊輪次若有 `evidence.zip`，依舊封存指引保留及核對；要從本機舊封存接續時，
  用 `node "<skill 目錄>/scripts/bdd.mjs" extract --archive <封存檔> --to <repo>/.bdd` 還原（見 [還原既有封存](archive-maintenance.md#還原既有封存)）。
