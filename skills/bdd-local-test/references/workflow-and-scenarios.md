# 範圍、版本比對與情境撰寫

## 先讀專案慣例

讀根目錄與子專案的 `CLAUDE.md`、`AGENTS.md`、README，確認基準、目錄、啟動方式、埠、帳號來源與業務知識庫。以生效的 appsettings、`environment.ts`、`.env` 等核對前端 API 與實際資料庫。本 worktree 的 `.bdd/config.json` 可含 [kit 設定](test-kit.md)、[截圖遮罩](screenshot-masking.md#遮罩設定)、[封存與附件上限](archive-configuration.md)。

## 流程

### 1. 確認範圍與輸出位置

```bash
git rev-parse --show-toplevel
git branch --show-current
git branch -r | head -20
```

| 要固定的項目 | 判定與處置 |
| --- | --- |
| 基準與單號 | 優先用指定單號或 commit，否則從分支如 `feature/#94504` 取號。查實際分支來源，基準或單號不明再詢問。 |
| 本批 | 先找調整前版本。同 HEAD 有前批未提交異動時，以先前 diff、報告或註記區分本批。只剩 SHA／雜湊則重建範圍、列待釐清處。`quality-plan --batch-path` 傳實際異動檔，兩批改同一 Feature 再加 `--impact-scenario "<路徑>=<編號>"`。 |
| 報告與證據 | 採指定位置或 `<git 根>/.bdd/<單號>-<英文 kebab 主題>/`。既有資料先讀再增補。只有同單舊 `docs/bdd/` 目錄時，先告知並建議搬移，待確認後接續。 |
| Feature | 存於 `.bdd/modules/<portal>/<主路由>/`。缺模組且 issue 目錄有舊 Feature 時沿用，指定遷移才整併。[模組格式](modules.md) · [舊情境遷移](module-maintenance.md#遷移舊資料使用者要求時) |
| 輸出前 | 讀版控規範，再執行 `node "<skill 目錄>/scripts/bdd.mjs" gitignore --repo "<git 根目錄>"`。專案規則相反用 `--check` 並回報。exit 1 處理缺漏或已追蹤產物，exit 2 排除錯誤與衝突。[忽略規則檢查](gitignore-preflight.md) |

### 1-1. 比對既有驗證紀錄（同步後自動複測）

接續驗收、查舊報告或同步版本後，依[驗證紀錄比對](verification-check.md)決定可沿用的結果與複測範圍。

### 2. 蒐集事實：需求與實作都要看

```bash
git log --oneline <基準>..HEAD
git diff --stat <基準>...HEAD
git status --porcelain
node "<skill 目錄>/scripts/bdd.mjs" modules --base <基準> --brief
```

- **模組**　按 `modules` 名稱讀命中情境，`fileCount` 是命中異動檔數，查逐檔明細才移除 `--brief`。前端頁面或後端服務落入 `unmatched` 時，依 portal＋主路由提出名稱、前綴與 paths，經使用者確認才建 MODULE.md。子代理無法確認時暫存 issue 資料夾，報告標「模組待定」。
- **需求**　有單號與 Redmine 工具就讀原單、驗收標準及本批註記，核對指定條號、症狀與改動。原單與註記只作需求來源，引用前批報告附註記、受測版本。有知識庫先 recall 業務規則，也讀適用的 OpenSpec／設計文件。
- **實作**　從實際異動核對端點、參數、驗證規則與錯誤原文、狀態、權限、畫面欄位及按鈕文字、SQL 資料影響。將落差寫入可驗證情境。

### 3. 寫情境

依[情境寫法](feature-guide.md)更新既有或新增的模組 Feature，未修改但受影響者列回歸。`node bdd.mjs modules --lint` 通過才送審。

### 3-1. 子代理獨立審核情境

新增、修改、執行中修訂或接續舊資料夾補寫時，派獨立唯讀子代理[審核情境](scenario-review.md)。依[送審前規劃](scenario-planning.md)準備範圍與逐項清單。只重跑且情境未變可沿用情境審核，仍核對本輪實測範圍。

通過後依檔案交情境清單，每項列編號、一行標題、標籤，附審核輪次與必修／建議處置，再進入實測。只要情境時停在此處，REPORT.md 全部標「未執行」。
