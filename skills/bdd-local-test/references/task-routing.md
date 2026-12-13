# 其他交付入口

| 本次交付 | 從哪裡開始 |
|---|---|
| 只合併回 develop | 依[合併檢核](develop-merge.md)在整合候選跑全單元測試或編譯。既有 BDD 結果保留原輪次與 SHA。 |
| 新增或修改 Feature／模組規格 | 依[情境撰寫](../../bdd-scenario-authoring/SKILL.md)交付文件與獨立審核結果；只檢查既有文件則用[情境合規審核](../../bdd-scenario-audit/SKILL.md)。 |
| 只列本批該驗什麼 | 用[選測規劃](../../bdd-test-plan/SKILL.md)交付選入與略過的依據、斷言及缺口。 |
| 新增或修正 Docker／Compose 設定 | 依[Docker 設定](../../bdd-docker-config/SKILL.md)交付檔案與靜態檢查結果。另有實測需求時，以修改後的候選版本接續選測。 |
| 判定舊結果能否沿用 | 在目標 checkout 做[驗證紀錄比對](../../bdd-verification-check/SKILL.md)，保留原輪次與 SHA。 |
| 整理或核對既有報告 | 整理依[報告指引](reporting.md)註明本次未新增實測。判斷證據能否支持結論用[結果報告審核](../../bdd-result-audit/SKILL.md)。查詢或還原歷史 ZIP、預覽清理用[證據封存](../../bdd-evidence-archive/SKILL.md)。 |
| 分析首案準備過久 | 依[準備耗時診斷](preparation-diagnosis.md)從既有紀錄追查等待來源、受影響的組別與情境。 |
