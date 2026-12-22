# 3C-1｜場地排程證明資格試算

另見 [GitHub Actions 正例與重驗指令](ci/README.md)。該次執行使用獨立的受測提交及原始 ZIP。下方兩輪為本機試點，維持 UNVERIFIED。

本例只試算技術條件。**PASS 仍是 `grantsProof: false`，禁止標示 Proven。** 沒有產品提交、產品核准或獨立證明審核。試算不寫回 BDD 報告、派工、回執或計數。

## 變更與實測

[原函式](../src/Schedule.cs)的 Requires、Ensures、回傳式與四列範例保持不變。[試算版](Schedule.cs)在回傳前要求證明 `a != b` 與 `c != d`。兩個有效半開時段都必須有正長度，所以這兩個性質應由原本的前置條件推出。斷言沒有新增輸入假設，也沒有替呼叫端實作執行期防護。只有不相等並不足以保證起點早於終點。

3A 的正向範例無法辨認把零長度也納入輸入域的規格。3C-1 在相同版本工具下重跑兩次，使用同一容器和工具快取、不同的暫存專案，未使用變異結果快取。兩輪均通過 Release 來源比對、IL、指定 F* 模組、信任檢查、450 組執行測試及四種錯版對照。

| 品質判定 | 3B 歷史對照 | 3C-1 兩輪各自結果 |
| --- | --- | --- |
| 原生 spec，plan，沒有自訂 --check | FAIL 6/9 | PASS 9/9 |
| 原生 code，prove | PASS 4/4 | PASS 6/6，含兩個新斷言的變異 |
| spec 加上 check-domain.mjs | PASS 9/9 | PASS 9/9 |

九個規格變異的完整位置、原文及修改後內容指紋與 3A 相同。三輪品質檢查均無逾時、無法執行、等價豁免或待審項。直接另跑三個舊存活版本的 report，palcs 轉譯成功、TranslationErrors 通過，F* 在 HasConflict 的非零長度斷言回報 ERROR 19。

| 位置 | 被放寬的規格 | 可辨識輸入 (a, b, c, d) |
| --- | --- | --- |
| relational@7:18 | a ≤ b 且 c < d | (570, 570, 540, 600) |
| logical@7:22 | a < b 或 c < d | (540, 600, 570, 570) |
| relational@7:27 | a < b 且 c ≤ d | (540, 600, 570, 570) |

輸入由測試提供。F* 診斷指出不能證明的斷言。變異全過只涵蓋此版工具列出的集合，不能推廣到任意規格或產品排程情境。

## 從倉庫根目錄驗收

[正例 ZIP](positive.zip) 由第一輪原件封裝，SHA-256 為 `ab3a6a612e482e02afe60ce5bb44b5c716959cf35b0b39d2469b9d8b9be6532a`。清單以外共 31 份原件。兩個命令均可離線執行。不要執行 ZIP 內的命令。

```sh
node "skills/bdd-local-test/scripts/pdd-qualification.mjs" --profile 3c-1 --source "experiments/pdd-schedule" --evidence "experiments/pdd-schedule/3c/positive.zip" --tree 0eb7b1e6d875d26c967571176d782880134c1f3d --manifest-sha256 050c5d834b69fb07f207302f6d3ca9d31ae5707b6e2ca7b3f11ccafbc6e230e4
node skills/bdd-local-test/scripts/pdd-qualification.mjs --profile 3b --source "experiments/pdd-schedule" --scope "experiments/pdd-schedule/3b/scope.json" --scope-sha256 fbc1f8aca1d055fabf8449902630a2af30aad0bdc93e2a2df2bb95427c08cac3 --evidence experiments/pdd-schedule/3b/ci-50740256808-1.zip --run run1 --commit 2b744a7456681cf63220dca4643f0eb1a2067437 --manifest-sha256 6cadc80a45e094255ff19ca30441adc474b07ef2575be7b022d21153ccaef668
```

第一個命令預期 PASS，第二個命令預期 FAIL、native-spec。退出碼 0 表示技術條件通過，1 代表已知失敗或輸入不符（REJECTED），2 代表無法判定（BLOCKED）。依 JSON 判讀。缺必要證據不得放行，結果不接受自填的通過旗標。

- `3c-1` 固定 3B 範圍檔和兩個覆寫輸入，驗證完整來源、工具、正反例紀錄、品質明細、位置與時序。僅接受本機 run1。tree 指 Git 索引樹，沒有提交或 CI 身分，固定 UNVERIFIED。依獨立取得的樹與清單摘要核對，不可用 ZIP 自述取代。
- `3b` 沿用[旁路參數](../../../skills/bdd-local-test/references/pdd-evidence.md)，只有明確選用 GitHub 參數才連網。原命令仍為 MATCHED，試算才把歷史原生規格失敗列為 FAIL。GitHub 身分 VERIFIED 也不能蓋過品質失敗。
- 兩組樣本使用不同的固定日誌與位置指紋。工具、版本、腳本或預期輸出變更後須另審。這不是任意 C# 專案通用的驗證器。

## 重跑工具

使用 [3A 安裝步驟](../README.md)中的 Node 24.24.0 Linux x64 環境，非 root 使用者 node，保存已核對的套件至 `/home/node/kit.tgz`，確認 pdd-kit 0.0.14 在 PATH。從乾淨的試點根目錄執行 `bash 3c/trial.sh`。腳本以固定摘要的 run.sh 取出安裝、證明與三組原生命令，略過本機提交及只適用舊對照的結果判讀。以新目錄的 run1 及外部保存的 SHA256SUMS 摘要重跑上述正例命令。試算另核對完整明細，不能只看腳本退出碼。

第二輪 SHA256SUMS 摘要為 `5689660822fbb15fd50d0e5e6c9b0cd92e5402fa0341b5e550577390e78e0610`，樹相同。時間與暫存目錄不同，兩輪清單不互用。產品試點與報告開放條件見 [3C 計畫](../../../docs/pdd-phase-3c-plan.md)。
