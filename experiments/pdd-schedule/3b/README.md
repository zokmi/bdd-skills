# 3B｜重播 3A 場地排程證據

2026-12-21 已用獨立試點分支上的 [GitHub Actions](https://github.com/zokmi/bdd-skills/actions/runs/50740256808) 產生新原件並完成 3B 連線核對。請參閱[實測紀錄與重驗指令](github-run.md)。下方 3A 本機樣本仍保留原始提交和 `UNVERIFIED`。

新增的 [GitHub Actions 來源核對](../../../skills/bdd-local-test/references/pdd-github.md) 另需受測專案的預審工作流程、乾淨提交及本輪原始 ZIP。[capture-checkout.mjs](capture-checkout.mjs) 供受測 CI 在驗證前執行。這裡的舊包只可本機重播，不得補填驗證身分。

本目錄包含 [核對範圍](scope.json) 與 [第一輪的最小原件包](sample.zip)。這是對 [3A 試點](../README.md) 的事後核對，沒有補造正式核准、產品提交或 CI 身分。實際接到工程項前先讀[選用指引](../../../skills/bdd-local-test/references/pdd-evidence.md)。

從 bdd-skills 根目錄以 Node.js 20 以上執行。無需安裝 .NET、PDD Kit 或還原外部套件。

```sh
node skills/bdd-local-test/scripts/pdd-evidence.mjs --source experiments/pdd-schedule --scope experiments/pdd-schedule/3b/scope.json --scope-sha256 fbc1f8aca1d055fabf8449902630a2af30aad0bdc93e2a2df2bb95427c08cac3 --evidence experiments/pdd-schedule/3b/sample.zip --run run1 --commit e57184dad5ecbc816e59e5ac10a494feafa9417f --manifest-sha256 5bab3858f0c5b404a994de8b552fbebc6317b7e60f39f933140d7331a689b36f
```

預期 `verdict` 為 `MATCHED`、`ciIdentity` 為 `UNVERIFIED`、`grantsProof` 為 `false`。退出碼 0 表示重現對照結果，包含原生規格失敗。不可拿來放行交付。核對器不接收既有摘要作為證據。

| gates 欄位 | 原件 | 應觀測到的結果 |
| --- | --- | --- |
| spec | `logs/spec.json`、`logs/gate-spec.json` | fail，6/9，放寬正長度前置條件的三個變異存活 |
| code | `logs/code.json`、`logs/gate-code.json` | pass，4/4 |
| domain | `logs/domain.json`、`logs/gate-domain.json` | pass，9/9，加入兩個無效呼叫 |

## 來源與重驗

最小包取自 2026-12-21 的 3A 第一輪。依核對輸出的 `files` 保留 `sample/` 中 11 份來源與測試、工具紀錄、完整執行日誌、目標與反例的報告、三份變異明細與品質判定。其他原件維持原位元組，僅 `SHA256SUMS` 裁掉未收錄的列，順序與 LF 不變。內含命令字串只供雜湊比對。不要執行封存內的程式。

若已保有 3A 完整 `results.zip`，可把範例的 `--evidence` 替換成該 ZIP 或其解開後含 `run1` 與 `run2` 的上層目錄。其餘參數沿用上例，依下表替換三個值。提交屬於 3A 隔離專案，與 bdd-skills 的 Git HEAD 無關。

| --run | --commit | --manifest-sha256 |
| --- | --- | --- |
| run1 | `e57184dad5ecbc816e59e5ac10a494feafa9417f` | `3544b3ae769039c99732bba73cf39163e86d48124b1867699771988af6ef18ad` |
| run2 | `affd903bc0a549fbec4959e63f7e2f355b08aea4` | `9fba5c71be8cf05a1d0b3de57846b6b1578f201d0a1d3a1c5ebec30c56e6878e` |

原始完整 ZIP 的 SHA-256 為 `f1aff272a435607a685206269023cad6fb2d8244df2a316287ec6db1d711e371`。上表綁定每輪的清單檔，重新壓縮時仍可依位元組復核。限定本次兩輪格式，最多 512 個 ZIP 項目、ZIP 上限 8 MiB、單檔上限 256 KiB。只讀取明列原件，不採用 `cold/` 或其他輪次來補件。

```sh
node --test skills/bdd-local-test/tests/pdd-evidence.test.mjs
```

還原測試會在暫存目錄建立目錄連結，以確認核對器拒絕跟隨。測試涵蓋獨立 scope、原件 SHA-256、來源及規格異動、舊輪次、偽造成功、工具異常與 BDD 封存還原。
