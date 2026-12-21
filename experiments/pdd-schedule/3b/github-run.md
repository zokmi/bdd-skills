# 3B 場地排程衝突｜GitHub Actions 實測紀錄

2026-12-21，[試點提交 2b744a7](https://github.com/zokmi/bdd-skills/commit/2b744a7456681cf63220dca4643f0eb1a2067437) 觸發 [工作 50740256808，attempt 1](https://github.com/zokmi/bdd-skills/actions/runs/50740256808/attempts/1)。3B 核對器讀取 [GitHub 原件](https://github.com/zokmi/bdd-skills/actions/runs/50740256808/artifacts/17411874630)、外部核准資料及即時 API，得到 `MATCHED`、`ciIdentity: VERIFIED`、**`grantsProof: false`**。此結果僅確認該次執行的來源和證據。禁止授予 `Proven`，不改 BDD 報告、計數或發布條件。

## 觀測結果

| 核對 | 原件紀錄 |
| --- | --- |
| 排程行為 | 4 列業務範例正確，450 組小範圍交集測試無差異 |
| 形式化目標 | HasConflict、四列契約斷言、共同分鐘雙向性質及 TranslationErrors 通過，trust account 為 justified |
| 錯誤實作 | 只看起點、端點相接誤判、忽略場地分別出現 50、40、155 處差異，F* 均拒絕證明 |
| 過弱契約 | 執行結果無差異，F* 拒絕證明四列業務斷言 |
| 原生規格變異 | **FAIL 6/9**，三個放寬正長度前置條件的變異存活 |
| 程式變異、補強規格變異 | PASS 4/4、PASS 9/9。補強結果與原生結果分開保留 |

## 可信來源與重現範圍

[工作流程](https://github.com/zokmi/bdd-skills/blob/2b744a7456681cf63220dca4643f0eb1a2067437/.github/workflows/pdd-schedule.yml) 僅接受 `zokmi/bdd-skills` 的 `codex/pdd-schedule-3b` 分支 push。主分支不執行這項試點。該分支將 [3A](../README.md) 的 11 份核准輸入放在受測倉庫根目錄，取證與執行程式放在 `3b/`。這裡保留相同的 [workflow](pdd-schedule.yml)、[執行腳本](run-ci.sh) 和 [checkout 程式](capture-checkout.mjs)。

流程先比對排除 workflow 本身的清單指紋，再取證乾淨 checkout。容器從唯讀 Git bundle 取出同一份 HEAD，核對提交後才安裝固定版 PDD Kit 0.0.14，使用 .NET SDK 10.0.405 建置 Release。它沿用已核對摘要的 3A 腳本中從 trust-gate --check 開始的驗證命令，不執行本機臨時提交步驟。容器外的步驟收錄指定原件、原始來源及 checkout 紀錄，另在[工作日誌](https://github.com/zokmi/bdd-skills/actions/runs/50740256808/job/156573548681)列出清單摘要。

| 獨立核對資料 | 本輪值 |
| --- | --- |
| 倉庫 ID、workflow ID | 1394331569、462108891 |
| 核准 workflow 的 Git blob | `e23d6f17f37ac0b78de83496acde9968455f565e` |
| 受測提交的 Git tree | `59f03f23a17f61ab54bf65fd674c38c59b9aadd8` |
| [外部政策](ci-policy.json) SHA-256 | `5681dab9d147a015dc7809d77c88b73922dc08625879f893b417431b39834726` |
| [原始 ZIP](ci-50740256808-1.zip) SHA-256 | `44ac1055467695bf0d9b82afa052bbfde639f1d3041ea41beb58ed99f69c514b` |
| 原件內容 | 46,628 位元組，31 個檔案及一份 SHA256SUMS |

預審時已固定 workflow blob 與受測樹。GitHub 首次註冊此流程後，另以工作流程 API 確認數字 ID，再綁定外部政策。變更任何受測檔案、執行腳本或 workflow 都須重新審查與固定相關指紋。不能以待驗 ZIP 內的自述值取代外部核准。核對不涵蓋提交簽章、產品資料庫或併發排程。

## 重驗本輪

在 bdd-skills 工作目錄執行。第一個命令使用本機保存的 GitHub 原始 ZIP，並連線核對 GitHub。第二個命令另測試離線、不完整參數、錯版、錯誤 attempt 和重新封裝。重新封裝即使原件清單不變，仍須回傳 `REJECTED` 與 `github-zip`。

```sh
node skills/bdd-local-test/scripts/pdd-evidence.mjs --source "experiments/pdd-schedule" --scope "experiments/pdd-schedule/3b/scope.json" --scope-sha256 fbc1f8aca1d055fabf8449902630a2af30aad0bdc93e2a2df2bb95427c08cac3 \
  --evidence experiments/pdd-schedule/3b/ci-50740256808-1.zip --run run1 --commit 2b744a7456681cf63220dca4643f0eb1a2067437 --manifest-sha256 6cadc80a45e094255ff19ca30441adc474b07ef2575be7b022d21153ccaef668 \
  --ci-policy "experiments/pdd-schedule/3b/ci-policy.json" --ci-policy-sha256 5681dab9d147a015dc7809d77c88b73922dc08625879f893b417431b39834726 \
  --ci-run-id 50740256808 --ci-attempt 1 --ci-artifact-id 17411874630
node "experiments/pdd-schedule/3b/live-check.mjs" "experiments/pdd-schedule/3b/ci-50740256808-1.zip" 2b744a7456681cf63220dca4643f0eb1a2067437 6cadc80a45e094255ff19ca30441adc474b07ef2575be7b022d21153ccaef668 50740256808 1 17411874630
```

GitHub 記錄的到期時間為 2027-01-20 06:09:19 UTC。重跑同一工作後，舊 attempt 也會失效。原件過期、刪除或無法查詢時，保留本次實測紀錄，不能再憑本機副本取得新的 CI 身分。可用以下離線命令驗證內容，預期 `MATCHED`、`UNVERIFIED`、`grantsProof: false`。

```sh
node skills/bdd-local-test/scripts/pdd-evidence.mjs --source "experiments/pdd-schedule" --scope "experiments/pdd-schedule/3b/scope.json" --scope-sha256 fbc1f8aca1d055fabf8449902630a2af30aad0bdc93e2a2df2bb95427c08cac3 \
  --evidence experiments/pdd-schedule/3b/ci-50740256808-1.zip --run run1 --commit 2b744a7456681cf63220dca4643f0eb1a2067437 --manifest-sha256 6cadc80a45e094255ff19ca30441adc474b07ef2575be7b022d21153ccaef668
```
