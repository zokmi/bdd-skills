# 主代理接續本輪

切換 repo、工作樹或整合後先重查[輸出忽略規則](gitignore-preflight.md)。用原 runId、清單與審核 SHA-256、版本（含未提交快照）、組別和 attempt 對回派工及結果。缺原件先找回，不憑摘要推定通過。以最早未滿足的條件決定下一步。

| 觀察 | 下一步 |
|---|---|
| 範圍、候選或清單變更，或缺獨立 PASS | 有舊驗證紀錄才[比對版本](../../bdd-verification-check/SKILL.md)，釐清受影響項，依[範圍審核](execution-scope-review.md)重新核准。舊結果保留原版。 |
| 仍有組執行中或等相依 | 依[調度](parallel-scheduling.md)核實 active、completed，先派其餘就緒組，不重送原工作。 |
| 組已交付 | 先[採納](parallel-summary.md)。契約或證據缺漏先追原件，未採納不得當成產品失敗或通過。 |
| 採納後只缺服務、測資或權限 | 由原 owner 只補授權缺口，重核目標、狀態及就緒證據。仍缺就記阻塞，其他獨立組繼續。 |
| 已重現失敗 | 依[原因與修正](fix-and-retest.md)處理。先保存失敗證據，勿用重跑覆蓋。 |

重派前核實原 attempt 已結束，重新確認範圍 PASS、版本、環境授權及必要前置。保留舊檔，遞增 attempt，依[派工契約](parallel-bdd-contract.md)核對整輪覆蓋。局部複測只聲明該範圍，完整驗收仍須同版全過。
