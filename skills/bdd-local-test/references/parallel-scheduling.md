# 多組依賴與等待診斷

全組預檢加 `--dispatch-order` 時，通過才附 `dispatchOrder`。第一層可先派，後續組只等各自必要的前置完成，不用等同層全部結束。

批次建立 `--templates` 也可帶 `--dispatch-order`。排序只反映 dependsOn，不代表環境與測資已就緒。成功回執的 `groupIds` 與 `assignments` 或 `assignmentPaths` 同序，直接按組取檔。已取得順序無須為排序重跑預檢。

同一輪重啟派工前，先確認既有組別與 attempt，勿重派仍執行的工作。中途重新預檢全組 `--assignment` 時，可用 `--ready-only` 並按實況重複指定 `--active-group B`、`--completed-group A`。僅將前置交付已核實的組列為完成。回傳可新派的 readyGroups 與仍等前置的 waitingCount，兩者均不含進行中與已完成組。狀態由呼叫端提供，不取代結果審核。

需要查明等待原因才在 `--ready-only` 加 `--show-waiting`。每個等待組的 running 列已派前置，pending 列尚未回報啟動的前置。只列直接相依，已核實完成者省略。

遇到循環時，依錯誤列出的「組別 → 前置組別」查第一條封閉路徑。其他受阻組只列數量。修正後重新核對全組。
