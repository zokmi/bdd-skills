# 單組建立

先建該組 attempt 目錄。--output 用同目錄硬連結發布新檔，保留既有檔。

```sh
node "<skill 目錄>/scripts/bdd.mjs" parallel-plan --plan "<本輪>/approved-plan.json" --template "<組>/template.json" --output "<組>/coordination/attempt-1/assignment.json"
```

不支援硬連結時省略 --output，成功後將 stdout JSON 存入新 attempt。兩種方式均須[全組核對](parallel-bdd-contract.md#派工前核對)。
