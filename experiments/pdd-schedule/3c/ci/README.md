# 3C-1 可信 CI 正例｜同一份原件的雙重核對

2026-12-21，[試點提交 a40b2dd](https://github.com/zokmi/bdd-skills/commit/a40b2dd836799cea38cbff9230935d346b7d25b9) 觸發 [GitHub Actions 50758674050，第 1 次執行](https://github.com/zokmi/bdd-skills/actions/runs/50758674050/attempts/1)。下載 [原始 ZIP](https://github.com/zokmi/bdd-skills/actions/runs/50758674050/artifacts/17420115265) 後，試算器在同一次呼叫中取得 `ciIdentity: VERIFIED` 與 `verdict: PASS`。模式為 simulation，**grantsProof 固定為 false，禁止授予 Proven**。結果只涵蓋場地排程範例，未核准產品提交或執行正式證明審核。

| 檢查 | 本次結果 |
| --- | --- |
| 受測函式 | Schedule.HasConflict，正長度、半開區間、同一時間軸，場地是否相同由外部提供 |
| 原生規格、程式、補強規格 | 9/9、6/6、9/9 各自通過。原生檢查沒有使用自訂 --check |
| 實測與反例 | 450 組無差異。只看起點、相接誤判、忽略場地及過弱契約都被攔截 |
| 原件 | [本機保存的 ZIP](run-50758674050-1.zip) 為 42,652 位元組，含 33 份檔案與 SHA256SUMS |
| 受測 Git 樹 | `ed325dc4f82bab2f613d19307b70022b7ba3e941` |
| 工作流程 blob | `123175a2dae6973a7a1b1744244bee3317ad756d` |
| GitHub ZIP SHA-256 | `33d82f1ca45a9bb307df45cf22f120a338dc508b156e66b7861e8a12970ee4b6` |

## 信任邊界

[工作流程](https://github.com/zokmi/bdd-skills/blob/a40b2dd836799cea38cbff9230935d346b7d25b9/.github/workflows/pdd-schedule.yml) 固定在試點分支 codex/pdd-schedule-3b，僅限指定倉庫的 push。預審樹包含 3C-1 正例。容器使用 Git bundle 的實際 HEAD，無法取得上傳憑證。容器外另行保存 checkout、來源與清單。[獨立政策](policy.json)固定工作流程身分與[範圍](scope.json)。試算器另固定兩份檔案的雜湊，核對來源、原生報告、原始 ZIP、最新執行、提交及 Git 樹。CLI 不執行 ZIP 內的程式。

受測倉庫的 src/Schedule.cs 對應[正例](../Schedule.cs)，3b/run-ci.sh 與 verify-mutations.mjs 對應此處的[執行腳本](run-ci.sh)和[變異檢查](verify-mutations.mjs)。其餘輸入沿用 3A 和 3B。此處的 [workflow 副本](pdd-schedule.yml) 供查核，主分支不執行。原有 3B 歷史對照仍為原生 6/9 FAIL，本機 3C-1 仍為 UNVERIFIED。

## 連線重驗

從 bdd-skills 根目錄執行以下命令。清單雜湊取自[工作日誌](https://github.com/zokmi/bdd-skills/actions/runs/50758674050/job/156632355964)，不從待驗 ZIP 重算核准值。核對器會連線至 GitHub。請勿把存取權杖放進參數或檔案。

```sh
node skills/bdd-local-test/scripts/pdd-qualification.mjs --profile 3c-1-ci --source experiments/pdd-schedule \
  --scope experiments/pdd-schedule/3c/ci/scope.json --scope-sha256 1bbf1fc8c531bcf78bdedd3d8d96de9a0b8d079b1ea89e15ac7ad165063f7fbe \
  --run run1 --commit a40b2dd836799cea38cbff9230935d346b7d25b9 \
  --evidence experiments/pdd-schedule/3c/ci/run-50758674050-1.zip --manifest-sha256 dff81b66b91dc707fe33bc1e0b91d8f9c3dfb2b56830d583a2d6693a020b1383 \
  --ci-policy experiments/pdd-schedule/3c/ci/policy.json --ci-policy-sha256 ccc8562772d896583f7ad1ce85cc287d0308c3ae0679d763ab2553cdab015815 \
  --ci-run-id 50758674050 --ci-attempt 1 --ci-artifact-id 17420115265
```

GitHub 記錄的原件到期時間為 2027-01-20 08:20:06 UTC。後續重跑會使舊 attempt 失效。缺政策、原件過期或 GitHub 無法查詢時為 BLOCKED，錯誤提交、不同輪次、舊政策或重新壓縮時拒絕採用。無法驗證時不退回本機 PASS。歷史輸出僅供查閱，無法據此重新取得 VERIFIED。

離線回歸測試可執行 `node --test skills/bdd-local-test/tests/pdd-github.test.mjs skills/bdd-local-test/tests/pdd-qualification.test.mjs`。測試讀取原始 ZIP 並模擬 GitHub 回應，只驗證核對邏輯。
