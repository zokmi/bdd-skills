# 依回執選讀驗證輪次

從同一份回執取得 `verificationPath`、零起算的 `roundIndex` 與受測 SHA。寫入回執使用 `head`，含 `commitExceptions` 的比對回執使用 `recorded.head`。在本機執行下列命令，只將 stdout 的結果交給接手者。

```sh
node -e "
const [file, indexText, expectedHead, fields] = process.argv.slice(1);
const text = require('node:fs').readFileSync(file, 'utf8');
const { rounds } = JSON.parse(text.replace(/^\uFEFF/, ''));
const index = Number(indexText);
if (!Array.isArray(rounds) || !Number.isSafeInteger(index) || index < 0 ||
    String(index) !== indexText || index >= rounds.length) throw Error('roundIndex 無效');
const round = rounds[index];
if (round.head !== expectedHead) throw Error('受測 HEAD 與回執不符');
if (fields !== 'round' && fields !== 'commits') throw Error('指定 round 或 commits');
console.log(JSON.stringify(fields === 'round' ? round : { roundIndex: index, head: round.head, commits: round.commits }));
" "<verificationPath>" "<roundIndex>" "<受測 SHA>" commits
```

`commits` 保留該輪每筆 commit 的原始順序及欄位，供還原例外對照。需要檔案、情境或工程檢查時，將最後一個參數改成 `round` 以取得完整單輪。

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
