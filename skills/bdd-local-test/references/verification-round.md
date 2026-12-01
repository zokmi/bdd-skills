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
