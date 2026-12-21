# 3B 選用｜核對 GitHub Actions 來源與受測提交

這是 [PDD 旁路核對](pdd-evidence.md) 的附加檢查。適用 GitHub.com 上的獨立 C# 排程試點，限 GitHub 託管 Linux x64、單一分支的 `push`、直接定義的 workflow 和 Release 組建。僅執行既有本機命令時不連網。

**`VERIFIED` 只表示本輪原件、提交與預審 CI 來源一致。** 它不驗證提交簽章，也無法替代工作流程安全審查、形式化驗證器或產品驗收。結果仍保留原生規格檢查的 FAIL，固定 `grantsProof: false`，禁用 `Proven`。

## 事前固定來源

由受測專案的審核者另存以下結構的 UTF-8 JSON，無 BOM、兩格縮排、LF 及單一結尾換行。範例為測試資料，需換成實際獲准的值。將整份檔案的 SHA-256 放在獨立受控紀錄，與原件分開取得。

```json
{
  "schema": "bdd-pdd-github/v1",
  "repository": "example/schedule",
  "repositoryId": 314,
  "branch": "main",
  "workflowId": 222,
  "workflowPath": ".github/workflows/proof.yml",
  "workflowBlob": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "scopeSha256": "fbc1f8aca1d055fabf8449902630a2af30aad0bdc93e2a2df2bb95427c08cac3"
}
```

- 倉庫名稱須含擁有者。數字 ID 使用 GitHub 的 repository ID 與 workflow ID。以 `git rev-parse "<獲准提交>:.github/workflows/proof.yml"` 取得流程檔的 Git blob ID。它與執行時的提交 SHA 是兩個欄位。
- `scopeSha256` 綁定原有 3B 範圍檔。受測專案根目錄須包含範圍檔列出的來源、規格和測試。禁止版控 `.pdd-kit`、其子項或連結。Pal.Annotations 等組件須由預審步驟依固定版本和雜湊安裝。來源樹若含額外的專案輸入或共用組建設定，先另審相容性。
- 預審工作流程時，核對固定版本的 action、外部工具、取證程式、來源路徑與上傳步驟。取證與上傳必須由受信任的步驟控制，避免待驗程式改寫紀錄。禁止直接採信 ZIP 內的來源規則、重新計算的核准值或自述的 API 回應。

## 受測 CI 要產生的原件

在可信工作流程設定 `PDD_BUILD_CONFIGURATION=Release`，並用同一變數指定 `dotnet build --configuration "$PDD_BUILD_CONFIGURATION"`。建置前的 `expectedConfiguration` 僅記錄預期設定。核對器另查實際 CI 的 `compared` 紀錄，確認 palcs 與 Release 使用相同的三個 C# 輸入。

1. 在乾淨的受測倉庫根目錄 checkout 本次 `GITHUB_SHA`。安裝工具與產生檔案之前，從固定版本的可信位置執行本倉庫 `experiments/pdd-schedule/3b/capture-checkout.mjs`。將輸出存於工作樹外，失敗即停止。範例為 `node "$TRUSTED_TOOLS/capture-checkout.mjs" > "$RUNNER_TEMP/checkout.json"`。它會讀取實際 HEAD 與來源樹，拒絕暫存、未追蹤、忽略及跳過檢查的檔案。CI 環境變數見 [GitHub 變數參考](https://docs.github.com/en/actions/reference/workflows-and-actions/variables)。
2. 在同一提交執行 3A 的 Release 建置、完整證明、信任、反例及變異檢查。沿用已審的 0.0.14 原件格式，`environment.log` 第四行須記錄實際受測提交。3A 的本機 `run.sh` 會建立暫存提交，不能直接把它的結果改標為受測提交。[實測工作流程](https://github.com/zokmi/bdd-skills/blob/2b744a7456681cf63220dca4643f0eb1a2067437/.github/workflows/pdd-schedule.yml) 僅在 `codex/pdd-schedule-3b` 執行，未加入主分支或發布流程。
3. 將上一步原件與 `checkout.json` 放入本輪子目錄，例如 `run1/`。將取證紀錄也列入 `run1/SHA256SUMS`，格式為小寫 SHA-256、兩個空格及 `./checkout.json`。以乾淨的上層目錄作為上傳來源，保留 ZIP 內的 `run1/` 前綴。使用名稱 `pdd-<run ID>-<attempt>-<子目錄名>`，例如 `pdd-12345678901-2-run1`。不要先壓一層 ZIP。
4. 另行記錄本次 run ID、最新 attempt、artifact ID、受測完整提交與清單原始 SHA-256。從核准的 GitHub 來源取得原始 artifact ZIP。重新壓縮的 ZIP 無法沿用 GitHub 的摘要。

## 唯讀核對

在原 [3B 指令](pdd-evidence.md) 使用原始 ZIP，另加五個參數。任何一個參數出現即要求完整 CI 核對。以下為受測專案的參數範例，請以獨立核准或取得的值替換環境變數。

```sh
node "$BDD/scripts/pdd-evidence.mjs" \
  --source "$PROJECT" --scope "$SCOPE" --scope-sha256 "$SCOPE_SHA256" \
  --evidence "$ARTIFACT_ZIP" --run run1 --commit "$TESTED_SHA" --manifest-sha256 "$MANIFEST_SHA256" \
  --ci-policy "$POLICY" --ci-policy-sha256 "$POLICY_SHA256" \
  --ci-run-id "$RUN_ID" --ci-attempt "$ATTEMPT" --ci-artifact-id "$ARTIFACT_ID"
```

`BDD` 指向已安裝的 `bdd-local-test` 目錄，`PROJECT` 指向獨立取得的受測來源。私有倉庫可由執行環境透過 `PDD_GITHUB_TOKEN` 注入只讀 Actions 與 Contents 的憑證。不要寫入參數、檔案或報告。核對器只對固定的 `api.github.com` 發送 HTTPS GET，拒絕重新導向。

| 核對 | 要求 |
| --- | --- |
| [執行及指定 attempt](https://docs.github.com/en/rest/actions/workflow-runs) | 來源倉庫與 head 倉庫、工作流程 ID 和路徑、分支、事件、提交與樹一致，已成功完成。最後再次核對最新 attempt，拒絕舊輪次。 |
| [原件](https://docs.github.com/en/rest/actions/artifacts) | ID、名稱、所屬執行、時間、大小與 GitHub 提供的摘要均吻合。API 的原件資料未直接列出 attempt，另以包內紀錄、名稱和時間交叉比對。摘要與解析使用同一份 ZIP 位元組。 |
| [來源樹](https://docs.github.com/en/rest/git/trees) | GitHub 回傳完整樹，工作流程 blob 符合預審值，範圍內每個檔案的 Git blob 與已核對的本機和封存來源均相符。 |

成功時 JSON 同時列出 `ciIdentity: VERIFIED`、核准規則指紋及 `ci` 來源明細。缺參數、無權限、逾時、原件缺失或過期回傳 `BLOCKED`。跨倉庫、PR、錯版、錯誤來源、工作失敗或原件不符回傳 `REJECTED`。兩者都保留 `UNVERIFIED`。舊 3A 原件沒有取證紀錄，只能使用本機模式。
