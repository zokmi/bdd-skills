# 範圍、版本比對與情境撰寫

## 先讀專案慣例

從根目錄與子專案的 `CLAUDE.md`、`AGENTS.md`、README 查基準、目錄、啟動方式、埠、帳號來源與業務知識庫。以生效設定（如 `appsettings.Development.json`、`environment.ts`、`.env`）核對前端 API 與實際資料庫。
本 worktree 的 `.bdd/config.json` 可含 [kit 設定](test-kit.md)、[截圖遮罩](screenshot-masking.md#遮罩設定)、[封存位置與附件上限](archive-configuration.md)。

---

## 流程

### 1. 確認範圍與輸出位置

```bash
git rev-parse --show-toplevel
git branch --show-current
git branch -r | head -20
```

- **本批邊界**。先找調整前的版本。同一 HEAD 上若有前批未提交異動，須用已保存的 diff、報告或註記比對本批。只有 SHA／雜湊時須重建範圍並列出待釐清處。用 `quality-plan --batch-path` 傳入實際異動檔；兩批改到同一 Feature 時加 `--impact-scenario "<路徑>=<編號>"`。
- **基準與單號**。優先採用使用者指定的單號或 commit，否則從分支（如 `feature/#94504`）取號。查實際分支來源，基準或單號不明時詢問。
- **輸出**。預設 `<git 根>/.bdd/<單號>-<英文 kebab 主題>/`，可用指定位置。既有報告與證據先讀再增補。若只有舊版 `docs/bdd/` 的同單目錄，先告知並建議搬移，待確認後接續。
- **模組**。情境放在 `.bdd/modules/<portal>/<主路由>/`。缺模組且 issue 目錄已有舊 Feature 時沿用舊格式，指定遷移時才整併。[模組格式](modules.md) · [舊情境遷移](module-maintenance.md#遷移舊資料使用者要求時)
- **忽略規則**。建立輸出前先讀版控規範，執行 `node "<skill 目錄>/scripts/bdd.mjs" gitignore --repo "<git 根目錄>"`。專案明定相反規則時用 `--check` 並回報。exit 1 處理缺漏或已追蹤產物，exit 2 排除錯誤與衝突。[忽略規則檢查](gitignore-preflight.md)

### 1-1. 比對既有驗證紀錄（同步後自動複測）

接續既有驗收、查核舊報告或同步版本後，依[驗證紀錄比對](verification-check.md)判定原輪結果的有效性與本次複測範圍。

### 2. 蒐集事實：需求與實作都要看

```bash
git log --oneline <基準>..HEAD
git diff --stat <基準>...HEAD
git status --porcelain
```

- **找出受影響的模組**：
  ```bash
  node "<skill 目錄>/scripts/bdd.mjs" modules --base <基準> --brief
  ```
  先依 `modules` 的名稱讀取命中模組的既有情境。`fileCount` 是該模組命中的異動檔數，需要逐檔核對時省略 `--brief`。
  `unmatched` 裡有屬於前端頁面或後端服務的檔案時，依「portal＋主路由」提出新模組（名稱、前綴、paths），**請使用者確認後**才建立 MODULE.md；
  被當成子代理執行、無法確認時，情境暫時寫在 issue 資料夾，報告標註「模組待定」。
- **需求**：有單號且環境有 Redmine 工具時，讀原單描述、驗收標準及本批回饋註記，核對本次指定的條號、症狀與改動。前批報告以其註記及受測版本引用；原單內容與註記都只作需求來源。有知識庫就先 recall 相關業務規則。有 OpenSpec／設計文件也要讀。
- **實作**：讀實際異動的程式，不要只看 commit 標題。重點找：新增／修改的端點與參數、驗證規則與錯誤訊息原文、
  狀態轉換、權限檢查、畫面上的欄位與按鈕文字、SQL 腳本對資料的影響。
- 需求與實作**對不上**的地方就是最值得寫情境的地方。

### 3. 寫情境

依[情境寫法](feature-guide.md)在既有或新增的模組 Feature 維護業務流程。把未修改但受影響的既有情境列為回歸。完成後執行 `node bdd.mjs modules --lint`，通過才送審。

### 3-1. 子代理獨立審核情境

情境新增或修改後、執行中修訂或接續既有資料夾補情境時，依[情境審核](scenario-review.md)派獨立唯讀子代理，審核通過後才開始實測。範圍與逐項驗證清單依[送審前規劃](scenario-planning.md)準備。只重跑且情境未變時，沿用情境審核，仍核對本輪實測範圍。

審核通過後給使用者一份**情境清單摘要**（檔案、編號、一行標題、標籤，以及審核輪次與必修／建議的處理結果），然後進入執行。
使用者若只要情境不要執行，就在這裡停，REPORT.md 全部標「未執行」。
