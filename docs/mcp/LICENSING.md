# Aurora 雲端 MCP 金鑰授權：創作者操作手冊

雲端 MCP（`mcp/cloud-worker.mjs`，設定檔 `wrangler.mcp.jsonc`）現在要求買家持有金鑰。買家在 Portaly 一次付款後取得一把專屬金鑰；本機 Node 版（stdio／loopback HTTP）不受影響，仍不需要金鑰。設計依據見 `docs/superpowers/specs/2026-12-02-portaly-key-licensing-design.md`。

> 本文件不代表已部署。部署、新增 Durable Object migration、設定網域與寄信服務都是外部寫入，需要創作者另行授權後才能執行。

## 現況總覽

| 項目 | 狀態 |
|---|---|
| 金鑰驗證、額度、管理頁 `/admin`、CSV 匯入補發、寄送金鑰信 | 已實作並有測試 |
| 收信地址轉寄的訂單通知信 | 管線已實作，**但 Portaly 專用解析器尚未實作**（缺真實通知信樣本，見下） |
| 正式部署 | 尚未進行 |

**重要：在 Portaly 專用解析器（Task 8）完成之前，每一封轉寄進來的訂單通知信都會進入管理頁的「待處理」，並寄一封通知信給創作者（`OWNER_EMAIL`），不會自動發金鑰。** 這段期間請用 CSV 匯入發放金鑰（見「日常操作」）。要啟用全自動發放，需要創作者用測試商品實際買一次，提供一封去識別化的新訂單通知信樣本。

## 金鑰如何使用

買家有兩種傳遞方式，兩者同時存在時以標頭為準：

- 建議：`Authorization: Bearer <your-key>`
- 備用（用戶端無法自訂標頭時）：把金鑰放進網址路徑，`https://<your-worker-origin>/mcp/k/<your-key>`

沒有帶金鑰回 HTTP 401，錯誤碼 `KEY_REQUIRED`；金鑰不存在或已停用回 401 `KEY_INVALID`。兩者回應都包含 `purchaseUrl`（即 `PURCHASE_URL`）。路徑形式的金鑰會出現在用戶端設定與可能的代理日誌中，能用標頭就用標頭。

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
npx wrangler@4.133.0 secret put ADMIN_TOKEN --config wrangler.mcp.jsonc
npx wrangler@4.133.0 secret put RESEND_API_KEY --config wrangler.mcp.jsonc
```

| Secret | 用途 |
|---|---|
| `ADMIN_TOKEN` | 管理頁與 `/admin/api/*` 的登入權杖。自行產生一串夠長的隨機字串；與擁有者金鑰分開。未設定時管理 API 回 503 `ADMIN_NOT_CONFIGURED`。 |
| `RESEND_API_KEY` | Resend 寄信 API 金鑰。寄件網域需在 Resend 驗證（SPF／DKIM）。 |

本機開發把這兩個值放 `.dev.vars`（已在 `.gitignore`，不要提交）。

### Vars（`wrangler.mcp.jsonc` 的 `vars`，目前五個全是佔位值 `"set-before-deploy"`）

| Var | 說明 |
|---|---|
| `PURCHASE_URL` | Portaly 商品頁網址。放在 401 回應與金鑰信內。 |
| `MAIL_FROM` | 寄件者，須屬於已在 Resend 驗證的網域，例如 `Aurora <keys@example.com>`。 |
| `OWNER_EMAIL` | 創作者信箱：收通知信（待處理、寄送失敗）。**它必須是負責轉寄 Portaly 通知信的那個信箱**：收信檢查接受信封寄件者為 `ORDER_SENDER` 或 `OWNER_EMAIL`，轉寄的信封寄件者視信箱服務而定，因此兩者都接受。 |
| `ORDER_SENDER` | Portaly 通知信的寄件地址。收信檢查要求信件標頭 `From` 恰好等於它，且只有一個 `From`。 |
| `PUBLIC_ORIGIN` | 對外公開的 https 網址（例如 `https://aurora-mcp.<your-account>.workers.dev` 或自訂網域），用來組出寄給買家的 MCP 網址。若仍為佔位值，收信管線不會寄金鑰，該筆訂單進入待處理（`ISSUE_FAILED`）。 |

這些值不是機密；改完後需重新部署。

### Email Routing（收訂單通知信）

1. 在 Cloudflare 託管的自訂網域啟用 Email Routing（`workers.dev` 不能收信）。
2. 建立收信地址，建議使用不易猜測的別名，例如 `orders-<random>@<your-domain>`，Action 選「Send to a Worker」→ `aurora-mcp`。不建議用容易猜的 `orders@<your-domain>`：在 Task 8 加入驗證標頭（SPF／DKIM／DMARC）檢查之前，標頭 `From` 可被偽造，不易猜測的地址是目前唯一的緩衝。
3. 在 `OWNER_EMAIL` 信箱設定規則，把 Portaly 的新訂單通知信自動轉寄到上述別名。
4. 如前所述，Task 8 完成前這些信都會落到「待處理」並通知你；需要的訂單用 CSV 發放。

### Portaly 商品感謝頁文案

建議放在商品交付／感謝頁：

> 金鑰將寄到您的購買 email，數分鐘內送達；未收到請聯絡 `<OWNER_EMAIL>`。

（以實際聯絡信箱取代；自動發放尚未啟用前，請改成「金鑰將於一個工作天內寄出」之類符合實際流程的說法。）

## 部署前檢查清單

- [ ] `wrangler secret put ADMIN_TOKEN`、`RESEND_API_KEY` 完成
- [ ] `wrangler.mcp.jsonc` 五個 vars 填入真值（`PURCHASE_URL`、`MAIL_FROM`、`OWNER_EMAIL`、`ORDER_SENDER`、`PUBLIC_ORIGIN`）
- [ ] Resend 寄件網域已驗證，SPF／DKIM 通過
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

打開管理頁看「待處理」。每一項要不是用 CSV 補發、改 Email 後重寄，就是確認無需處理後清除。

### CSV 匯入補發（目前的主要發放方式）

1. Portaly 後台下載數位商品買家 CSV，**以「訂單」模式匯出**（含訂單編號）。
2. 管理頁「匯入 Portaly 訂單 CSV」選檔案，按「匯入」。
3. 欄位以標題文字比對：標題含 `訂單編號` 的欄為訂單編號，標題含 `Email` 的欄為買家信箱。檔案大小上限 1,000,000 位元組。
4. 結果會顯示「新發放／略過／拒絕／尚待處理」。
   - 同一訂單編號已發過者一律略過，永遠不會發第二把金鑰；重複匯入同一檔案是安全的。
   - 沒有訂單編號的列不發放，會列入待處理（`CSV_NO_ORDER_ID`）。
   - 錯誤碼 `ORDER_ID_COLUMN_MISSING`：匯出模式或標題文字不對（找不到含 `訂單編號` 的欄），請改用訂單模式匯出。
   - Email 無效的列會列在「拒絕」。
5. Cloudflare Free 方案單次請求的 subrequest 預算有限（程式內預算 45），大批匯入一次處理不完。結果出現 `remaining > 0`（「尚待處理」）時，按「繼續匯入」（等同再次匯入同一份檔案），重複到 `remaining` 為 0 為止。

### 外流金鑰

在清單找到該訂單按「停用」，金鑰立即失效；確認買家身分後可按「重寄」發新金鑰（舊鑰作廢）。其他買家不受影響。

### 寄送失敗

清單中寄送狀態為 failed，或待處理出現 `DELIVERY_FAILED`：先確認 Resend 設定與寄件網域，再按「重寄」。

## 疑難排解

| 現象 | 可能原因 |
|---|---|
| 管理 API 回 503 `ADMIN_NOT_CONFIGURED` | 未設定 `ADMIN_TOKEN` secret |
| 管理 API 回 401 `ADMIN_UNAUTHORIZED` | 權杖錯誤 |
| 買家沒收到信，待處理有 `DELIVERY_FAILED` | `RESEND_API_KEY` 或 `MAIL_FROM` 未設定／網域未驗證 |
| 待處理 `REJECTED_SENDER` | 標頭 `From` 不等於 `ORDER_SENDER`，或信封寄件者不是 `ORDER_SENDER`／`OWNER_EMAIL` |
| 待處理 `UNPARSED` | 解析器沒有取得 email 與訂單編號（Task 8 完成前所有訂單通知信都是這個結果） |
| 待處理 `ISSUE_FAILED` 並註明 `PUBLIC_ORIGIN not configured` | `PUBLIC_ORIGIN` 仍是佔位值 |

## 本機驗證腳本

`mcp/verify-cloud.mjs` 與 `mcp/verify-budget.mjs` 需要金鑰，從環境變數 `AURORA_KEY` 讀取（不接受命令列參數，不會印出或寫入證據檔）。

```
AURORA_KEY=<your-key> node mcp/verify-cloud.mjs http://127.0.0.1:8787/mcp
AURORA_KEY=<your-key> node mcp/verify-budget.mjs http://127.0.0.1:8787/mcp
```

`verify-budget.mjs` 只允許 `127.0.0.1`，預設預期上限 200（全站），可用 `AURORA_EXPECTED_CAP` 覆寫；使用買家金鑰時預期上限是 10。
