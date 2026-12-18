# 古箏 MCP 部署

部署步驟已併入完整操作手冊 [guzheng-listing-and-delivery.md](guzheng-listing-and-delivery.md)：

| 要做的事 | 章節 |
|---|---|
| 確認方案、建 R2 桶、上傳取樣、部署兩個 Worker | [第 2 節](guzheng-listing-and-delivery.md#2-一次性雲端準備) |
| 輸入 secrets | [第 3 節](guzheng-listing-and-delivery.md#3-你必須親手輸入的-secrets) |
| 部署後的檢查 | [第 5 節](guzheng-listing-and-delivery.md#5-上線前檢查與真端點冒煙檢查) |
| 回復 | [第 9 節](guzheng-listing-and-delivery.md#9-出事時的回復) |
| 限制與尚未真機驗證的項目 | [第 10 節](guzheng-listing-and-delivery.md#10-已知限制與尚未在真機驗證的項目) |

設定檔是 `wrangler.guzheng.jsonc`（Worker `guzheng-mcp`，入口 `mcp/guzheng-commerce/buyer-worker.mjs`）。Aurora 端的轉送說明見 [LICENSING.md](LICENSING.md) 的「轉送古箏商品的通知」。
