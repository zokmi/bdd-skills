# 3C-2 遮罩產品的事前授權與獨立審核

只有明確指定此試點才使用 `scripts/pdd-mask-review.mjs`。適用範圍是 zokmi/bdd-skills 的 Windows 遮罩工具。唯一斷言 MASK-AREA-01 是 Render 裁切後寬、高皆為正才允許繪製。顏色等其餘檢查仍有效。禁止推論像素或機密已完全遮蔽。所有出口固定 grantsProof 和 productApproved 為 false，禁止授予 Proven。沒有報告、計數、Git、派工或工單回寫。

## 模式與信任來源

- history 僅重驗已固定的兩份 ZIP 和舊回執。歷史派工於 CI 後彙整，兩個舊提交禁止用於正式授權。
- authorize 在推送前核對完整事前授權，不連線。只有 AUTHORIZED 表示該次試點可執行。
- prepare 在執行結束後重算原件，產生 PENDING 和待審主體。verify 重新查詢 GitHub、重算結果並核對最新獨審回執。只有 verify 的 PASS 代表此次審核通過。
- HISTORICAL、AUTHORIZED、PASS 退出 0，PENDING 和 BLOCKED 退出 2，REJECTED 及 FAIL 退出 1。必須檢查階段與 verdict。

**外部信任根**由受控派工服務提供。每次執行均由受保護的執行器帶入目前有效的登錄檔和獨立取得的最新 SHA-256。不得從待驗工作區、原件、回執、範例或 CLI 呼叫者自報的雜湊建立信任。登錄服務須核實真實帳號、別名歸屬、權限、金鑰持有人、權限有效期及撤銷狀態，採用不可回撥的登錄時間，依工作保留唯一有效的最新派工與回執。禁止允許提交者修改登錄服務或執行器。更換信任根、歷史快照和舊摘要一起重播，離線核對器無法自行辨識。未取得獨立信任來源就停止。

此工具負責驗證與回執留存。外部身分提供者、金鑰託管、簽署、可信時間及防止舊摘要重播的服務由部署端管理。不要將私鑰、權杖或模擬名冊放入倉庫。測試的一次性金鑰沒有正式權限。

## 登錄與簽章契約

JSON 均為 UTF-8 無 BOM、兩格縮排、LF、最後一個換行，摘要為原始位元組的小寫 SHA-256。所有簽章均為 Ed25519 原始 64 位元組，另存為同名加 `.sig`。簽署內容依序為 UTF-8 的 `bdd-mask/v1`、單一 NUL 位元組、檔名（不含路徑與 .sig）、NUL 和文件原始位元組。時間使用 UTC ISO 格式，含三位毫秒。正整數輪次彼此獨立。

登錄檔 registry.json 採 mask-registry/v1。欄位如下，額外欄位拒絕。

| 欄位 | 要求 |
| --- | --- |
| schema、active | 固定版本與 true。撤銷改成 false，更新派工方摘要並立即停止供應舊摘要 |
| asOf、expiresAt | 登錄快照的產生、失效時刻。應依執行需要縮短有效時間 |
| principals | author、worker 為唯一帳號 ID。owner、scopeReviewer、proofReviewer、registrar 各有 id、publicKey、active。公鑰為 32 位元組小寫十六進位。六個 ID 和四把公鑰分別不得重複，禁用者不能參與 |
| permitSha256 | 登錄機構簽收的 permit.json 摘要 |
| selection | 推送前為 null。之後固定 GitHub 的 runId、attempt、artifactId、manifestSha256、digest。清單摘要取自受信任工作日誌，digest 為 GitHub 原始 ZIP 的 sha256: 前綴摘要 |
| proof | 審核前為 null。完成時填最新回執的 attempt、registeredAt、sha256。簽收須晚於該次 CI 完成且不晚於快照 |

## 執行順序

1. **先固定提交，尚不推送。** 由可信方檢查待推的乾淨 commit、tree 與 workflowBlob，確認工作流程固定該樹、唯讀權限、隔離建置及產品呼叫端。scope.json 以 `mask-scope/v1` 作為 schema，展開 [maskTarget](../scripts/lib/pdd-mask.mjs) 全部欄位，加上 commit、tree、workflowBlob、variant、bddAttempt、ciAttempt、scopeAttempt。variant 僅能為 v1 或 v2，代表兩組已審來源與 IL 指紋。新提交可沿用已審輸入，變更核對範圍中的任一來源需先獨立預審並更新指紋。不得臨時放寬。
2. **範圍審核。** 使用 v3 batch 的 approved-plan.json。一個群組、乾淨 revision、一個 MASK-AREA 工程項與 scope.json 摘要。欄位以 [正式核對器](../scripts/lib/pdd-authorization.mjs) 的 authorize 為準。scopeReviewer 依 [回執契約](review-result.md) 簽署 scope-review.json，execution-scope 的主體為完整計畫。跨 BDD、CI、範圍審核輪次皆須重審。試點不取代產品既有情境派工。
3. **負責人核准。** owner 簽署 authorization.json。schema 為 mask-authorization/v1，另含 runId、groupId、bddAttempt、scopeAttempt、ciAttempt、approvedPlanSha256、scopeSha256、scopeReceiptSha256、approvedAt、expiresAt、owner、principalsSha256、assumptionsAccepted、independenceChecked、grantsProof。principals 摘要以登錄檔中的原鍵序另序列化為上述 JSON 格式。兩項確認均為 true，grantsProof 只能是 false。
4. **獨立簽收。** registrar 驗證授權後，在 CI 建立前簽署 permit.json（schema 為 mask-permit/v1，另含 registeredAt、authorizationSha256）。登錄服務公布最新快照。必須先通過 authorize 才能推送。若 CI 先建立，不能以重跑時間補簽。使用新的提交和新的派工。
5. **重算。** 將未重壓的 GitHub 原件保存為 original.zip。更新登錄快照與外部摘要後使用 prepare。僅將輸出 result 物件依指定格式保存為 result.json，重算 subjectSha256，禁止把回執放入主體。核對器不執行 ZIP 中的程式。
6. **獨立證明審核。** proofReviewer 核對原件後以 pdd-proof 簽署 proof-N.json（N 為審核次序），主體為 result.json。必須逐一核對 identity、caller、contract、domain、assumptions、trust、release、counterexamples、nativeSpec、code、domainMutation、exclusions。合法失敗回執保留 FAIL 或 BLOCKED。將回執送交登錄服務更新 proof，重新取得快照及摘要後執行 verify。
7. **保存與重審。** 可指定受控且已存在的 --ledger-dir，依主體摘要與審核次序排他建立檔案。保存經驗證的四份簽章文件和判定，重送同內容不覆寫，衝突時拒絕。另行保存計畫、範圍、登錄歷史與獨立摘要、原始 ZIP、結果及工作連結。目錄權限與不可刪除保留政策由外部管理。重審提高 N，保留舊紀錄，禁止以舊 PASS 覆蓋新失敗。改提交、政策、任一派工輪次或簽署人時重新核准。

從技能目錄執行，每階段都要換成當時最新的受信登錄資料。

```sh
node scripts/pdd-mask-review.mjs --stage authorize --review-dir "$ROUND" --registry "$STATE" --registry-sha256 "$PIN"
node scripts/pdd-mask-review.mjs --stage prepare --review-dir "$ROUND" --registry "$STATE" --registry-sha256 "$PIN"
node scripts/pdd-mask-review.mjs --stage verify --review-dir "$ROUND" --registry "$STATE" --registry-sha256 "$PIN" --ledger-dir "$LEDGER"
```

[測試](../tests/pdd-authorization.test.mjs)含完整的暫時金鑰、簽署順序與合成正式流程。不得將測試資料當作真實授權。

原始碼儲存庫的本機四角色服務試點（`experiments/pdd-mask/service/README.md`）實測事前簽收、撤銷、重新派工及回執更新。操作端依獨立審核結果代簽，僅限隔離環境。正式身分與可信登錄仍須外部管理。
