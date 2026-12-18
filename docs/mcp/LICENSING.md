# Aurora 雲端 MCP 金鑰授權：創作者操作手冊

雲端 MCP（`mcp/cloud-worker.mjs`，設定檔 `wrangler.mcp.jsonc`）現在要求買家持有金鑰。買家在 Portaly 一次付款後取得一把專屬金鑰；本機 Node 版（stdio／loopback HTTP）不受影響，仍不需要金鑰。設計依據見 `docs/superpowers/specs/2026-12-02-portaly-key-licensing-design.md`。

> 本文件不代表已部署。部署、新增 Durable Object migration、設定網域與寄信服務都是外部寫入，需要創作者另行授權後才能執行。

## 現況總覽

| 項目 | 狀態 |
|---|---|
| 金鑰驗證、額度、管理頁 `/admin`、CSV 匯入補發、寄送金鑰信 | 已實作並有測試 |
| Portaly 商品 Webhook 自動發金鑰（`POST /hooks/portaly`） | 已上線；2026-12-03 以真實測試訂單驗證，金鑰信自動寄達 |
| 收信地址轉寄的訂單通知信 | 備用管線，Portaly 專用解析器未實作；使用 Webhook 時不需要 |

## Portaly 商品 Webhook（自動發金鑰）

買家付款後，Portaly 把訂單送到 `https://<your-worker-origin>/hooks/portaly`，Worker 驗證簽章與商品 ID 後建立金鑰並寄給買家。同一訂單編號重送不會發第二把。

設定：

1. 產生一組隨機簽章金鑰（方法同下方 `ADMIN_TOKEN`），存進密碼管理器。
2. `npx wrangler@4.133.0 secret put PORTALY_WEBHOOK_SECRET --config wrangler.mcp.jsonc`，貼上該值。
3. Portaly 後台「商品管理」→「設定商品 Webhook」，填入上述網址與同一組簽章金鑰並啟用。

行為：

- `event` 為 `paid` 且 `productId` 等於 `PORTALY_PRODUCT_ID` 才發金鑰；其他商品回 200 但不動作。
- `event` 為 `refund` 時，自動停用該訂單的金鑰並通知 `OWNER_EMAIL`；誤停可在管理頁按「啟用」（按「重寄」也會重新啟用）。這筆訂單還沒有金鑰時，會留下一筆已停用的記錄，之後不會再自動發，並進「待處理」（`REFUND_NO_KEY`）；停用失敗回 500 並進「待處理」（`REFUND_FAILED`），這時請手動按「停用」。只有 Portaly 送出退款通知才會觸發；你自己私下退款給買家時，請手動停用。
- `PORTALY_WEBHOOK_SECRET`、`PORTALY_PRODUCT_ID`、`PUBLIC_ORIGIN` 任一未設定回 503；簽章不符回 401。
- 缺訂單編號或 email 進「待處理」（`WEBHOOK_INVALID_ORDER`）；建立金鑰失敗回 500 並進「待處理」（`ISSUE_FAILED`）。兩者都會通知 `OWNER_EMAIL`。補救：先查金鑰清單，已有該訂單就按「重寄」，沒有才用 CSV 補發（CSV 會略過已存在的訂單）。
- 簽章不符時進「待處理」（`WEBHOOK_SIGNATURE_REJECTED`）並通知一次；該項未清除前，當天不再重複。
- 金鑰已建立但寄信未確認，而 Portaly 又重送時，進「待處理」（`DELIVERY_UNCONFIRMED`）；系統會自動重寄，隔天仍顯示 `pending` 才按「重寄」。
- `X-Portaly-Signature` 是 `JSON.stringify(data)` 的 HMAC-SHA256（hex），見 [Portaly 說明](https://portaly.notion.site/Portaly-Webhook-42514a68630346dca528d5b5bc42df3f)。說明沒有寫 key 的順序，所以也接受 key 排序後的 JSON。若算法仍不符，訂單會被拒絕並出現 `WEBHOOK_SIGNATURE_REJECTED`。排查時用 `npx wrangler@4.133.0 tail aurora-mcp` 觀看，不需啟用 Workers Logs。

### 轉送古箏商品的通知

Portaly 整店只有一個 Webhook，網址指向本 Worker。`GUZHENG_PRODUCT_ID`（`wrangler.mcp.jsonc` 的 `vars`）與 Service Binding `GUZHENG_WEBHOOK`（指向 `guzheng-mcp`）兩者都設定時，簽章正確且 `productId` 等於 `GUZHENG_PRODUCT_ID` 的通知，會連同原始內容與 `X-Portaly-Signature` 原樣轉給古箏 Worker 的 `/hooks/portaly`，本 Worker 不為它發金鑰、不寄信、不留紀錄，並回傳古箏 Worker 的狀態碼。

- 兩把簽章金鑰必須相同：古箏 Worker 會自己再驗一次簽章。
- 古箏 Worker 沒有回應或回 5xx 時，這裡回 5xx（`FORWARD_FAILED`），Portaly 會重送；不會變成 200。
- 任一設定缺少（或 `GUZHENG_PRODUCT_ID` 是 `set-before-deploy`）就不轉送，行為與沒有這項功能時相同：古箏商品的通知回 200 `ignored`。
- 本商品（`PORTALY_PRODUCT_ID`）的通知不受影響；簽章不符、超過大小上限或被限流的請求不會轉送。
- 部署順序：`guzheng-mcp` 必須先存在，本 Worker 才能帶著這個綁定部署。

古箏商品的上架、部署、驗收與回復見 [guzheng-listing-and-delivery.md](guzheng-listing-and-delivery.md)。

## 金鑰如何使用

買家有兩種傳遞方式，兩者同時存在時以標頭為準：

- 可設定標頭的用戶端：`Authorization: Bearer <your-key>`
- 備用（用戶端無法自訂標頭時）：把金鑰放進網址路徑，`https://<your-worker-origin>/mcp/k/<your-key>`

沒有帶金鑰回 HTTP 401，錯誤碼 `KEY_REQUIRED`；金鑰不存在或已停用回 401 `KEY_INVALID`。兩者回應在 `PURCHASE_URL` 已設定為真值時包含 `purchaseUrl`；仍是佔位值時省略。路徑形式的金鑰會出現在用戶端設定與可能的代理日誌中，能用標頭就用標頭。網址尾端可有一個多餘的 `/`（`/mcp/k/<key>/`）。

**平台日誌也會記錄路徑金鑰**：Cloudflare 的 `wrangler tail`、Workers Logs、Logpush 都會記下完整網址，包含 `/mcp/k/<key>`。請不要為此 Worker 啟用 Workers Logs 或 Logpush（若必須啟用，須先遮蔽網址）；`wrangler tail` 的輸出也會顯示路徑金鑰，請勿分享其輸出。

## 額度

| 項目 | 數值（每日，UTC 重置） |
|---|---|
| 每把買家金鑰一般請求 | 500 |
| 每把買家金鑰渲染任務 | 10 |
| 全站渲染任務 | 200 |
| 全站音訊預留位元組 | 2,000,000,000 |
| 全站通過金鑰驗證的 `/mcp` 請求 | 50,000 |

- 擁有者金鑰不受單把金鑰的 500／10 限制，但仍受全站上限。
- `/jobs/*`（瀏覽器渲染頁讀取作品、上傳 WAV）不計入全站請求數，只受每 IP 每分鐘 60 次限流。
- 驗證順序：IP 限流 → 金鑰驗證 → 單把金鑰額度 → 全站額度。被 401 拒絕的請求不扣任何預算，但仍受 IP 限流。
- 超過單把額度回 429（`KEY_DAILY_REQUESTS` 或渲染時 `KEY_DAILY_JOBS`）；全站額度用盡回 `DAILY_REQUEST_BUDGET`／`DAILY_RENDER_BUDGET`。失敗的 job 不退回額度。

## 部署前設定

### Secrets（用 `wrangler secret put`，不得寫進 repo、設定檔或對話）

```
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
npx wrangler@4.133.0 secret put ADMIN_TOKEN --config wrangler.mcp.jsonc
npx wrangler@4.133.0 secret put RESEND_API_KEY --config wrangler.mcp.jsonc
```

第一行用 Node 在你自己的終端機印出一組 256 位元隨機權杖：立刻存進密碼管理器，再清除畫面（`clear` 或 `Clear-Host`）。第二行 `wrangler secret put` 會提示輸入值，從密碼管理器貼上（輸入不回顯）。之後登入管理頁就從密碼管理器取用；不要另存在別處，也不要貼進對話或 repo。更換權杖就是重跑這兩行。

| Secret | 用途 |
|---|---|
| `ADMIN_TOKEN` | 管理頁與 `/admin/api/*` 的登入權杖。自行產生一串夠長的隨機字串；與擁有者金鑰分開。未設定時管理 API 回 503 `ADMIN_NOT_CONFIGURED`。 |
| `PORTALY_WEBHOOK_SECRET` | Portaly 商品 Webhook 的簽章金鑰，兩邊必須相同。 |
| `RESEND_API_KEY` | Resend 寄信 API 金鑰。寄件網域需在 Resend 驗證（SPF／DKIM）。 |

本機開發把這些值放 `.dev.vars`（已在 `.gitignore`，不要提交）。

### Vars（`wrangler.mcp.jsonc` 的 `vars`；佔位值為 `"set-before-deploy"`）

| Var | 說明 |
|---|---|
| `PURCHASE_URL` | Portaly 商品頁網址。放在 401 回應與金鑰信內。 |
| `MAIL_FROM` | 寄件者，須屬於已在 Resend 驗證的網域，例如 `Aurora <keys@example.com>`。 |
| `OWNER_EMAIL` | 創作者信箱：收通知信（待處理、寄送失敗）。**它必須是負責轉寄 Portaly 通知信的那個信箱**：收信檢查接受信封寄件者為 `ORDER_SENDER` 或 `OWNER_EMAIL`，轉寄的信封寄件者視信箱服務而定，因此程式兩者都接受。**此點待驗證**：在 Task 8 取得一封以 Worker 實際收到的樣本（信封寄件者與 Authentication-Results）之前，不能確定實際收到的信封寄件者是哪一個。 |
| `ORDER_SENDER` | Portaly 通知信的寄件地址。收信檢查要求信件標頭 `From` 恰好等於它，且只有一個 `From`。 |
| `PORTALY_PRODUCT_ID` | 本商品在 Portaly 的商品 ID（CSV 的 `商品ID` 欄）。已設定時 CSV 匯入只接受此商品的列，其他商品列拒絕為 `OTHER_PRODUCT`，缺少 `商品ID` 欄則整份拒絕為 `PRODUCT_COLUMN_MISSING`。未設定（仍是佔位值）時匯入仍可運作，但不篩商品，管理頁會顯示警告。 |
| `PUBLIC_ORIGIN` | 對外公開的 https 網址（例如 `https://aurora-mcp.<your-account>.workers.dev` 或自訂網域），用來組出寄給買家的 MCP 網址（收信管線與管理頁的匯入／重寄皆使用；管理頁在未設定時退回目前請求的網址）。若仍為佔位值，收信管線不會寄金鑰，該筆訂單進入待處理（`ISSUE_FAILED`）。 |

這些值不是機密；改完後需重新部署。

### Email Routing（收訂單通知信；使用 Webhook 時可略過）

1. 在 Cloudflare 託管的自訂網域啟用 Email Routing（`workers.dev` 不能收信）。
2. 建立收信地址，建議使用不易猜測的別名，例如 `orders-<random>@<your-domain>`，Action 選「Send to a Worker」→ `aurora-mcp`。不建議用容易猜的 `orders@<your-domain>`：在 Task 8 加入驗證標頭（SPF／DKIM／DMARC）檢查之前，標頭 `From` 可被偽造，不易猜測的地址是目前唯一的緩衝。
3. 在 `OWNER_EMAIL` 信箱設定規則，**只**轉寄寄件者為 Portaly（`ORDER_SENDER`）的新訂單通知信到上述別名。不要設成全部轉寄：Worker 自己寄給 `OWNER_EMAIL` 的通知信（待處理、寄送失敗）若被轉回別名，會形成迴圈並產生更多待處理項目。
4. 如前所述，Task 8 完成前這些信都會落到「待處理」並通知你；需要的訂單用 CSV 發放。

### Portaly 商品感謝頁文案

建議放在商品交付／感謝頁：

> 金鑰將寄到您的購買 email，數分鐘內送達；未收到請聯絡 `<OWNER_EMAIL>`。

（以實際聯絡信箱取代；自動發放尚未啟用前，請改成「金鑰將於一個工作天內寄出」之類符合實際流程的說法。）

## 部署前檢查清單

- [ ] `wrangler secret put ADMIN_TOKEN`、`RESEND_API_KEY`、`PORTALY_WEBHOOK_SECRET` 完成
- [ ] `wrangler.mcp.jsonc` 五個 vars 填入真值（`PURCHASE_URL`、`MAIL_FROM`、`ORDER_SENDER`、`PUBLIC_ORIGIN`、`PORTALY_PRODUCT_ID`）；`OWNER_EMAIL` 只在 Cloudflare 後台設定，不寫進公開 repo（`keep_vars` 會在部署時保留它）
- [ ] Resend 寄件網域已驗證，SPF／DKIM 通過
- [ ] Portaly 商品 Webhook 已設定並啟用（此時 `ORDER_SENDER` 與下一項可略過）
- [ ] 網域 Email Routing 已啟用，別名指向此 Worker，Portaly 通知信轉寄規則就緒
- [ ] 確認將套用 migration `v3`（新增 `KeyStore` Durable Object，另有 `v1` `RenderJob`、`v2` `AdmissionBudget`）：`npx wrangler@4.133.0 deploy --config wrangler.mcp.jsonc --dry-run` 應列出 `KEYS` 綁定
- [ ] 取得創作者的具體部署授權後才執行 `npm run deploy`
- [ ] 部署後立刻打開 `/admin`，登入並產生擁有者金鑰（明文只顯示一次），存入密碼管理器
- [ ] 更新自用工具（例如 Grok）與任何自用 MCP 設定改為帶擁有者金鑰
- [ ] 發佈 Portaly 商品或更新感謝頁文案

**切換影響（設計決定 7）**：上線即強制金鑰，不設過渡期。所有目前不帶金鑰的既有用戶端會立刻收到 401。

## 管理頁 `/admin`

網址 `https://<your-worker-origin>/admin`。登入用 `ADMIN_TOKEN`；權杖只保存在此分頁的 `sessionStorage`，關閉分頁或按「登出」即清除。

- **金鑰清單**：每筆訂單的 email、種類、狀態、來源、寄送狀態與今日用量；不顯示明文。可「停用」「啟用」「重寄」「改 Email」。
- **待處理**：解析失敗、來源不符、寄送失敗、CSV 缺訂單編號等項目；處理後按「清除」。
- **匯入 Portaly 訂單 CSV**：見下節。
- **擁有者金鑰**：按「產生擁有者金鑰」，明文只顯示一次，請立即複製保存。再次產生會讓舊的擁有者金鑰立即失效。

重寄的行為：產生新金鑰、立即作廢舊金鑰，只寄到該訂單原本記錄的 email。要改寄其他地址，先按「改 Email」修改再重寄。

## 日常操作

### 每天

打開管理頁看「待處理」，也看金鑰清單有沒有寄送狀態停在 `pending` 的訂單（超過一天仍未寄出就按「重寄」；已停用的訂單不要按，重寄會重新啟用）。每一項要不是用 CSV 補發、改 Email 後重寄，就是確認無需處理後清除。

### CSV 匯入補發（Webhook 漏單時使用）

> 第一次有 Webhook 訂單後，匯入前先核對 CSV 的「訂單編號」與金鑰清單的訂單編號是否相同；若不同，匯入會替同一買家再發一把。

1. Portaly 後台下載買家 CSV，**以「訂單」模式匯出**，篩選選「有效訂單」，且只選本商品。訂單模式的欄位為：訂單編號、成立時間、狀態、商品ID、商品名稱、金額、幣別、Email、姓名、電話。匯出的狀態與商品篩選是選填的，沒篩就會含失敗／退款訂單與其他商品，所以務必設定 `PORTALY_PRODUCT_ID`，並在**第一次真實匯出時核對 `狀態` 欄實際出現的字串**（程式只拒絕含 退款／失敗／取消／refund／failed／cancel 的值，其他值一律視為有效；若實際字串不同，請依實況調整後再大量匯入）。
2. 管理頁「匯入 Portaly 訂單 CSV」選檔案，按「匯入」。
3. 欄位以標題文字比對：標題含 `訂單編號` 的欄為訂單編號，標題含 `Email` 的欄為買家信箱，標題含 `商品ID` 與 `狀態` 的欄用於篩選。檔案大小上限 1,000,000 位元組。
4. 結果會顯示「新發放／略過／拒絕／尚待處理」。
   - 同一訂單編號已發過者一律略過，永遠不會發第二把金鑰；重複匯入同一檔案是安全的。
   - 沒有訂單編號的列不發放，會列入待處理（`CSV_NO_ORDER_ID`）。
   - 錯誤碼 `ORDER_ID_COLUMN_MISSING`：匯出模式或標題文字不對（找不到含 `訂單編號` 的欄），請改用訂單模式匯出。
   - Email 無效的列會列在「拒絕」。
   - `OTHER_PRODUCT`：該列 `商品ID` 不等於 `PORTALY_PRODUCT_ID`（先於訂單編號去重，所以多商品訂單中屬於本商品的那一列仍會發放一次）。`PRODUCT_COLUMN_MISSING`：已設定 `PORTALY_PRODUCT_ID` 但 CSV 沒有 `商品ID` 欄。`STATUS_NOT_EFFECTIVE`：`狀態` 欄含退款／失敗／取消字樣。
   - 回應含 `productFilter`（是否有套用商品篩選）與 `undelivered`（金鑰已建立但寄送失敗的筆數，需到待處理重寄）；管理頁在 `productFilter` 為 false 時顯示警告。
5. Cloudflare Free 方案單次請求的 subrequest 預算有限（程式內預算 45），大批匯入一次處理不完。結果出現 `remaining > 0`（「尚待處理」）時，按「繼續匯入」（等同再次匯入同一份檔案），重複到 `remaining` 為 0 為止。

### 手動發放單一訂單

目前沒有手動發放單筆的專用功能。要為單一訂單發放，做一份只有一列的 CSV（標題列加一列，至少含 `訂單編號` 與 `Email` 欄；已設定 `PORTALY_PRODUCT_ID` 時也要有 `商品ID` 欄且值相符），用「匯入 Portaly 訂單 CSV」匯入即可。

### 外流金鑰

在清單找到該訂單按「停用」，金鑰立即失效；確認買家身分後可按「重寄」發新金鑰（舊鑰作廢）。其他買家不受影響。

### 寄送失敗

清單中寄送狀態為 failed，或待處理出現 `DELIVERY_FAILED`：系統會在 5 分鐘、30 分鐘、2 小時、6 小時、12 小時後自動換發新金鑰並重寄；買家已經在用的金鑰不會被換掉。全部失敗才會再通知你（通知也走 Resend，Resend 整個失效時收不到，請看管理頁的待處理），這時先確認 Resend 設定與寄件網域，再按「重寄」。需要設定 `PUBLIC_ORIGIN`；上線這項功能之前的訂單不會自動重寄。

## 疑難排解

| 現象 | 可能原因 |
|---|---|
| 管理 API 回 503 `ADMIN_NOT_CONFIGURED` | 未設定 `ADMIN_TOKEN` secret |
| 管理 API 回 401 `ADMIN_UNAUTHORIZED` | 權杖錯誤 |
| 買家沒收到信，待處理有 `DELIVERY_FAILED` | `RESEND_API_KEY` 或 `MAIL_FROM` 未設定／網域未驗證 |
| 待處理 `REJECTED_SENDER` | 標頭 `From` 不等於 `ORDER_SENDER`，或信封寄件者不是 `ORDER_SENDER`／`OWNER_EMAIL` |
| 待處理 `UNPARSED` | 解析器沒有取得 email 與訂單編號（Task 8 完成前所有訂單通知信都是這個結果） |
| 匯入回應 `PAYLOAD_TOO_LARGE`／HTTP 413（管理頁顯示「CSV 檔案超過 1,000,000 位元組」） | CSV 超過 1,000,000 位元組，請拆檔 |
| 待處理 `ISSUE_FAILED` 並註明 `PUBLIC_ORIGIN not configured` | `PUBLIC_ORIGIN` 仍是佔位值 |

## 本機驗證腳本

`mcp/verify-cloud.mjs` 與 `mcp/verify-budget.mjs` 需要金鑰，從環境變數 `AURORA_KEY` 讀取（不接受命令列參數，不會印出或寫入證據檔）。

先以不回顯的方式把金鑰放進環境變數，不要把金鑰寫在命令列（會進 shell 歷史）：

```
# bash
read -s AURORA_KEY; export AURORA_KEY
node mcp/verify-cloud.mjs http://127.0.0.1:8787/mcp
node mcp/verify-budget.mjs http://127.0.0.1:8787/mcp
```

```
# PowerShell
$s = Read-Host -AsSecureString 'AURORA_KEY'
$env:AURORA_KEY = [System.Net.NetworkCredential]::new('', $s).Password
node mcp/verify-cloud.mjs http://127.0.0.1:8787/mcp
node mcp/verify-budget.mjs http://127.0.0.1:8787/mcp
```

`verify-budget.mjs` 只允許 `127.0.0.1`，預設預期上限 200（全站），可用 `AURORA_EXPECTED_CAP` 覆寫；使用買家金鑰時預期上限是 10。
