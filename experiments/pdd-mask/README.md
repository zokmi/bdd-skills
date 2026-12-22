# 3C-2 真實遮罩產品試點

本目錄保存兩版 GitHub Actions 原始 ZIP 和當時的計畫、範圍、結果與審核回執。實作在獨立試點分支，沒有將產品改動或工作流程部署到 main。

| 版本 | 原始執行 | 身分與證據 |
| --- | --- | --- |
| [v1](v1/result.json) | [50767359890](https://github.com/zokmi/bdd-skills/actions/runs/50767359890) | Windows 1,296 組，原生規格 4/4、程式 3/3、補強規格 4/4 |
| [v2](v2/result.json) | [50768388602](https://github.com/zokmi/bdd-skills/actions/runs/50768388602) | 相同檢查均通過，空矩形錯誤不再列出輸入路徑 |

```sh
node skills/bdd-local-test/scripts/pdd-mask-review.mjs --stage history --variant v1 --review-dir experiments/pdd-mask/v1
node skills/bdd-local-test/scripts/pdd-mask-review.mjs --stage history --variant v2 --review-dir experiments/pdd-mask/v2
```

指令會查詢 GitHub。兩版原件預計 2027-01-20 到期，失效或無法查詢後不可取得新 VERIFIED。回執保留原始混合換行，勿重新格式化。兩版僅有當時對話授權及獨立代理回執，事後整理的派工不具有正式事前簽章。成功時只列 HISTORICAL，不授予 Proven。

[正式授權與回執管理](../../skills/bdd-local-test/references/pdd-mask-review.md)需新的提交、受信名冊與各角色的獨立簽章。倉庫未配置任何正式金鑰。
