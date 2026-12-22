# 3A 試點｜用 PDD Kit 驗證 C# 場地排程衝突

本例能重現形式化證明，並區分錯誤實作、規格過弱及無法驗證。原生規格變異檢查漏掉三個放寬輸入範圍的版本，加入兩個無效呼叫後才全數攔下。建議下階段先旁路核對證據。bdd-skills v5.11.0 的報告、計數與 `Proven` 限制均維持原狀。

[4A 自動情境查漏基準](coverage/README.md)以同一組 C# 固定答案核對現有兩份 Feature，並推導反方向相接的輸入。

[4B 結果判讀基準](assessment/README.md)以原四列模擬 API 回應和查回，區分產品結果與報告差異。

[4C 測資記憶基準](memory/README.md)用合成帳號和排程驗證 Windows 本機加密、跨程序查回及狀態改變後的失效。

[4D 反例轉回歸基準](regression/README.md)用相同的 C# 對照列，比對完整、刪列及還原後的 Feature。弱契約另外送規格審查。

## 證明範圍

以 [SC-01](../../skills/bdd-scenario-audit/evals/fixtures/schedule/01-rejected.feature) 和 [SC-02](../../skills/bdd-scenario-audit/evals/fixtures/schedule/02-accepted.feature) 建立獨立範例。[Schedule.HasConflict](src/Schedule.cs) 直接供 Release 執行測試與驗證器使用。舊時段為 `[a,b)`，新時段為 `[c,d)`，端點為同一時間軸的 C# `int` 分鐘，兩段都必須有正長度。呼叫端已算好是否同場地。

- 函式契約要求結果等於 `same && !(b <= c || d <= a)`。實作採用兩個嚴格小於比較，允許相接。
- [CommonMinute.Check](src/CommonMinute.cs) 另外驗證業務定義。衝突時必須同場地，且較晚的起點同時屬於兩段。反方向對任意整數分鐘 `t` 驗證，若同場地且兩段都包含 `t`，必然衝突。全程未列舉時間範圍，也沒有假設待證結論。
- [ScheduleSpots](src/ScheduleSpots.cs) 以四組固定答案檢查契約。[執行測試](tests/Program.cs) 另用分鐘集合交集作判準，取端點 0 到 5 所有 15 個有效區間，兩兩配對再分同、異場地，共 450 組。

範例未接產品程式、API 或資料庫。時區轉換、識別碼歸屬、無效輸入的執行期處置、查詢完整性、權限、拒絕後資料不變及併發寫入仍須另驗。

## 測試結果

既有排程為甲 09:00–10:00。下表各版本皆可編譯。差異數只計 450 組，小表四列另驗。反例輸入由測試提供，F* 指出無法證明的性質，未自動產生這些業務時段。

| 版本 | 有辨識力的範例 | 差異數 | F* 結果 |
| --- | --- | ---: | --- |
| 正確實作 | 甲 09:30–10:30 等四列均符合預期 | 0 | 函式、四列斷言與共同分鐘雙向性質均成立 |
| 只看新起點 | 甲 08:30–10:30 完整包含舊時段，卻漏判 | 50 | 無法證明函式後置條件 |
| 相接也算衝突 | 甲 10:00–11:00 被誤判 | 40 | 無法證明函式後置條件 |
| 忽略場地 | 乙 09:00–10:00 被誤判 | 155 | 無法證明函式後置條件 |
| 契約只要求衝突時同場地 | 實作不動，四列執行結果仍正確 | 0 | 函式通過，但無法從弱契約推出四列斷言 |

[對照腳本](controls.sh) 對錯版只檢查函式與四列斷言兩個目標，以便區分失敗位置。這四次 `report` 外層退出碼都是 0，內層 F* 退出碼為 1。腳本同時要求編譯成功、無轉譯診斷、指定模組出現唯一預期的 `ERROR 19`，其他受檢模組成功。僅以 CLI 退出碼判定會漏報。

| 官方 mutate 與 spec-quality | 攔截數 | 結論 |
| --- | ---: | --- |
| 內建規格檢查，plan | 6/9 | FAIL，允許任一段零長度或只要求其中一段有效的三個變異存活 |
| 內建程式檢查，prove | 4/4 | PASS |
| 規格檢查加自訂 `--check`，plan | 9/9 | PASS，沿用同一組變異位置，沒有等價豁免、超時或無法執行的變異 |

[負向案例](probes/OutsideDomain.cs) 分別把舊、新時段設為零長度。兩次呼叫都應因無法滿足前置條件而遭拒。[檢查器](check-domain.mjs) 核對兩個負向模組和三個應通過的模組。偵測到已知的驗證結果改變時回傳 1，未知輸出或工具異常回傳 125。[結果核對](verify-mutations.mjs) 要求完整變異數量及預期存活位置。整支腳本成功代表重現上述結果，包含原生規格檢查的 FAIL。

## 重跑

使用獨立的 glibc Linux x64 環境，具備 Git、Bash、curl、GNU coreutils、Node 與 npm。試點以非 root 帳號執行，使用 `node:24-bookworm`（Node 24.24.0）。在本目錄執行以下命令。首次安裝需連網。專案與工具路徑沿用試點設定，使用無空白的暫存路徑。

```bash
set -euo pipefail
tools=$(mktemp -d)
file=pdd-kit-0.0.14-linux-x64.tar.gz
curl -fL "https://github.com/githubnext/pdd-kit/releases/download/0.0.14/$file" -o "$tools/$file"
echo "6d462302a821f026a0dcdb345d1c297eace6e797ae51c11e7634cc31f365e0ce  $tools/$file" | sha256sum -c -
tar -xzf "$tools/$file" -C "$tools"
npm --prefix "$tools/pdd-kit" ci --omit=dev --ignore-scripts --no-audit --no-fund
npm --prefix "$tools/pdd-kit" run ensure --workspace @githubnext/pdd-kit-natives
mkdir "$tools/bin"
ln -s "$tools/pdd-kit/bin/pdd-kit.mjs" "$tools/bin/pdd-kit"
export PATH="$tools/bin:$PATH"
node --test check-domain.test.mjs
time bash run.sh
```

[run.sh](run.sh) 建立暫存 Git 專案，將產生的 trust gate 納入該專案的本地提交，核對雜湊及 `trust-gate --check`。它會擷取固定版 `knowledge` 的完整 CI 命令，核對 SHA-256 後才執行。版本、CI 內容或輸出格式變更時應重新審查。主工作區不會自動安裝依賴或提交。

開頭的 `Evidence` 路徑會保留暫存專案及原件。`logs/ci.log` 含 F* 結果、Release 來源比對和信任結果，`logs/il.log` 含一般組建的 IL 檢查。`controls/*` 含錯版原始碼及各階段紀錄。`logs/{spec,code,domain}.json` 和同名的 `gate-*.json` 分別保存變異與品質判定。若要重現冷啟動，另開空白容器。

## 試點紀錄

- 2026-12-21 在同一台 Podman 主機的兩個乾淨容器，各自安裝 [PDD Kit 0.0.14](https://github.com/githubnext/pdd-kit/releases/tag/0.0.14) 及 pulse-csharp。使用 .NET SDK 10.0.405、pal-csharp `b569258c78f65366a5591f75f82b558d6f3f52db`、F* `c095e34473bef93c632c80b6db7111b3075626c8` 和 Z3 5.3.0。
- 冷安裝後端分別約 69、78 秒。每個容器網路接收約 451 MB，含 npm 和後端流量，不含基底映像與額外複製進去的 19.5 MB CLI 壓縮檔。後端工具解壓後約 1.3 GiB。最初函式及四列斷言的暖機 CI 約 31、23 秒。完整暖機重跑另包含反例與三輪變異，耗時見本機證據的 `timing.log`。
- 初版將共同分鐘驗證檔放在專案外，單跑 `report` 成功，但完整 CI 指出使用 PalLang 的檔案未納入編譯並中止。移入同一專案後重新執行。F* 快取警告 241、247 會觸發重新檢查。以 CI 退出成功、明列目標模組及 `trust account: justified` 共同判定。
- 主要維護工作是確認時段語意、將共同分鐘寫成兩個方向的斷言、補負向案例及核對版本特定輸出。未獨立計量每次人工修訂耗時。若導入實際產品，應重新確認這些假設與成本。
