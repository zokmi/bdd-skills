# 還原精簡比對

`--compact-rerun` 的 `rerun` 回執以 `verificationPath`、`roundIndex`、`recorded.head` 及 `roundSha256` 定位原輪。雜湊取自解析後 `JSON.stringify(round)` 的 UTF-8 內容，後續追加輪次仍可讀。

```sh
node "<skill 目錄>/scripts/bdd.mjs" verification-round --expand-rerun "<精簡比對回執.json>"
```

- **完整同步表**　依原序輸出 `source`、`target`、`status`、`subject`。`commitMatches.missing` 列零起算索引，`patch`、`subject` 列 `[索引, 目標 SHA]`。其餘為 `same`，兩端均為原 SHA。重複 SHA 依位置保留。
- **只查例外**　加 `--exceptions-only`，只回上述三類例外及各自在原清單的 `index`，保留原順序與標題。原輪索引、HEAD、雜湊不符，或例外索引重複、越界時，以退出碼 2 停止，重新取得對應紀錄。
