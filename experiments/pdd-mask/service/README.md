# 3C-2 遮罩授權與登錄試點

範圍只有 `MaskRectangles.Render` 呼叫的 `HasArea`，裁切後寬、高皆正才允許繪製。這是必要條件。像素遮蔽、機密完全遮蔽與其他繪圖途徑都在範圍外。所有核對仍維持 `grantsProof: false`、`productApproved: false`，不得授予 Proven。核對契約見[遮罩審核](../../../skills/bdd-local-test/references/pdd-mask-review.md)。

## 信任邊界

四個非 root、無網路、無共享掛載的 Podman 程序各持一把記憶體 Ed25519 私鑰。操作端按核准人的指示與兩位獨立審核者的實際決定代簽。範圍與證明分由 case-review、code-review 審核。每個程序只接受指定用途，登錄程序只信任啟動時綁定的公鑰。操作端持有 Podman 權限，能代表所有角色，必須信任該帳號、宿主、映像、程式、時鐘與證據目錄。此試點不提供真人身分鑑別、金鑰託管或防管理員竄改能力。

只在受控目錄使用單一操作者。拒絕外部提供的根目錄、映像、部署摘要或操作指令。保護部署時取得的摘要，另存核准與獨審紀錄。不可由待驗檔案自取信任根。服務不公開 TCP。操作端以完整容器 ID 和私有 socket 呼叫，核對前後各用新亂數驗簽，拒絕逾時、撤銷或登錄版本變更。快照最長 90 秒，操作端簽發四小時許可，簽署服務的上限為 24 小時。登錄服務要求先撤銷才能再簽收，操作端會在重新簽署前現查上一輪撤銷狀態。任何回執只對當時核對有效。

## 重現流程

從儲存庫根目錄以 Node.js 24、Podman 和具唯讀 GitHub 查詢能力的受控主機操作。事先備妥 Containerfile 指定的本機映像。選用新的空白目錄，勿把權杖寫入命令或檔案。

```powershell
$svc = 'experiments/pdd-mask/service'
$op = "$svc/operator.mjs"
$root = '.test-tools/mask-session'
New-Item -ItemType Directory $root
podman build --network none --pull=never --iidfile "$root/image.id" -f "$svc/Containerfile" $svc
$image = (Get-Content "$root/image.id" -Raw).Trim() -replace '^sha256:', ''
node $op $root $image deploy
```

將部署顯示的摘要記為 `$pin`。工作階段不可共用同一組容器名稱。先建立與已審 v2 同樹的**新提交物件**，確認樹、父提交、工作流程與 GitHub 儲存庫。尚不可移動分支。每項命令均須檢查成功，失敗即停止。各次 PASS 參數僅供轉錄該次獨立審核全部通過的決定，禁止自行推定。若任何項目不通過，停止並撤銷許可。

1. 用 `node "$svc/plan.mjs" $root $commit 1` 建立第一輪。由獨立範圍審核者核對 `attempt1` 中的完整計畫與範圍。收到針對該摘要的決定、確認身分獨立並取得負責人核准後才執行 `node $op $root $pin issue 1 case-review 1 $planHash1 PASS`。要求 AUTHORIZED。
2. 執行 `node $op $root $pin revoke 1`，應出現 REJECTED 及 revoked。用相同提交和輪次 2 重新產生計畫，重新獨審、核准並執行 `node $op $root $pin issue 2 case-review 2 $planHash2 PASS`。以 `node $op $root $pin reject 1` 確認舊許可無效。
3. 在推送前以 `node $op $root $pin authorize 2` 現查。只在 AUTHORIZED 且許可仍有效時以預期舊 SHA 快轉試點分支。這是操作端控制，GitHub 本身不查本機許可。GitHub 工作建立時間必須晚於登錄簽收。
4. 核對成功的 push、提交、工作輪次、原件 ID、ZIP 摘要與工作日誌中 SHA256SUMS 的摘要。將原封 ZIP 存為 `attempt2/original.zip`。執行 `node $op $root $pin select 2 $run $artifact $zipDigest $manifestHash`，ZIP 摘要含 `sha256:` 前綴。選定後不能更換。要求 VERIFIED 與 PENDING。
5. 證明審核者核對原件、授權與 result.json 的 12 項內容。取得明確核准後執行 `node $op $root $pin record 2 code-review 1 $subject PASS`。再審必須重新取得判定，使用相同主體及下一回執輪次。完成兩輪後執行 `node "$svc/replay.mjs" $root $pin`，用副本驗證舊回執與舊質詢失效。
6. 用 `node $op $root $pin verify 2` 重新查詢。只在許可及簽章完整、尚未到期且狀態明確時，才可重試唯讀核對。不得重送寫入猜測結果。控制目錄保留簽章快照與事件，ledger 逐輪保存回執。兩者都需要外部保全。更動提交、信任根或原件須重新派工。

## 中斷與到期

若簽收請求逾時、許可或簽章缺失、寫入結果不明、任一服務重啟或許可已過期，立即停止，禁止推送與沿用舊判定。登錄可能已生效，即使本機沒有收到許可。過期許可不能再用於撤銷或重新派工。依下節保存證據並停止、移除四個舊容器，將舊部署摘要標為失效。改用新目錄、新金鑰及新部署摘要，從第一輪重新獨審、核准與簽收。已觸發 CI 時須另建新提交，禁止追認。

## 結束

使用完畢可撤銷第二輪。停機前保存所需公開證據並比對部署摘要、容器 ID 和名稱。以 `podman stop <已確認的四個容器 ID>` 停止，再以 `podman rm <相同的四個容器 ID>` 移除。停機會遺失私鑰與即時狀態。重啟必須重新部署與核准，歷史快照不可恢復授權。

單元測試使用 `node --test experiments/pdd-mask/service/registry.test.mjs`，不需要存取 Podman 或 GitHub。
