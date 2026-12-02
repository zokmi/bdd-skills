# 派工資源的停止與釋放確認

## 主代理送出要求與核對

主代理發出停止要求時提供唯一 `requestId`、`runId`／`groupId`／`attempt`、`resourceIds` 與原因。核對下方實測組回覆的身分與 requestId，要求的所有資源均須列出且 `released=true`、`testProcessesStopped=true`、結果檔可讀，才可確認已釋放這些資源。代理中斷或無回應時，實查程序與資源並記錄依據。[停止確認範例](../assets/examples/resource-release.json)

## 實測組回覆

核對本輪身分、要求的 `resourceIds`、原因與唯一的 `requestId`。保存當輪結果並停止相關測試程序，依[停止確認範例](../assets/examples/resource-release.json)回傳 `resource-release.json`。逐項如實填寫要求的資源是否已釋放、`testProcessesStopped` 與可讀的 `savedResult` 路徑。不同要求使用各自的 requestId。釋放僅表示本組停止使用該資源。
