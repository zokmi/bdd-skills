# 依回執選讀驗證輪次

從同一份回執取得 `verificationPath`、零起算的 `roundIndex` 與受測 SHA。寫入回執使用 `head`，含 `commitExceptions` 的比對回執使用 `recorded.head`。在本機執行下列命令，只將 stdout 的結果交給接手者。

```sh
node "<skill 目錄>/scripts/bdd.mjs" verification-round --file "<verificationPath>" --index "<roundIndex>" --head "<受測 SHA>" --part commits
```

填寫版本表時用 `--part result` 讀取該輪時間、repo、分支、基準、四項計數、異動路徑、受測版本快照資訊（`revision`）與備註。

`commits` 保留該輪每筆 commit 的原始順序及欄位，供還原例外對照。`--part scenarios` 讀取情境，`files` 讀取檔案版本、模式、範圍、比較基準（`base` 與 `baseRef`）及異動路徑，`engineering` 讀取工程檢查 ID 與來源。各投影均附 `roundIndex` 與 `head`，舊紀錄缺少的欄位維持省略。省略 `--part` 或指定 `round` 可取得完整單輪。索引或 HEAD 不符時命令以結束碼 2 停止。

## 還原精簡比對

`--compact-rerun` 的 `rerun` 回執以 `verificationPath`、`roundIndex`、`recorded.head` 和 `roundSha256` 識別受測輪次。雜湊取自解析 JSON 後該輪 `JSON.stringify(round)` 的 UTF-8 內容。後續追加輪次仍可讀取原輪。索引、HEAD 或雜湊無法核對時，停止還原並重新取得對應紀錄。

`commitMatches.missing` 列缺少對應的索引。`patch` 與 `subject` 各列 `[索引, 目標 SHA]`。其餘索引代表 `same`，來源與目標均為原 SHA。每個索引指向原清單的一筆，重複的 SHA 也依位置保留。需要完整明細時可執行以下命令。

```sh
node -e "
const read = file => JSON.parse(require('node:fs').readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const { verificationPath, roundIndex, recorded, roundSha256, commitMatches } = read(process.argv[1]);
const round = read(verificationPath).rounds[roundIndex];
if (!Number.isSafeInteger(roundIndex) || roundIndex < 0 || !round || round.head !== recorded.head ||
    require('node:crypto').createHash('sha256').update(JSON.stringify(round)).digest('hex') !== roundSha256)
  throw Error('原輪次與回執不符');
const rows = round.commits.map(({ sha, subject }) => ({ source: sha, target: sha, status: 'same', subject }));
for (const i of commitMatches.missing) Object.assign(rows[i], { status: 'missing', target: null });
for (const status of ['patch', 'subject'])
  for (const [i, target] of commitMatches[status]) Object.assign(rows[i], { status, target });
console.log(JSON.stringify(rows));
" "<精簡比對回執.json>"
```
