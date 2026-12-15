---
name: bdd-environment-prepare
description: 準備或盤點本機 BDD 服務，判定可否共用、驗證 Docker 設定並交付就緒證據。只改設定用 bdd-docker-config。
---

# 準備 BDD 環境

讀專案規則與受測工作樹的 .bdd/config.json。按首案列必要端點、版本與依賴。只盤點或待審時限靜態設定與既有紀錄，列待核實項，勿宣稱就緒。純工程且無服務需求即止。

1. 依[環境確認](../bdd-local-test/references/environment-confirmation.md)核對授權、實際路由、租戶及資料範圍。不連未核實目標。實測須範圍 PASS，單獨準備只做明確授權的服務操作，不含測資寫入、遷移或重置。
2. 由 owner 依[沿用與就緒條件](../bdd-local-test/references/service-startup.md)逐服務核對產物、設定與端點。啟動中等原 owner，已相容即共用。容器須驗有效設定。缺口才按[啟動指引](../bdd-local-test/references/service-launch.md)預設使用 Docker Compose，只有衝突且需並存才多開。
3. 已派工交[首案回執](../bdd-local-test/references/preparation-receipts.md)。交付資源 ID、owner、實際版本與網址、借用狀態及脫敏證據位置。標明可開跑與仍阻塞的情境、原因及待辦。就緒不代表驗收通過。交代自有服務的釋放責任，勿停止借用服務。
