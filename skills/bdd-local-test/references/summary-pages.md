# 分頁讀取既有彙總

只需前幾筆未通過項目時，可用 `--limit 5` 代替 `--brief` 的預設三筆。先列情境再列工程項目，略過已通過項目。不可同時要求 `--all-non-passing`。

建立時指定 `--limit` 可一併取得 summary.json 的 sha256。後續用 `parallel-summary --read-summary <summaryPath> --sha256 <sha256> --offset 3 --limit 3` 唯讀下一頁。offset 從零起算，只計未通過列。此查詢不重驗現況，原件變更時停止。

有採認問題時，`--read-summary` 的 offset 與 limit 改以問題列計算，回傳 issues、omitted 並維持退出碼 1。先解決採認問題，不把這份結果當作已通過。讀取時核對格式、各狀態筆數及可審核標記。

沒有採認問題時，加 `--status failed`、`--status blocked` 或 `--status not-run` 精準取回一種狀態。offset 與 omitted 僅計該狀態，counts 保留全案數量。

例如 `parallel-summary --read-summary <summaryPath> --sha256 <sha256> --group A --status blocked --limit 5` 只取 A 組前五筆阻塞。若仍有 omitted，沿用同一組別、狀態及雜湊，以本頁 offset（省略時為零）加已取項目筆數作下一頁起點。

按組複測時，`--read-summary` 可重複加 `--group A --group B`，也能搭配 `--status`。matchedCount 與分頁只計所選範圍，counts 仍是全案。任一組不明或採認問題未排除時停止。

只需安排各組複測時，用 `--read-summary` 搭配雜湊和 `--group-counts`，按組列出四種結果數量。可加 `--group` 限定組別，全案 counts 保留。與明細分頁或狀態篩選分開使用。
