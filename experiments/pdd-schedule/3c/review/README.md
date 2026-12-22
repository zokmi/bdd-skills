# 3C-2 場地排程的範圍核准與獨立證明審核

本例重用 [3C-1 的 GitHub Actions 原件](../ci/README.md)。只有提交與 CI 證據來自實際執行。sample-* 角色、時間、批准及兩份回執均為教學資料，沒有任何人據此核准產品。試算固定 `productApproved: false` 及 `grantsProof: false`，禁用 Proven。

## 重驗

從專案根目錄執行。這兩個公開摘要只供重現範例。

```sh
node skills/bdd-local-test/scripts/pdd-review.mjs --stage verify \
  --review-dir experiments/pdd-schedule/3c/review --dispatch-sha256 9baeb7dab5dde1ca0b6e157ca848a7c603fec4eea3bbfed6c6bb9cdd641452fe \
  --proof-sha256 9f9ff46a9fff6cc9d8c5e270e8fbc71148959279edb9f37176719e93031f82b0 \
  --source experiments/pdd-schedule --scope experiments/pdd-schedule/3c/ci/scope.json \
  --scope-sha256 1bbf1fc8c531bcf78bdedd3d8d96de9a0b8d079b1ea89e15ac7ad165063f7fbe \
  --run run1 --commit a40b2dd836799cea38cbff9230935d346b7d25b9 \
  --evidence experiments/pdd-schedule/3c/ci/run-50758674050-1.zip --manifest-sha256 dff81b66b91dc707fe33bc1e0b91d8f9c3dfb2b56830d583a2d6693a020b1383 \
  --ci-policy experiments/pdd-schedule/3c/ci/policy.json --ci-policy-sha256 ccc8562772d896583f7ad1ce85cc287d0308c3ae0679d763ab2553cdab015815 \
  --ci-run-id 50758674050 --ci-attempt 1 --ci-artifact-id 17420115265
```

## 審核順序

1. 產品負責人先讀 [適用範圍](applicability.json)，核對 [函式](../Schedule.cs)、[呼叫端](../../tests/Program.cs)及業務斷言。同場地布林值由外部提供。測試迴圈只產生正長度區間，另以交集核對共同分鐘，不能推論產品有驗證輸入、查詢完整或拒絕後未寫入。實際產品有業務改動時仍需派工相依情境。
2. [範例派工](approved-plan.json)只演練一組 v3 batch 工程項。[範圍回執](scope-review.json)以完整派工為主體。[授權紀錄](dispatch.json)另固定作者、執行者、核准者、獨審者的唯一帳號、核准時間、輪次與文件摘要。四者分離。示例的事前時間上限只適用此輪。選取欄位指向示例適用範圍，不能直接投入正式 parallel-plan。
3. 將命令改成 `--stage prepare` 並移除整個 `--proof-sha256` 參數。主代理透過 3C-1 連線重算，取得 PENDING（退出碼 2）。只將輸出中 result 物件以 UTF-8 無 BOM、兩格縮排、LF 結尾另存 [result.json](result.json)，核對 subjectSha256。技術摘要涵蓋同格式的完整 3C-1 輸出。BDD 第 2 次、GitHub 第 1 次與兩個審核各自的第 1 次互不替代。
4. 獨審者依 [回執規則](../../../../skills/bdd-local-test/references/review-result.md)查驗原件與結果，逐項檢查版本、呼叫端、契約、輸入域、假設、信任、Release、反例、三組變異與排除範圍。另交 [pdd-proof 回執](proof-review.json)。verify 再查最新 GitHub 狀態並比對不可變清單和完整檢查集合。PASS 退出 0，FAIL 或 REJECTED 退出 1，缺件或無法連線 BLOCKED 退出 2。工程 ID 仍只計一次，無報告分類或回寫。
5. 以外層證據封存保存此目錄、原始 ZIP、政策、CI 範圍、技術輸出與定位報告。還原後從受信任版本取得程式，照上方命令重算。內層 ZIP 不得重新封裝。原件過期、重跑或撤銷時停用既有回執。

## 信任邊界

派工摘要與最新回執摘要必須分別由有權限的派工方及獨審管道提供，禁止由待驗檔案自算後當作授權。摘要只核對內容，無法認證真人身分、別名、實際授權時間或查詢撤銷名冊。外部須確認身分、權限、獨立性與最新有效輪次，撤銷時停止供應舊摘要。缺任一信任來源即停止。

本版只辨識固定的排程範例。尚未接入產品授權系統、真實產品呼叫端或第二版產品提交。實際產品仍須另審建置輸入和政策、驗證兩次不同提交、保存執行成本及獨審紀錄。
