# 古箏 MCP：上架、自動交付與維運手冊

讀者是商品主人本人。照章節順序做，每一步都寫了「在哪裡做、輸入什麼、會看到什麼、看到別的怎麼辦」。

> 古箏 Worker 已上線，2026-12-18 在正式站完成過寫譜、讀回與渲染。第 2、3 節的首次建置步驟，已完成的不要重做（重新部署新版本仍照 2.3）；目前生效的版本以 `deployments status` 為準。帶轉送的 Aurora Worker 與 Portaly 後台的現況這裡沒有查證，操作前請自行核對。尚未在真機驗證的項目集中列在[第 10 節](#10-已知限制與尚未在真機驗證的項目)。

固定名稱（與 `wrangler.guzheng.jsonc`、`wrangler.mcp.jsonc` 一致）：

| 項目 | 值 |
|---|---|
| 古箏 Worker 名稱 | `guzheng-mcp` |
| 古箏 Worker 網址 | `https://guzheng-mcp.xshiujj.workers.dev` |
| 買家的 MCP 端點 | `https://guzheng-mcp.xshiujj.workers.dev/mcp` |
| 古箏管理頁 | `https://guzheng-mcp.xshiujj.workers.dev/admin` |
| Aurora Worker 名稱 | `aurora-mcp` |
| Portaly 古箏商品 ID | `cvZj9DAjdrsyrPYSMOAu` |
| 取樣桶（R2） | `guzheng-private-samples` |
| Wrangler 版本 | `4.133.0`（所有指令都寫成 `npx wrangler@4.133.0 …`） |

所有指令都在 repo 根目錄、PowerShell 執行。

---

## 1. 全貌

```
買家在 Portaly 商品頁付款
        │
        ▼
Portaly 整店 Webhook（全店只有一個網址、一把加密金鑰；維持後台現有設定不動）
        │  通知送到既有的 Aurora Worker 的 /hooks/portaly
        ▼
Aurora Worker（aurora-mcp）
  1. 每個來源位址每分鐘 60 次、內容上限 65,536 位元組
  2. 驗簽章（X-Portaly-Signature）
  3. productId 是 Aurora 商品 → 照舊自己處理（發 Aurora 金鑰）
     productId 是古箏商品   → 原始內容與簽章原樣轉給古箏 Worker（Service Binding）
     其他商品               → 回 200 ignored
        │
        ▼
古箏 Worker（guzheng-mcp）/hooks/portaly
  1. 用同一把加密金鑰再驗一次簽章
  2. 依訂單編號防重：同一張訂單只會有一把金鑰
  3. 建立金鑰，寄金鑰信給買家（Resend）
        │
        ▼
買家把端點與金鑰加進 AI 用戶端
        │  POST /mcp（Authorization: Bearer <金鑰>，或 /mcp/k/<金鑰>）
        ▼
古箏 Worker：驗金鑰 → 七個古箏工具（查能力、建立、作曲與寫譜、改長度、讀譜與驗證、渲染、查渲染結果）
        │  渲染在伺服器完成，取樣從 R2 私有桶讀取
        ▼
買家用同一把金鑰下載 WAV：GET /jobs/<工作編號>/audio，帶 Authorization 標頭（保留一小時）
        │  下載後用 get_render_result 回傳的 sha256 核對檔案；下載中途中斷會留下殘缺的 WAV

退款：Portaly 送 refund 通知 → Aurora 轉送 → 古箏 Worker 停用該訂單金鑰（立即失效）
```

### 兩個 Worker 各自保存什麼

| | Aurora Worker（`aurora-mcp`） | 古箏 Worker（`guzheng-mcp`） |
|---|---|---|
| 訂單與金鑰 | 只有 Aurora 商品的訂單、買家信箱、金鑰雜湊 | 只有古箏商品的訂單編號、買家信箱、金鑰雜湊、狀態、寄送狀態（`KEYS`） |
| 古箏訂單經過時 | **不保存任何東西**；只在日誌留一行 `portaly webhook forwarded: status=<狀態碼>` | 見上 |
| 用量 | Aurora 自己的每日額度 | 每把金鑰每日用量、全站每日額度（`KEYS`、`BUDGET`） |
| 作品 | Aurora 自己的 | 每張訂單一個作品空間，`WORKS` 保存最新版樂譜、版次、內容摘要與推定欄位的依據。舊作首次補存需提供原譜。 |
| 音檔 | Aurora 自己的 | 每次渲染一個物件，WAV 保留一小時後自動刪除（`JOBS`） |
| 取樣 | 無 | R2 私有桶 `guzheng-private-samples`（十個檔） |
| 金鑰明文 | 不保存 | 不保存；只在寄信那一刻存在，重寄就是換發新金鑰 |

兩邊的儲存互不相通：古箏金鑰拿去 Aurora 是 401，反之亦然。

---

## 2. 一次性雲端準備

順序不能換：**先古箏 Worker，再 Aurora**。Aurora 的新設定綁定了 `guzheng-mcp`，那個 Worker 不存在時 Aurora 部署會失敗。

### 2.0 先確認三件事

1. **Cloudflare 方案是 Workers Paid。** 在 Cloudflare 儀表板 → Workers & Pages → 方案（Plans）看。原因：渲染要用到數秒 CPU，Workers Free 每個請求只有 10 毫秒 CPU；`wrangler.guzheng.jsonc` 的 `limits.cpu_ms`（300000，付費方案上限）也只有付費方案能設定。若不是 Workers Paid，先升級再往下做；**不要**為了部署成功把 `limits` 刪掉，那樣買家一渲染就會失敗。
2. **帳號已啟用 R2。** 儀表板 → R2。沒啟用時下一步建桶會被拒絕。
3. **Wrangler 已登入正確帳號。**
   ```powershell
   npx wrangler@4.133.0 whoami
   ```
   會看到你的帳號名稱與 Account ID。沒登入就執行 `npx wrangler@4.133.0 login`，在瀏覽器按允許。

### 2.1 建 R2 桶

```powershell
npx wrangler@4.133.0 r2 bucket create guzheng-private-samples
```

- 預期：訊息說明已建立 `guzheng-private-samples`。
- 桶已存在：會說名稱已被使用，可以直接往下。
- 其他錯誤（例如要求先啟用 R2）：回到 2.0 第 2 點。
- **不要**替這個桶開公開存取或自訂網域；Worker 透過綁定讀取，不需要公開。

### 2.2 上傳十個取樣並核對

取樣放在你本機的私有資料夾（不在 repo，也不可以放進 repo）。以下用 `<取樣資料夾>` 代表它。

1. 上傳前先核對本機檔案：
   ```powershell
   node tools/guzheng/check-samples.mjs '<取樣資料夾>'
   ```
   預期最後一行 `PASS: 10 of 10 files match`，每一列是檔名、位元組數、SHA-256 與 `OK`。資料夾裡其他檔案（例如 `.flac`）會被列為「not part of the bank」，不影響結果，也不要上傳。
   出現 `MISSING`、`WRONG SIZE` 或 `WRONG SHA-256`：停下來，換回正確的檔案再做，**不要上傳**。

2. 上傳（只上傳十個 `.s16le`）：
   ```powershell
   $bank = '<取樣資料夾>'
   Get-ChildItem -LiteralPath $bank -Filter *.s16le | ForEach-Object {
     npx wrangler@4.133.0 r2 object put "guzheng-private-samples/$($_.Name)" --file $_.FullName --remote
   }
   ```
   預期每個檔案一行上傳完成的訊息，共十次。一定要有 `--remote`，沒有的話只會寫進本機模擬儲存。

3. 從雲端下載回來再核對一次：
   ```powershell
   $check = Join-Path $env:TEMP 'guzheng-sample-check'
   New-Item -ItemType Directory -Force -Path $check | Out-Null
   Get-ChildItem -LiteralPath $bank -Filter *.s16le | ForEach-Object {
     npx wrangler@4.133.0 r2 object get "guzheng-private-samples/$($_.Name)" --file (Join-Path $check $_.Name) --remote
   }
   node tools/guzheng/check-samples.mjs $check
   Remove-Item -LiteralPath $check -Recurse
   ```
   預期同樣 `PASS: 10 of 10 files match`。不符就重傳那一個檔案再核對。

十個檔案的名稱、位元組數與 SHA-256 定義在 `mcp/guzheng/samples.mjs`；Worker 每次渲染都會再核對一次，任何一個檔不符就拒絕渲染。

### 2.3 部署古箏 Worker

先看會上傳什麼（不會真的部署）：

```powershell
npx wrangler@4.133.0 deploy --dry-run --config wrangler.guzheng.jsonc
```

預期列出這些綁定，最後一行 `--dry-run: exiting now.`：

```
env.KEYS (KeyStore)                                    Durable Object
env.BUDGET (AdmissionBudget)                           Durable Object
env.JOBS (RenderJob)                                   Durable Object
env.WORKS (GuzhengWorks)                               Durable Object
env.GUZHENG_PRIVATE_SAMPLES (guzheng-private-samples)  R2 Bucket
env.LIMITER (60 requests/60s)                          Rate Limit
```

以及十個環境變數（`PUBLIC_ORIGIN`、`GUZHENG_PRIVATE_ORIGIN`、`PURCHASE_URL`、`PORTALY_PRODUCT_ID`、`MAIL_FROM`、`PRODUCT_NAME`、`PRODUCT_TAG`、`MCP_INSTALL_NAME`、`GUZHENG_MAX_RENDER_FRAMES`、`KEY_MAIL_RENDER_NOTE`）。`GUZHENG_MAX_RENDER_FRAMES` 應為 `2880000`。確認 `MAIL_FROM` 的網域是已在 Resend 驗證過的寄件網域。

真的部署：

```powershell
npm run guzheng:deploy
```

（等同 `npx wrangler@4.133.0 deploy --config wrangler.guzheng.jsonc`。）

- 預期：同樣的綁定清單，接著顯示已上傳、已部署，網址 `https://guzheng-mcp.xshiujj.workers.dev`，以及一個 Version ID。
- 部署完成後，用下面的指令確認目前生效的是哪個版本，把它記下來，回復時用得到：
  ```powershell
  npx wrangler@4.133.0 deployments status --config wrangler.guzheng.jsonc
  ```
  輸出裡 `Version(s):` 那一行，`(100%)` 後面的那串就是目前生效的 Version ID。以後每次重新部署古箏 Worker 之前（例如調整渲染上限），先跑同一個指令記下當時生效的版本。
- 重新部署或回復版本後，當時已連線的 AI 用戶端（你自己的測試端與既有買家）要重新連線。用戶端若還快取舊的工具格式，可能把已經存檔的寫入當成失敗；遇到錯誤先讀回作品確認，再決定要不要重試。
- 錯誤提到 `limits` 或方案：帳號不是 Workers Paid，回到 2.0。
- 錯誤提到找不到 R2 桶：2.1 沒完成。
- 網址的子網域不是 `xshiujj`：登入到別的帳號了，先不要繼續，回到 2.0 第 3 點。

此時 Worker 已上線但還沒有任何 secret，付款通知會回 503，買家端一律 401。照[第 5 節](#5-上線前檢查與真端點冒煙檢查)的「設定 secrets 之前」檢查一次，再做第 3 節。

### 2.4 部署帶轉送的 Aurora Worker

**先做完第 3 節（古箏的 secrets）與第 5 節的檢查，再做這一步。** 這一步之後，古箏商品的通知才會真的送到古箏 Worker。

#### 這次部署會把什麼帶上 Aurora 正式站

**不只是轉送。** 從這個分支部署 Aurora，會把這個分支比 `main` 多出來的所有共用程式一起上線。部署前先自己看一次清單：

```powershell
git fetch origin
git log --oneline --no-merges origin/main..HEAD
git diff --stat origin/main..HEAD -- mcp src wrangler.mcp.jsonc
```

寫這份文件時，會隨 Aurora 上線的變動是：

| 變動 | 檔案 | 對 Aurora 買家的影響 |
|---|---|---|
| 21 弦古箏的創作契約 | `mcp/server.mjs`、`mcp/schemas.mjs`、`src/creation/guzheng/**`、`src/creation/*.js` | Aurora 的 `create_project`、`add_track`、`set_track`、`compose_music`、`validate_project` 多了選用的古箏樂器與技法欄位。沒指定古箏的請求不受影響。 |
| 古箏取樣渲染與私有交付 | `mcp/cloud-worker.mjs`、`mcp/guzheng/**`、`src/dsp/guzheng/**` | Aurora 正式站**不能**渲染古箏：含古箏的 `render_audio` 一律回 `GUZHENG_ACCESS_DENIED`（只有本機開發的 loopback 位址才會渲染）。一般合成器作品的渲染流程不變。 |
| 渲染工作物件支援古箏買家工作 | `mcp/cloud-worker.mjs`（`RenderJob`、`AdmissionBudget`） | 新增的路徑只有古箏 Worker 自己的綁定進得來；Aurora 原有的 `/jobs/*` 與每日額度計算不變。 |
| 授權模組參數化 | `mcp/licensing/mailer.mjs`、`deliver.mjs`、`admin.mjs`、`key-store.mjs` | 沒設定新變數時，金鑰信、管理頁標題與金鑰驗證都與現在相同。 |
| 轉送古箏商品通知 | `mcp/licensing/webhook.mjs`、`wrangler.mcp.jsonc` | Aurora 商品的通知處理不變；多一個綁定 `GUZHENG_WEBHOOK` 與一個變數 `GUZHENG_PRODUCT_ID`。 |
| 靜態網站 | `dist/`（由 `src/creation/**` 產生） | 網站多出數個古箏創作模組的 JS 檔，頁面沒有引用它們；不含音訊。 |

也就是說，Aurora 的工具介面會多出古箏相關的選用欄位，這是 Aurora 買家看得到的變化。若只想上線轉送、不想帶其他變動，就不要從這個分支部署 Aurora，改請工程端另外準備只含轉送的版本。

#### 部署前：記下現在的版本

```powershell
npx wrangler@4.133.0 deployments status --config wrangler.mcp.jsonc
```

這個指令直接顯示目前正在服務的部署。輸出裡 `Version(s):` 那一行，`(100%)` 後面的那串就是目前生效的 Version ID，把它記下來。不要用 `versions list` 的排列順序去猜哪一個是現行版本：上傳過但沒有部署的版本也會出現在那份清單裡。

如果 `Version(s):` 底下列出不只一個版本（各自帶百分比），表示 Aurora 正在分流部署，先停下來弄清楚原因，不要繼續。

回復指令是：

```powershell
npx wrangler@4.133.0 rollback <剛才記下的 Version ID> --config wrangler.mcp.jsonc -m "<原因>"
```

#### 部署

先看會上傳什麼（不會真的部署）：

```powershell
npx wrangler@4.133.0 deploy --dry-run --config wrangler.mcp.jsonc
```

預期綁定清單比以前多兩行：

```
env.GUZHENG_WEBHOOK (guzheng-mcp)                      Worker
env.GUZHENG_PRODUCT_ID ("cvZj9DAjdrsyrPYSMOAu")        Environment Variable
```

真的部署：

```powershell
npm run deploy
```

- 預期：已上傳、已部署與新的 Version ID，也記下來。
- 錯誤提到找不到 `guzheng-mcp`：2.3 還沒做，或部署到不同帳號。

Aurora 的 secrets 不用動。

#### 部署後：Aurora 自己的冒煙檢查

每一項都要過；任何一項不過就用上面的回復指令退回，再查原因。

1. 健康檢查：
   ```powershell
   curl.exe -s -i https://aurora-mcp.xshiujj.workers.dev/health
   ```
   預期 `200`，內容含 `"status":"ok"`。
2. 沒帶金鑰仍被拒絕：
   ```powershell
   curl.exe -s -i -X POST -H "content-type: application/json" -d "{}" https://aurora-mcp.xshiujj.workers.dev/mcp
   ```
   預期 `401`，`"error":"KEY_REQUIRED"`。
3. Aurora 管理頁能登入，金鑰清單與部署前相同，沒有多出古箏訂單。
4. 用一把 **Aurora 金鑰**（你自己的擁有者金鑰即可）在 AI 用戶端重新連線，確認工具清單列得出來，而且是 Aurora 的工具（不是古箏 Worker 的七個）。
5. 建立一個渲染工作：請 AI 用 Aurora 作一段幾秒的合成器音樂（不要指定古箏）並渲染。預期 `render_audio` 回 `queued` 與一個 `renderUrl`（`…/studio.html?job=<編號>`）。
6. 用瀏覽器開 `renderUrl`，依頁面指示在瀏覽器裡完成渲染與上傳。完成後請 AI 查詢結果（`get_render_result`），預期 `artifact-ready` 與 `downloadUrl`；開 `downloadUrl` 能下載並播放 WAV。
7. 確認古箏在 Aurora 上不會被渲染：這一步可以略過；要驗證的話，請 AI 在 Aurora 建立古箏作品並渲染，預期錯誤 `GUZHENG_ACCESS_DENIED`。

---

## 3. 你必須親手輸入的 secrets

> **不得把任何值貼進 repo、設定檔、對話、截圖或工單。** 每個指令都會提示你輸入，輸入時不會顯示在畫面上。值請放在密碼管理器。

全部設在**古箏 Worker**上（`--config wrangler.guzheng.jsonc`）。每設定一個，Cloudflare 會立刻套用，不需要重新部署。

| 名稱 | 用途 | 值從哪裡來 |
|---|---|---|
| `PORTALY_WEBHOOK_SECRET` | 驗 Portaly 通知的簽章 | Portaly 後台商品 Webhook 設定的「加密金鑰」欄，直接複製。**必須與 Aurora 現用的是同一把**（整店只有一把）。不需要更換金鑰。 |
| `RESEND_API_KEY` | 寄金鑰信 | Resend 後台的 API Key。可以與 Aurora 共用同一把，也可以另建一把只給古箏用（方便日後單獨撤銷）。寄件網域必須是 `MAIL_FROM` 的網域並已驗證。 |
| `ADMIN_TOKEN` | 古箏管理頁的登入權杖 | 自己產生一組新的，**不要**與 Aurora 的管理權杖相同。產生方式見下。 |
| `OWNER_EMAIL` | 接收「待處理」「退款已停用」等通知信的信箱 | 你自己的信箱。它是個人資料、repo 是公開的，所以不寫進設定檔。 |

輸入指令：

```powershell
npx wrangler@4.133.0 secret put PORTALY_WEBHOOK_SECRET --config wrangler.guzheng.jsonc
npx wrangler@4.133.0 secret put RESEND_API_KEY --config wrangler.guzheng.jsonc
npx wrangler@4.133.0 secret put ADMIN_TOKEN --config wrangler.guzheng.jsonc
npx wrangler@4.133.0 secret put OWNER_EMAIL --config wrangler.guzheng.jsonc
```

每一個都會提示輸入值，貼上後按 Enter；預期看到成功建立該 secret 的訊息。

產生 `ADMIN_TOKEN` 的值（在自己的終端機執行，複製到密碼管理器後清除畫面）：

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
Clear-Host
```

注意：

- `OWNER_EMAIL` 也可以改在 Cloudflare 儀表板 → `guzheng-mcp` → 設定 → 變數，用一般變數設定（Aurora 就是這樣做的）；`wrangler.guzheng.jsonc` 的 `keep_vars` 會讓部署時保留它。兩種方式擇一即可。
- 漏了 `OWNER_EMAIL`：金鑰照發，但你收不到任何通知信，只能靠管理頁的「待處理」。
- 漏了 `RESEND_API_KEY`：金鑰會建立但寄不出去，進「待處理」`DELIVERY_FAILED`。
- Aurora 那一側不需要新增任何 secret。

---

## 4. Portaly 商品上架

在 Portaly 後台「商品管理」找到商品 `cvZj9DAjdrsyrPYSMOAu`（商品頁網址就是 `wrangler.guzheng.jsonc` 的 `PURCHASE_URL`）。以下欄位名稱以後台實際顯示為準。

| 設定 | 值 | 說明 |
|---|---|---|
| 原價 | NT$490 | |
| 庫存 | 依你的銷售計畫 | 驗收前可先設少量 |
| 啟售開關 | **第 2、3、5 節全部完成後才打開** | 還沒準備好就開賣，買家付了錢收不到金鑰 |
| 使用折扣碼開關 | 驗收期間打開 | 驗收券要靠它才能輸入 |
| 整店 Webhook 網址 | **維持 Portaly 後台現有的網址不動** | 它指向既有的 Aurora Worker，古箏的通知由 Aurora 轉送。改成古箏網址會讓 Aurora 商品收不到通知 |
| 加密金鑰 | 不要更換 | 換了就要同時更新兩個 Worker 的 `PORTALY_WEBHOOK_SECRET` |

驗收券：

- 這是主人自用的驗收券。券碼、折抵金額與使用限制都只存在 Portaly 後台與你自己的紀錄，**不要寫進 repo、文件或對話**（這個 repo 是公開的）。
- 用法：結帳時輸入券碼，應付金額應等於原價減去這張券的折抵金額。
- **驗收成交後立刻到後台停用這張券**，再確認「使用折扣碼開關」是否要維持開啟（沒有其他折扣活動就關掉）。

商品感謝頁或交付說明建議文字：

> 金鑰會寄到你的購買信箱，通常幾分鐘內送達；沒收到請先看垃圾信匣，再與我們聯絡。

---

## 5. 上線前檢查與真端點冒煙檢查

以下用 `curl.exe`（Windows 內建）。每一項都寫了預期的 HTTP 狀態與回應。

### 設定 secrets 之前（做完 2.3 之後）

```powershell
curl.exe -s -i https://guzheng-mcp.xshiujj.workers.dev/health
```
預期 `200`，內容 `{"status":"ok","service":"guzheng-mcp","mcp":"/mcp"}`。
→ 404 或連不上：部署沒成功，或 `workers_dev` 被關掉。

```powershell
curl.exe -s -i -X POST -H "content-type: application/json" -d "{}" https://guzheng-mcp.xshiujj.workers.dev/mcp
```
預期 `401`，`"error":"KEY_REQUIRED"`，並帶 `purchaseUrl`。
→ 503 `PRIVATE_HOST_UNAVAILABLE`：綁定或 `GUZHENG_PRIVATE_ORIGIN` 不對，回頭對照 2.3 的綁定清單。

```powershell
curl.exe -s -i -X POST -H "content-type: application/json" -d "{}" https://guzheng-mcp.xshiujj.workers.dev/hooks/portaly
```
預期 `503`，`{"error":"WEBHOOK_NOT_CONFIGURED"}`。這代表還沒設定 secret 時不會誤收任何通知。

```powershell
curl.exe -s -i https://guzheng-mcp.xshiujj.workers.dev/admin/api/list
```
預期 `503`，`ADMIN_NOT_CONFIGURED`。

### 設定 secrets 之後（做完第 3 節）

```powershell
curl.exe -s -i -X POST -H "content-type: application/json" -d "{}" https://guzheng-mcp.xshiujj.workers.dev/hooks/portaly
```
預期變成 `401`，`{"error":"INVALID_SIGNATURE"}`（沒有簽章的請求被拒絕，而且不會產生待處理項目）。
→ 仍是 503：`PORTALY_WEBHOOK_SECRET` 沒設成功，重做第 3 節。

```powershell
curl.exe -s -i https://guzheng-mcp.xshiujj.workers.dev/admin/api/list
```
預期 `401`，`ADMIN_UNAUTHORIZED`（沒帶權杖）。

用瀏覽器開 `https://guzheng-mcp.xshiujj.workers.dev/admin`：標題是「古箏 MCP 金鑰管理」，貼上 `ADMIN_TOKEN` 登入後，金鑰清單與待處理都是空的。

### 檢查清單

- [ ] 帳號是 Workers Paid（2.0）
- [ ] R2 桶已建立，十個取樣上傳並從雲端下載核對 `PASS`（2.1、2.2）
- [ ] 古箏 Worker 已部署，Version ID 已記下（2.3）
- [ ] 四個 secret 已設定（第 3 節）
- [ ] 上面「之前」「之後」兩組檢查結果都符合
- [ ] Resend 的寄件網域已驗證
- [ ] 已看過 Aurora 這次部署會帶上的變動；Aurora 已重新部署，前後 Version ID 已記下，Aurora 自己的冒煙檢查全過（2.4）
- [ ] Portaly 整店 Webhook 的網址與加密金鑰都沒有動（第 4 節）
- [ ] 商品原價正確、驗收券可用（第 4 節）
- [ ] 做完第 6 節的實際購買驗收後才正式開賣

轉送本身沒辦法用沒有簽章的請求測試（Aurora 會先擋下）；它的第一次真機驗證就是第 6 節的實際購買。

---

## 6. 實際購買驗收

用一個你能收信、且沒用過驗收券的信箱。

1. （建議）另開一個 PowerShell 視窗觀察 Aurora 的日誌，不要把這個視窗的輸出分享出去：
   ```powershell
   npx wrangler@4.133.0 tail aurora-mcp
   ```
2. 打開商品頁，結帳時輸入驗收券。**應付金額應等於原價減去這張券的折抵金額。** 金額不對就先不要付款，回第 4 節檢查原價與券的設定。
3. 完成付款。
4. 觀察：
   - Aurora 日誌出現 `portaly webhook accepted: event=paid productMatches=false`，接著 `portaly webhook forwarded: status=200`。
   - **金鑰信通常在一兩分鐘內寄達**（寄信與通知在同一個請求內完成）。超過 10 分鐘沒收到：看垃圾信匣，再看古箏管理頁（見第 7 節的「沒收到信」）。
5. 信的內容應該有：
   - 主旨「你的 古箏 MCP 金鑰」
   - 一把以 `aur_` 開頭的金鑰
   - 設定方式一：含金鑰的網址 `https://guzheng-mcp.xshiujj.workers.dev/mcp/k/<金鑰>`
   - 設定方式二：網址 `https://guzheng-mcp.xshiujj.workers.dev/mcp` 加標頭 `Authorization: Bearer <金鑰>`
   - 一行 Claude Code 指令（名稱是 `guzheng`）
   - 額度說明（每日 10 次渲染、500 次請求）、單次渲染長度上限（48000 Hz 約 60 秒、24000 Hz 約 120 秒）、下載音檔的方法（優先用 Authorization 標頭；音檔保留一小時）、購買頁網址
   - 信裡不應出現 Aurora 的名稱或網址
6. 古箏管理頁的金鑰清單多一筆：來源 `webhook`、狀態 `active`、寄送 `sent`。Aurora 管理頁**不應**多出任何東西。
7. 把端點加進 AI 用戶端（擇一）：
   - **Claude Code**：直接執行信裡那一行，形如
     ```
     claude mcp add --transport http guzheng https://guzheng-mcp.xshiujj.workers.dev/mcp --header "Authorization: Bearer <金鑰>"
     ```
   - **只能填網址的用戶端**（例如 Claude 桌面版或網頁版的自訂連接器）：貼上信裡「設定方式一」的網址。
   - **用設定檔的用戶端**（例如 Cursor 的 `mcp.json`）：
     ```json
     { "mcpServers": { "guzheng": { "url": "https://guzheng-mcp.xshiujj.workers.dev/mcp", "headers": { "Authorization": "Bearer <金鑰>" } } } }
     ```
   加好後，用戶端應列出七個工具：`get_capabilities`、`create_project`、`resize_project`、`compose_music`、`validate_project`、`render_audio`、`get_render_result`。

   **買家寫譜與讀回**

   1. 讀 `get_capabilities.writing` 的範例與 `noteSchema`。用 `create_project` 建立樂曲，記下 `workId`。用 `compose_music` 送出下列範例，代入自己的作品編號與目前的 `project.revision`。

      ```json
      {
        "workId": "<作品編號>",
        "expectedRevision": 0,
        "notes": [
          {"id":"first","note":62,"beat":0,"dur":0.6,"vel":0.7,"techniques":{"string":11,"damp":{"offsetBeats":0.5,"hand":"left"}}},
          {"id":"next","note":62,"beat":2,"dur":1,"vel":0.7,"techniques":{"string":11,"bend":{"points":[{"offsetBeats":0.5,"cents":100}]}}}
        ]
      }
      ```

   2. 以 `validate_project` 傳入 `{"workId":"<作品編號>","readScore":true}` 可讀回目前的譜與版次。技法在 `project.tracks[0].events[].guzheng`，每個欄位有值、來源和保護狀態。若舊作回 `GUZHENG_ORIGINAL_REQUIRED`，請以 `compose_music` 傳入 `workId`、`restoreScore:true`、`expectedRevision` 與當時最後收到的完整 `project`。舊資料只存摘要，無原譜無法還原。通過身分、版次及雜湊核對才補存，版次維持原值。舊操作帶原譜也能照常使用。
      **同弦餘音**會持續 4.5 秒，音長結束後仍可能在響。這段時間內再用同一弦，前後任一音有按滑、揉弦或需按弦的非空弦音高，就要像範例一樣在前音加 `techniques.damp`。從前音起算，`offsetBeats` 不得超過音長。止音後到下一次撥弦或按弦，取較早者，至少留 0.24 秒。非空弦音高或第 0 拍就開始的按滑會提前 0.065 秒按弦。秒數乘以 BPM 再除以 60 即為拍數。若出現 `string-busy`，請依訊息中的前音 ID 和弦號調整止音，或拉開時間、改弦。
   3. 局部改奏仍用 `compose_music`。例如把 `notes` 換成 `[{"id":"first","techniques":{"pluck":"soft"}}]` 並帶最新版次。相同 ID 只改指定欄位，技法給 `null` 即移除。新 ID 需完整音符。伺服器將整批送入求解器，一次成功只寫一次且版次加一。版次過期、輸入錯誤、無法演奏都不寫入。請按訊息調整指定音的音高、技法或時間後再送。琶音各音用同拍與同一組名，`order` 從 0 起，每級延後 0.15 拍，請預留延遲和音長。已經自行錯開拍點的琶音，另用 `setExpandedArpeggios` 宣告就不再延後（寫法見 `get_capabilities.writing.expandedArpeggios`），宣告隨作品保存，讀回時在 `expandedArpeggios`。
   4. 用最新的 `workId`、原樣 `project` 與相同 `options` 先呼叫 `validate_project` 確認 `conflicts` 為空，再呼叫 `render_audio`。兩者都依 `renderLimits` 檢查含尾音的總長，超限不扣渲染次數。寫譜與讀譜各算一次請求。每日每把金鑰 500 次請求、10 次渲染，UTC 零點重設，音檔保留一小時。

8. 試作一首。對 AI 說：
   > 請用 guzheng 的工具作一首大約 30 秒、「山間夜雨」意境的古箏獨奏，渲染成 WAV，然後把 downloadUrl 給我。
9. 下載 WAV，應能播放並聽到古箏：
   - 建議：`curl.exe -H "Authorization: Bearer <金鑰>" -o guzheng.wav <downloadUrl>`
   - 工具不能設標頭時才用：瀏覽器開 `<downloadUrl>/k/<金鑰>`。這個網址含有金鑰，會留在瀏覽紀錄裡，不要分享。
   - 網頁工具也可以：頁面內的 `fetch` 帶同一個 `Authorization` 標頭抓 `downloadUrl` 即可，任何來源的網頁都行，包括本機檔案與沙盒頁。不要帶 cookie。「網址含金鑰」的形式只給瀏覽器直接開，網頁的 `fetch` 抓不到。
   - **下載後核對檔案**：請 AI 呼叫 `get_render_result` 取得這個工作的 `sha256` 與 `bytes`，再執行 `Get-FileHash guzheng.wav -Algorithm SHA256`，兩者應相同（大小寫不同無妨），檔案大小也應等於 `bytes`。下載若在中途中斷，留下來的會是一個殘缺的 WAV：可能打得開、也播得出前半段，所以不能只靠「能播放」判斷，要以 `sha256` 為準。不相符就重新下載。
10. **上限驗收（第一次上線必做）**。目前部署的單次渲染上限是 2,880,000 個取樣點（含尾音：48000 Hz 約 60 秒、24000 Hz 約 120 秒）。對 AI 說：
    > 請作一首大約 55 秒的古箏曲，用 48000 Hz、24-bit 渲染，把 downloadUrl、bytes 和 sha256 給我。

    再說：
    > 請作一首大約 110 秒的古箏曲，用 24000 Hz、24-bit 渲染，把 downloadUrl、bytes 和 sha256 給我。

    兩首都應成功並能下載播放。順便確認上限有效：請 AI 把 110 秒那首改用 48000 Hz 渲染，預期工具回 `RESOURCE_LIMIT`，訊息列出各取樣率的最長秒數，而且**不扣渲染額度**（管理頁該訂單的今日渲染次數不變）。
11. **並發驗收（第一次上線必做，調高上限後也要重做）**。目的是在真機上找出同時處理多件工作時的記憶體問題。**這個驗收通過只代表風險降低，不能證明安全**：兩件工作會不會落在同一個執行個體（128 MB 是每個執行個體的上限）由 Cloudflare 決定，你沒辦法指定，所以這次通過有可能只是因為它們剛好被分開。可以多做幾次來提高碰上的機會，但做再多次也不是證明。另開一個視窗看日誌（輸出不要分享）：
    ```powershell
    npx wrangler@4.133.0 tail guzheng-mcp
    ```
    - **同時渲染兩首長曲**：開兩個 AI 對話（或兩個用戶端），都用同一把金鑰，各自先作好一首接近上限的曲子（例如第 10 步那兩首），然後在兩邊幾乎同時送出渲染。預期兩邊都回 `artifact-ready`。
    - **同時下載同一個音檔兩次**：
      ```powershell
      $k = [System.Net.NetworkCredential]::new('', (Read-Host '金鑰' -AsSecureString)).Password
      $u = '<downloadUrl>'
      1..2 | ForEach-Object { Start-Job { param($u, $k, $n) curl.exe -s -H "Authorization: Bearer $k" -o "$env:TEMP\gz-$n.wav" -w "%{http_code} %{size_download}`n" $u } -ArgumentList $u, $k, $_ } | Receive-Job -Wait -AutoRemoveJob
      Get-FileHash "$env:TEMP\gz-1.wav", "$env:TEMP\gz-2.wav" -Algorithm SHA256
      Remove-Item "$env:TEMP\gz-1.wav", "$env:TEMP\gz-2.wav"
      Remove-Variable k
      ```
      第一行會提示輸入金鑰，貼上時畫面只顯示星號，不會把金鑰印出來。金鑰仍會以明文留在這個 PowerShell 視窗的變數裡直到最後一行清掉，所以**執行這段時不要錄影、截圖或分享畫面**，做完就關掉這個視窗。

      預期印出兩行 `200 <位元組數>`，位元組數等於渲染結果的 `bytes`；兩個檔案的 SHA-256 都等於 `get_render_result` 回傳的 `sha256`（PowerShell 顯示大寫，大小寫不同無妨）。
    - **判定**：全部成功、日誌裡沒有出現 memory limit 或 exceeded 字樣的錯誤，才算通過。渲染中斷時系統會自動重送音檔或重做，買家端看起來可能完全正常，所以**一定要看日誌，或用第 7 節的分析查詢核對**。出現以下任一種就是沒過：日誌出現 `guzheng render stopped`；渲染工具回 `GUZHENG_RENDER_INTERRUPTED`；請求中斷或回 5xx；下載的位元組數不足或 SHA-256 不符；日誌出現記憶體超限。沒過就照第 10 節「調整渲染上限」把上限調低再重做。
    - **通過之後仍要知道**：依估算，兩件 60 秒 48 kHz 的渲染若落在同一個執行個體，合計會接近 128 MB，仍可能超限（見第 10 節）。上線後若有買家回報 `GUZHENG_RENDER_INTERRUPTED`，就照第 10 節把上限調低。
12. 驗收完成後：**停用驗收券**（第 4 節）。若不打算保留這筆測試訂單，在 Portaly 對它退款，並確認古箏管理頁該筆變成 `disabled`（順便驗證了退款流程）。退款之後**不要**對這筆訂單按「重寄」（見第 8 節）。

---

## 7. 日常維運

### 管理頁登入

`https://guzheng-mcp.xshiujj.workers.dev/admin`，貼上古箏的 `ADMIN_TOKEN`。權杖只留在這個分頁，關閉分頁或按「登出」就清除。

頁面與 Aurora 的管理頁相同，差別只有兩點：標題是「古箏 MCP 金鑰管理」；「產生擁有者金鑰」按鈕在這裡**一定會失敗**（回 `OWNER_KEY_DISABLED`），因為古箏只接受付款訂單的金鑰，這是刻意的。

### 每天看一次

- 「待處理」有沒有項目。
- 金鑰清單有沒有寄送狀態停在 `pending` 或 `failed` 的訂單。

### 「待處理」各種原因與處置

| 原因 | 意思 | 處置 |
|---|---|---|
| `WEBHOOK_SIGNATURE_REJECTED` | 有通知的簽章對不上。同一天只記一次。 | 多半是古箏的 `PORTALY_WEBHOOK_SECRET` 與 Portaly 的加密金鑰不同。重做第 3 節那一項，再對照 Portaly 訂單，漏發的用 CSV 補發。處理完按「清除」。 |
| `WEBHOOK_INVALID_ORDER` | 通知缺訂單編號或買家信箱 | 到 Portaly 查這筆訂單，用 CSV 補發。 |
| `ISSUE_FAILED` | 建立金鑰時失敗（Portaly 會收到 500 並重送） | 先看金鑰清單：已有該訂單且狀態是 `active` 就按「重寄」；沒有才用 CSV 補發。 |
| `DELIVERY_FAILED` | 金鑰已建立但信寄不出去 | 系統會在 5 分鐘、30 分鐘、2 小時、6 小時、12 小時後自動換發並重寄。全部失敗才需要你處理：檢查 Resend 與寄件網域，確認該訂單狀態仍是 `active`，再按「重寄」。 |
| `DELIVERY_UNCONFIRMED` | 金鑰已建立、寄信尚未確認時，Portaly 又送了一次 | 過幾分鐘再看：仍是 `pending`、而且訂單狀態是 `active` 才按「重寄」，已是 `sent` 就清除。 |
| `REFUND_NO_KEY` | 收到退款通知，但這筆訂單沒有金鑰 | 這筆訂單之後不會再自動發金鑰。確認沒有用別的訂單編號補發給這位買家後清除。 |
| `REFUND_FAILED` | 退款通知到了但停用失敗 | 到金鑰清單找到該訂單，手動按「停用」。 |
| `CSV_NO_ORDER_ID` | 匯入的 CSV 有幾列沒有訂單編號 | 補上訂單編號再匯入。 |

### 買家說沒收到信

1. 金鑰清單找該訂單。
2. 找得到：先看狀態。**狀態是 `disabled`（已停用或已退款）的訂單不要按「重寄」**，重寄會把它重新啟用並寄出一把可用的新金鑰。狀態是 `active` 才繼續：確認信箱正確（不對就按「改 Email」），再按「重寄」。重寄會換發新金鑰，舊金鑰立即失效；買家的作品仍跟著訂單，不會消失。
3. 找不到：通知沒進來。先看 Aurora 與古箏兩邊的「待處理」，再用 CSV 補發。

### 買家說下載的音檔打不開或不完整

請買家讓 AI 呼叫 `get_render_result`，拿回傳的 `sha256` 和 `bytes` 與下載到的檔案核對。不相符就是下載中途中斷，留下了殘缺的 WAV；音檔還在保留的一小時內就重新下載，過期了就重新渲染（會再扣一次渲染額度）。

### 買家說網頁工具下載失敗

頁面只顯示 Load failed 或 Failed to fetch、看不到狀態碼，代表瀏覽器擋下了請求。請確認：抓的是回傳的 `downloadUrl` 本身（後面沒有加 `/k/…`），金鑰放在 `Authorization: Bearer <金鑰>` 標頭，沒有另外加其他自訂標頭，也沒有要求帶 cookie。看得到狀態碼時：

| 狀態碼 | 意思 |
|---|---|
| 401 `KEY_REQUIRED` | 沒有帶金鑰。 |
| 403 `GUZHENG_ACCESS_DENIED` | 金鑰不對、不是渲染這件的那把金鑰、工作編號不存在、音檔已過一小時，或網址後面多了 `?…`。服務一律回同一個代碼，不說明是哪一種。 |
| 429 `RATE_LIMIT` | 同一個位址一分鐘內超過 60 次，稍後再試。 |

網頁只能抓下載音檔的網址。MCP 端點、管理頁、付款通知與健康檢查仍拒絕外來網頁。

### 停用與啟用

金鑰清單每一列有「停用」「啟用」。停用立即生效（下一個請求就是 401，已渲染的音檔也無法下載）；啟用後同一把金鑰恢復可用。

**「重寄」也會啟用。** 對已停用或已退款的訂單按「重寄」，等於重新啟用並發一把新金鑰給買家。這是與 Aurora 共用的既有行為，這一版沒有改。所以：已停用或已退款的訂單，除非你確定要讓買家恢復使用，否則不要按「重寄」。

### CSV 補發

1. Portaly 後台匯出買家 CSV：選「訂單」模式、「有效訂單」、只選古箏商品。
2. 管理頁「匯入 Portaly 訂單 CSV」選檔案、按「匯入」。
3. 只有 `商品ID` 等於 `cvZj9DAjdrsyrPYSMOAu` 的列會發放；已經有金鑰的訂單一律略過，重複匯入同一份是安全的。
4. 結果出現「尚待處理」就按「繼續匯入」，直到為 0。

匯入規則、錯誤碼與單筆補發的做法與 Aurora 相同，見 [LICENSING.md](LICENSING.md) 的「CSV 匯入補發」。

### 每日額度（UTC 0 點重置）

| 項目 | 上限 |
|---|---|
| 每把金鑰的 MCP 請求 | 500（超過回 HTTP 429 `KEY_DAILY_REQUESTS`） |
| 每把金鑰的渲染 | 10（超過時渲染工具回錯誤 `KEY_DAILY_JOBS`） |
| 全站渲染 | 200（`DAILY_RENDER_BUDGET`） |
| 全站音訊位元組 | 2,000,000,000 |
| 全站通過驗證的 MCP 請求 | 50,000（`DAILY_REQUEST_BUDGET`） |
| 每個來源位址 | 每分鐘 60 次（HTTP 429 `RATE_LIMIT`） |

這些額度是古箏 Worker 自己的，與 Aurora 分開計算。

- 渲染前會先看全站額度：全站額度不夠時回 `DAILY_RENDER_BUDGET`，**不扣**該金鑰的渲染次數。
- 曲子超過單次渲染上限時回 `RESOURCE_LIMIT`，也不扣。單次上限目前是 2,880,000 個取樣點（含尾音：48000 Hz 約 60 秒、44100 Hz 約 65 秒、24000 Hz 約 120 秒、16000 Hz 180 秒），見第 10 節。
- **每次渲染用到兩個 RenderJob 物件**：一個只計算，完全不碰儲存；算完把音檔交給另一個寫入，後者就是工作編號對應的物件。這樣做是因為計算要好幾秒，期間物件可能被 Cloudflare 換掉，換掉後一碰儲存就會整件失敗。
- **寫入被中斷時只重送音檔，不重算**：最多送 3 次，中間等 0.5 秒與 2 秒，工作編號不變。音檔其實已經存好、只是回應遺失時，直接交付那一份，不會再存一份。每次最多等 30 秒。Cloudflare 的時鐘在運算期間不前進，所以第一次的 30 秒從運算前起算：運算若超過約 28 秒，第一次可能一開始就逾時，由重送補上，日誌會多一行 `store`、`attempt` 為 1。目前正式站看過最長的運算約 14 秒。
- **計算的物件沒有回應，或 3 次都存不進去，才會重算一次**，等待時間大約加倍。重送與重算都只扣一次，買家不用做任何事。重算前會再查一次金鑰：確定無效就拒絕；金鑰庫連續兩次沒有回答就不重算，改記免費名額。
- **重算後仍沒有音檔**，工具回 `GUZHENG_RENDER_INTERRUPTED`，訊息寫明 `It does not count toward your daily renders: your next render before 00:00 UTC is free`。做法是替這把金鑰記一個免費名額：同一個 UTC 日內的下一次渲染先用掉它，當天 10 次已用完也能用，過了 UTC 零點就失效。管理頁的今日渲染次數**不會減少**，免費的那次也不會增加。
  - 每把金鑰每天最多記 10 個免費名額。超過，或名額沒能記下時，訊息改寫 `It used one daily render`，這次就照常計次。
  - 重寄金鑰後，舊金鑰的免費名額不會帶到新金鑰。已退款或停用的金鑰不會重做，也不能使用名額。
- 全站額度每個請求只占一件，重送與重算不另外占用。使用免費名額的渲染照常占用全站額度，全站額度不足時名額會保留。
- 其他失敗（例如技法無法演奏、音符過密）照舊扣一次，不會重做，也不記免費名額。

### 日誌

需要即時觀察時用 `npx wrangler@4.133.0 tail guzheng-mcp`。買家用「網址含金鑰」的方式連線或下載時，金鑰會出現在日誌的網址裡。因此 `wrangler.guzheng.jsonc` 已明確關閉 `observability` 與 `logpush`；**不要在儀表板把 Workers Logs 或 Logpush 打開，也不要分享 tail 的輸出**。

查渲染中斷的原因：在買家重試時開著 tail，找 `guzheng render stopped` 開頭的行。

```text
guzheng render stopped {"stage":"host","attempt":1,"waitedMs":18900,"sampleRate":48000,"bitDepth":24,"frames":2784000,"voicing":"classic","name":"Error","reason":"…","durableObjectReset":true}
```

- `reason` 是 Cloudflare 給的原因，例如提到 memory limit 就是記憶體超限，`its code was updated` 是物件被換成新的執行個體（沒有部署時也發生過）。
- `stage` 說明停在哪裡：
  - `store`：送出音檔沒有成功，`attempt` 是第幾次送。只有 1 或 2 代表重送後成功，買家只多等幾秒。
  - `write`：寫入的物件自己記下的失敗，會和一行 `store` 一起出現。
  - `job`：計算的物件放棄，通常是因為 3 次都存不進去。
  - `host`：這一次計算沒有結果，`attempt` 是第幾次計算。1 和 2 都有時，買家通常會收到中斷訊息；若音檔其實已存好，仍會交付。
  - `credit`：免費名額沒能記下。
- 這一行不含金鑰、信箱、訂單、作品或工作編號。但 tail 的其他欄位（例如請求網址）仍可能含金鑰，所以要回報時只複製這一行。
- 日誌沒有保存，中斷當下沒開 tail 就查不到**原因文字**。有沒有中斷則可以事後查，不必開 tail。Cloudflare 文件寫明，開啟 tail 或儀表板的即時日誌本身就需要更新一次軟體，可能重置正在執行的物件，所以驗收時優先用下面的查法。

事後查中斷次數：用 Cloudflare 的 GraphQL 分析查詢 `durableObjectsInvocationsAdaptiveGroups`，以 `scriptName: "guzheng-mcp"`、RenderJob 的 `namespaceId` 和時段篩選，維度取 `datetime`、`status`、`objectId`，數值取 `requests` 與 `errors`。

- 正常的一次渲染剛好是 2 個物件、各 1 次呼叫，`status` 都是 `success`。之後每查一次結果或下載一次，寫入的那個物件會多 1 次。
- 計算的物件在音檔存好後就結束。`0305c5a9` 這一版會再多開約 20 至 25 秒（執行時間約 32 秒），那是沒有取消的計時器，不是異常。
- `status` 出現 `scriptThrewException` 就是有物件被中斷。同一個物件有失敗又有成功，通常是重送後成功；一次渲染用到 3 個物件，是重算過。
- 再用 `durableObjectsPeriodicGroups` 看 `rowsWritten`：計算的物件必須是 0。
- 資料約晚一兩分鐘出現，而且是抽樣統計；件數少時可以逐筆對，件數多時只能看趨勢。

---

## 8. 退款

- **在 Portaly 退款**：Portaly 送出 `refund` 通知 → Aurora 轉送 → 古箏 Worker 立即停用該訂單的金鑰，並寄通知信到 `OWNER_EMAIL`（主旨「古箏 MCP：訂單已退款，金鑰已停用」）。之後即使 Portaly 重送當初的付款通知，金鑰也不會恢復。
- **私下退款**（銀行轉帳、其他管道，Portaly 不知情）：不會有通知。請到古箏管理頁找到該訂單，**手動按「停用」**。
- 誤停：在管理頁按「啟用」。
- 退款後要確認：管理頁該筆狀態是 `disabled`。
- **已退款或已停用的訂單不要按「重寄」。** 重寄會把訂單改回 `active` 並寄一把可用的新金鑰給買家，等於把退款撤銷了。不小心按了，就立刻再按一次「停用」。

---

## 9. 出事時的回復

依這個順序做，先止血再查原因。

### 9.1 商品先停售

Portaly 後台把古箏商品的啟售開關關掉。這一步最快，而且不影響 Aurora 商品與已經買的人。

### 9.2 回復古箏 Worker 的版本

```powershell
npx wrangler@4.133.0 deployments status --config wrangler.guzheng.jsonc
npx wrangler@4.133.0 rollback <要回去的 Version ID> --config wrangler.guzheng.jsonc -m "<原因>"
```

- 第一個指令顯示現在生效的版本（`Version(s):` 那一行 `(100%)` 後面的 Version ID），先記下來，萬一回復錯了還能回來。
- 「要回去的 Version ID」用你在那次部署之前記下的那一個（2.3）。沒有記到時才用 `npx wrangler@4.133.0 versions list --config wrangler.guzheng.jsonc` 查，並且依每一筆的建立時間與訊息來認，不要依排列順序。
- 預期：顯示已回復到該版本。回復後再跑一次 `deployments status`，確認生效的就是你指定的版本，然後再做一次第 5 節的檢查。
- 注意：每次 `secret put` 也會產生新版本。回到某個 secret 設定之前的版本，那個 secret 在該版本就不存在；回復後請用第 5 節「設定 secrets 之後」的檢查確認，缺了就重新 `secret put`。
- 回復版本不會還原已經寫入的資料（金鑰、作品、用量）。
- 寫譜版與 H 版都沿用現有 `WORKS`，無需新增類別、繫結、設定或資料遷移。所以回復版本本身做得到，但舊版不認得 H 版存下的琶音宣告與指法核對紀錄，回復前先看下面的限制。

#### H 版之後的回復限制

這裡的「H 版」指加入 `natural` 音色、琶音宣告（`setExpandedArpeggios`，讀回時叫 `expandedArpeggios`）與匯入指法核對（`notes[].notation`）的那一版（PR #12）。「舊版」指它之前、`main` 上 `4dad42d` 的版本。「新欄位」指琶音宣告，以及用 `notation` 匯入、`source` 為 `inferred` 的指法；`voicing` 只是渲染選項，不會存進作品。

部署紀錄（由部署的人填；沒填就用上面的 `versions list` 依建立時間與訊息認）：

- H 版部署前的 Version ID（先確認它對應 `4dad42d`）：`________`
- H 版這次部署的 Version ID：`________`

**怎麼決定**

| 狀況 | 做法 |
|---|---|
| 只有 `natural` 的聲音有問題 | 不必回復。請買家渲染時省略 `options.voicing`，就回到預設的 `classic`。 |
| 程式有問題，還沒有買家用過新欄位 | 可以直接回復到「H 版部署前」的版本。 |
| 程式有問題，已有買家用過新欄位，或無法確認 | 優先往前修（修好後部署新版本），不要回復到舊版。 |

- **目前沒有工具能列出哪些作品用過新欄位。** 能確定沒人用過的情況是：管理頁除了你自己的測試訂單外，沒有任何買家金鑰。已經有買家金鑰、又無法逐一向買家確認時，一律當作有人用過。
- 有人用過之後，把「H 版這次部署」的版本當作**最低回復版本**：之後的版本出問題，最多退回到它。
- 不要退到比 `4dad42d` 更早、還沒有寫譜功能的版本，那種版本對作品的下一次寫入只保存摘要。

**退回舊版時，各種資料會怎樣**

| 資料 | 結果 |
|---|---|
| 沒用新欄位的作品、金鑰、訂單、退款、額度 | 安全，照常使用。 |
| 已完成的 `natural` 音檔 | 保留的一小時內仍可下載。舊版無法再渲染 `natural`，帶 `voicing` 的請求會被拒絕，不扣渲染次數。 |
| 用過琶音宣告的作品 | 音符不會遺失。舊版渲染會把已錯開的拍點再延後 `order × 0.15` 拍（例如 1、1.2、1.4 拍變成 1、1.35、1.7 拍），沒有提示，**仍扣一次渲染**。延後超出曲長時，舊版直接拒絕，不扣。舊版讀回不含 `expandedArpeggios`；買家把它原樣帶進請求會被拒絕，不扣渲染次數。 |
| 渲染中斷留下的免費名額 | 沒有這項功能的舊版會忽略它，不影響任何其他資料，也不需要資料遷移。退回期間中斷的渲染不會重做，照舊扣一次；同一個 UTC 日內升回新版，未用的名額仍有效。 |
| 由兩個物件分開計算與寫入的音檔 | 儲存格式與前一版相同，退回 `0d165935` 或升回新版，保留的一小時內都能下載。部署與回復當下正在進行的渲染可能中斷，挑沒有人在渲染的時段做。 |
| 網頁下載音檔（`0305c5a9` 的下一版加入） | 退回 `0305c5a9` 或更早的版本後，網頁的 `fetch` 又會失敗；用 `curl` 帶標頭或瀏覽器直接開仍可下載。音檔與儲存格式不受影響。 |
| 上述作品被舊版改寫過（改音、改長度或演奏指令） | 琶音宣告遺失。升回新版**不會自動恢復**，仍會彈錯時間，要重新宣告：`compose_music` 帶最新版次、完整的 `setExpandedArpeggios` 清單，`notes` 至少放一個音的原值（例如原本的 `vel`；只給 `id` 會被拒絕）。送出後用 `readScore:true` 讀回，看得到 `expandedArpeggios` 才算恢復。看不到代表請求仍由舊版處理，稍後帶最新版次再宣告一次，確認前不要渲染。 |
| 匯入指法的作品被舊版改寫過 | 指法值還在，匯入的核對紀錄遺失，升回新版不會恢復，`notation` 也只能用在空作品、無法重新匯入。在舊版用 `notes` 改過力度、拍點、時值或音高的音，以及升回後才這樣改的音，用 `performance` 改派指法會回 `protected-field`。可用 `notes[].techniques` 直接指定指法，來源會變成使用者。若要交回系統安排，先把該指法設為 `null` 移除，再用 `performance` 指定。 |

舊版只讀譜、驗證或渲染而沒有改寫的作品，升回新版後完整恢復。上表依程式與本機服務層重現，正式站沒有實際回復過。

**已有人用過、又非回復舊版不可時**

1. 先做 9.1 停售（停售不會擋下已經拿到金鑰的買家）。
2. **回復之前**通知買家：暫停編輯與渲染用過新欄位的作品，並趁 H 版還在線上時，用 `validate_project`（`workId`、`readScore:true`）讀回並保存 `expandedArpeggios`。回復後舊版讀不到。
3. 回復版本。
4. 修好後儘快部署新版，先用測試作品宣告並讀回確認看得到 `expandedArpeggios`，再請買家檢查改寫過的作品，需要的重新宣告並同樣讀回確認。

### 9.3 關閉轉送

任一種都可以，效果是 Aurora 不再把古箏通知轉出去（古箏商品的通知會回 200 `ignored`，**Portaly 不會重送**，所以務必先做 9.1）：

- **回復 Aurora 到轉送之前的版本**（2.4 記下的部署前 Version ID）：
  ```powershell
  npx wrangler@4.133.0 rollback <部署前的 Version ID> --config wrangler.mcp.jsonc -m "<原因>"
  ```
- **或**把 `wrangler.mcp.jsonc` 的 `GUZHENG_PRODUCT_ID` 改成 `set-before-deploy` 後 `npm run deploy`。
- **或**在 Cloudflare 儀表板 → `aurora-mcp` → 設定 → 變數，把 `GUZHENG_PRODUCT_ID` 改成 `set-before-deploy` 並儲存（最快；下次從 repo 部署會被設定檔的值蓋回去）。

關閉期間進來的古箏訂單不會自動發金鑰：恢復後用第 7 節的 CSV 補發。

Aurora 自己出問題而原因不明時，用第一種（回復版本），因為它同時撤掉這次部署的所有變動。

### 9.4 已發金鑰如何處置

- 服務只是暫時中斷：不用動金鑰，恢復後照常可用。
- 某一把外流：管理頁「停用」，確認買家身分、也確認這筆訂單沒有退款後，再「重寄」（重寄會重新啟用並換發新金鑰）。
- 要讓所有既有金鑰暫時不能用：目前沒有一鍵開關。停售（9.1）、回復版本（9.2）與關閉轉送（9.3）都只影響新訂單或程式版本，不會讓已發的金鑰失效；要停用就在管理頁逐筆按「停用」，之後逐筆「啟用」即可恢復。
- 需要退款的買家：在 Portaly 退款（第 8 節），金鑰會自動停用。

---

## 10. 已知限制與尚未在真機驗證的項目

### 已在本機驗證（workerd 與 Node，不是 Cloudflare 真機）

- 付款通知：錯誤簽章 401、其他商品不動作、同一訂單只發一把、重送不重發。
- 金鑰：沒有或無效的金鑰 401；有效金鑰可列出七個工具；重寄後舊金鑰失效。
- 作品：建立、作曲、改段落、改長度、讀回；過期版次的重送被拒絕（`REVISION_CONFLICT`），作品不變。
- 渲染與下載：短曲、部署上限邊界（48 kHz 60 秒整、24 kHz 約 104 秒）；超過上限回 `RESOURCE_LIMIT` 且不扣額度；兩首長曲同時渲染、同一音檔同時下載兩次；WAV 格式、長度與 SHA-256 相符。另外把上限調到程式上限後，約 100 秒 48 kHz 24-bit 也能渲染與下載（僅本機）。
- 下載逐塊串流：伺服器一次只讀一個 64 KiB 區塊，每塊送出前都核對摘要；儲存內容被改動、遺失或過期時，下載會被拒絕或中途截斷。
- 網頁下載：在真的瀏覽器（Chromium）裡，一般跨來源頁與沙盒頁（來源為 `null`）都能帶標頭下載，雜湊相符，也讀得到錯誤內容、檔案大小與檔名。改動前同樣的頁面只得到 Failed to fetch。
- 隔離：另一把有效金鑰讀不到別人的作品、渲染狀態與音檔。
- 額度：每把金鑰每日 10 次渲染與 500 次請求分開計算；每個位址每分鐘 60 次；全站額度不足時不扣個人渲染次數，個人額度用完時不動全站額度。
- 退款：立即停用、音檔不可再下載、重送付款通知不會恢復。
- 轉送：兩個 Worker 串接的付款、重送、退款全程；Aurora 商品照舊；目的地失敗回 5xx。

重跑方式見本節最後的「本機重驗」。

### 尚未在 Cloudflare 真機驗證

| 項目 | 風險與說明 |
|---|---|
| 整條真實流程 | Portaly 真實付款 → Aurora 轉送 → 古箏發金鑰寄信，要到第 6 節才是第一次真機執行。 |
| 渲染的 CPU 時間 | 本機量測（Node，13 代 i5）：約 100 秒 48 kHz 24-bit（程式上限附近）約需 4.7 秒 CPU，音符最密的情況約 5.6 秒；部署上限（60 秒 48 kHz）約需 2.3 秒。Cloudflare 的機器速度不同，實際值未知。`limits.cpu_ms` 已設為付費方案上限 300000（5 分鐘），預估有數十倍餘裕。 |
| 渲染的記憶體 | 一個 Worker 執行個體上限 128 MB，而且多個渲染工作可能共用同一個執行個體。單軌曲子的浮點聲道約佔每個取樣點 8 位元組（多軌混音時約 16 位元組），編碼與寫入一次只處理一個 64 KiB 區塊，不再另外持有整個 WAV。本機量測單軌 60 秒 48 kHz 24-bit 的音訊緩衝（不含程式本身）：同時存活的最大量 `classic` 約 41 MB（改版前約 53 MB）、`natural` 約 49 MB（與改版前相同）；完全沒有回收時累計配置 `classic` 約 41 MB（改版前約 81 MB）、`natural` 約 53 MB（改版前約 70 MB）。計算與寫入分開後，同時存活的最大量不變，累計配置每送一次音檔多約 17 MB，都是用完即可回收的 64 KiB 區塊。兩件同時進行、時間完全重疊、又落在同一個執行個體時，加上程式本身仍可能接近或超過 128 MB。本機 workerd 不會強制這個上限，**無法在本機證實**，所以上限先設在保守值。第 6 節的並發驗收也無法強迫兩件工作落在同一個執行個體，通過只代表風險降低，不是安全的證明。 |
| 記憶體超限時買家看到什麼 | 計算的物件在回應前被終止時，系統自動重算一次，成功時買家只會覺得等得比較久。第二次仍被終止才回 `GUZHENG_RENDER_INTERRUPTED`，而且不算每日次數（見第 7 節）。若連買家的請求本身也被終止，買家只會看到連線錯誤，**這種情況不會重做，已扣的一次也不會補回**。 |
| 寫入音檔時的記憶體 | 寫入時重複使用同一個 64 KiB 緩衝，程式不持有完整的 WAV，但計算的物件要把浮點聲道留到對方寫完（60 秒 48 kHz 約 23 MB）。寫入的物件一次只處理一個區塊，儲存層自己佔用多少記憶體，本機看不到，未驗證。 |
| 用戶端中途斷線 | 渲染在單一請求內完成。依 Cloudflare 文件，用戶端斷線後工作可能被取消（`waitUntil` 最多再延 30 秒）。短曲幾乎不受影響；長曲遇到斷線可能白扣一次渲染額度。重算時等待時間大約加倍，AI 用戶端等待工具回應的時限若較短，可能先放棄。 |
| 計算中的物件被換掉後仍能交出音檔 | 這是分開計算與寫入的前提。Cloudflare 文件寫明進行中的請求只要不碰儲存就能做完，公開的執行環境原始碼與正式站的中斷紀錄也相符，但**本機無法重現這種更換，未在真機直接證實**。若不成立，結果與前一版相同：重算一次，仍失敗就給免費名額。 |
| `renderMs` 指標 | 真機上同步運算期間計時器可能不前進，回傳的 `metrics.renderMs` 可能是 0；不影響音檔。 |
| 轉送後的來源位址 | 經 Aurora 轉送的通知沒有買家或 Portaly 的來源位址，古箏端的每分鐘 60 次限流對所有轉送通知共用一個計數。一分鐘超過 60 筆通知時多出的會回 429（Aurora 同樣回 429）；Portaly 是否重送未證實。 |
| Portaly 對非 2xx 的重送行為 | 沒有官方說明可查，未證實。所以每天看「待處理」、漏單用 CSV 補發是必要的。 |
| 回復版本與 secrets 的關係 | 9.2 的注意事項依 Cloudflare 版本機制撰寫，本專案沒有實測。 |
| 手機 Safari 的網頁下載 | 只在本機用 Chromium 與跨來源規則測過，沒有用 iPhone 測過。正式站的回應經過 Cloudflare 後是否仍帶 `content-length`（檔案大小），也要部署後確認。 |

### 單次渲染的限制（哪些長度與格式會被拒絕）

長度都包含尾音（沒指定時尾音 2 秒）。

- **部署上限：2,880,000 個取樣點**（`wrangler.guzheng.jsonc` 的 `GUZHENG_MAX_RENDER_FRAMES`）。換算成最長秒數：

  | 取樣率 | 最長 |
  |---|---|
  | 48000 Hz | 60 秒 |
  | 44100 Hz | 65 秒 |
  | 24000 Hz（預設） | 120 秒 |
  | 16000 Hz | 180 秒 |

  超過時渲染工具回 `RESOURCE_LIMIT`，訊息列出上表並請買家降低取樣率或縮短曲子，**不扣渲染額度**。買家的 AI 也能從 `get_capabilities` 的 `renderLimits` 讀到同一組數字，金鑰信裡也寫了 48000 Hz 與 24000 Hz 的上限。
- 程式內建的預設值也是 2,880,000：`GUZHENG_MAX_RENDER_FRAMES` 沒有設定、或填了不能用的值時，一律用 2,880,000，不會變寬。
- 程式內建的硬上限是 5,400,000 個取樣點（48000 Hz 約 112 秒）。只有設定值是 1 到 5400000 之間的整數時才會照設定值走，所以要高於 2,880,000 一定得明確設定，而且不可能超過硬上限。
- 另外兩個固定限制：內容加尾音最長 180 秒；WAV 最大 32,000,000 位元組。在目前的部署上限下，這兩個都不會先碰到。
- 沒指定時預設 24000 Hz、24-bit。

### 調整渲染上限

上限寫在兩個地方，**要一起改**，否則金鑰信會寫錯：

- `wrangler.guzheng.jsonc` 的 `vars.GUZHENG_MAX_RENDER_FRAMES`（取樣點數，只能是 1 到 5400000 之間的整數，只寫數字）。沒有設定、留空、寫了文字、負數、小數、科學記號、或超過 5400000，都會被當成無效而使用預設的 2880000；無效值不會讓上限變成 5400000。
- 同一個檔案的 `vars.KEY_MAIL_RENDER_NOTE`（金鑰信裡的秒數：取樣點數除以 48000 與 24000，無條件捨去；24000 Hz 那一個最多寫 180）

改完後執行 `npm run test:guzheng`（會檢查兩者一致；記得同步更新測試裡寫的數字），再 `npm run guzheng:deploy`。部署後請 AI 呼叫 `get_capabilities`，確認 `renderLimits.frames` 就是你填的數字；如果顯示 2880000 而你填的是別的值，表示填的值無效，被預設值取代了。

**調高**：只有在第 6 節第 10、11 步於真機全部通過之後才調，而且一次只調一級，每一級都要在真機重做第 6 節第 10、11 步（曲長改成新上限附近）：

| 級 | 取樣點數 | 48000 Hz | 24000 Hz |
|---|---|---|---|
| 目前 | 2880000 | 60 秒 | 120 秒 |
| 第一級 | 4320000 | 90 秒 | 180 秒 |
| 最高 | 5400000 | 112 秒 | 180 秒 |

任何一級沒過就退回上一級。5,400,000 以上需要改程式並重新審查，不是改設定能做到的（填更大的數字只會退回 2,880,000）。

**調低**：上線後有買家回報長曲渲染中斷，或並發驗收沒過，就把數字調低（例如 `1920000`，48000 Hz 約 40 秒、24000 Hz 約 80 秒），同步改金鑰信文字後部署，再重做並發驗收。調低時同樣要用 `get_capabilities` 確認生效：寫錯格式的值會退回 2,880,000，比你想要的寬。

### 其他已知限制

- **需維持含商品 Webhook 功能的 Portaly 付費方案。** 商品 Webhook 是付費方案才有的功能（以後台的提示與官方方案頁為準）。方案降級或取消後，已設定的 Webhook 會繼續送、停送，或只是不能再編輯，**官方沒有明文說明，未證實**。在變更方案或訂閱到期之前與之後，都請到兩邊的管理頁確認通知仍正常（做一筆測試訂單，或至少確認近期訂單都有對應的金鑰）。
- **「重寄」會重新啟用已停用或已退款的訂單**，並寄出一把可用的新金鑰。這是與 Aurora 共用的既有行為，這一版沒有改；操作上的規則見第 7、8 節：已停用或已退款的訂單不要按「重寄」。
- 全站額度與個人額度之間有一個很小的空檔：先看全站額度、再扣個人次數、最後才占用全站額度。只有在另一件渲染剛好在這個空檔占走全站最後一個名額時，買家才會被扣一次而沒有渲染。
- 下載時不再重算整個檔案的 SHA-256，改為逐塊核對渲染時記下的摘要。買家仍可用渲染結果裡的 `sha256` 自行核對下載的檔案。
- 下載中途若音檔到期（保留一小時）、連線中斷或儲存內容異常，下載會中斷，買家手上會留下一個殘缺的 WAV，位元組數少於 `bytes`。下載後應以 `get_render_result` 回傳的 `sha256` 核對檔案，不相符就重新下載或重新渲染。
- **兩件 60 秒 48 kHz 的渲染若落在同一個執行個體，仍可能超過 128 MB。** 單一工作的音訊緩衝約 41 至 49 MB，加上程式本身，兩件完全重疊時合計仍可能接近上限；會不會落在同一個執行個體由 Cloudflare 決定，並發驗收通過也不能排除。發生時系統會自動重算一次，仍失敗買家才會看到 `GUZHENG_RENDER_INTERRUPTED`，這次不算每日次數。買家稍後重試，或降低取樣率、縮短曲子即可；回報變多就照「調整渲染上限」把上限調低。
- **下載途中訂單被退款或金鑰被停用時，當次下載仍會傳完**，下一次請求才被拒絕。金鑰只在每次請求開始時檢查一次。
- 整店只有一個 Webhook：Aurora Worker 故障或被回復到沒有轉送的版本時，古箏訂單就不會自動發金鑰。
- 兩個 Worker 必須使用同一把加密金鑰；在 Portaly 更換金鑰時要同時更新兩邊。
- **Portaly 的簽章只涵蓋通知裡的訂單資料，不涵蓋事件種類，也沒有時間戳**（Portaly 的格式限制，Aurora 既有設計，這一版沒有改）。拿得到任一份已簽章通知原文的人，可以把事件改成退款來停用那筆訂單的金鑰，或重放舊通知。轉送不會暴露原文，日誌只記狀態碼，取得門檻很高。受影響的是那筆訂單的買家；被誤停時在管理頁按「啟用」即可恢復。
- **Aurora 的公開工具說明會提到 `guzheng-21`，但 Aurora 雲端不提供古箏**：在 Aurora 渲染古箏會回 `GUZHENG_ACCESS_DENIED`，作曲回 `GUZHENG_COMPOSITION_UNAVAILABLE`。Aurora 買家可能以為是自己的權限出問題，其實古箏要另外購買古箏 MCP。Aurora 買家不會因此免費用到古箏取樣。這一版沒有改 Aurora 的工具說明。
- **經 Aurora 轉送的通知在古箏端沒有來源位址，全部共用同一個限流計數，合計每分鐘 60 筆。** 超過時古箏回 429，Aurora 原樣回 429；Portaly 收到 429 會不會重送，未證實。外部請求一定帶來源位址，外人耗不到這個計數。平時不受影響；辦大量促銷之前要重新評估，漏掉的訂單用 CSV 補發（第 7 節）。
- 古箏只接受付款訂單的金鑰，沒有擁有者金鑰、試用或免購買入口。你自己要用，也得有一筆訂單（或用 CSV 為自己補發一筆）。
- 金鑰的格式與 Aurora 相同（`aur_` 開頭），但兩邊互不通用。
- 作品紀錄不會自動清除。寫譜版保存每件作品的最新版完整樂譜，儲存用量會隨作品數量和譜面大小增加。退款後紀錄仍留著但無法存取。
- 音檔只保留一小時，過期要重新渲染（再扣一次額度）。
- 已經開始的渲染失敗也扣額度（超過長度上限或全站額度已滿而被拒絕則不扣；被伺服器中斷兩次的見第 7 節），所以開賣前務必先確認第 6 節的渲染能成功。
- **請保留作品編號。** 同一件作品由兩個對話同時修改，後送的舊版會收到 `REVISION_CONFLICT`。若回應遺失或發生衝突，先用 `validate_project` 搭配 `workId` 與 `readScore:true` 讀回最新版本，確認內容後再改。尚未補存的舊作仍需買家提供最後一份完整樂譜。
- `docs/mcp/evidence/source-manifest.json` 是舊的來源清單，這次沒有更新，不能拿來核對目前的檔案。

### 本機重驗

```powershell
npm run test:guzheng
```

買家寫譜可另用下列兩個指令重跑。先確認十個檔案都符合，再執行本機 HTTP 測試，輸出目錄請選專案外的專用資料夾。

```powershell
node tools/guzheng/check-samples.mjs '<取樣資料夾>'
node tools/guzheng/buyer-notes/run.mjs '<取樣資料夾>' '<輸出資料夾>'
```

腳本只連到本機，使用買家 Worker、金鑰檢查、作品與渲染程式。測試身分預先寫入記憶體，Durable Object 儲存與命名空間、取樣桶和限流器使用替身。輸出原曲及兩個對照 WAV、樂譜、拒絕紀錄與波形量測。這些結果無法證明正式站的容量與真人聽感。

不需要任何外部東西就會跑設定、模組、付款、金鑰、隔離、退款與轉送的檢查。其中需要取樣、打包檔或 Miniflare 的測試會顯示為 skipped。要連同 workerd 與真實取樣一起跑：

```powershell
# <工具資料夾> 是一個裝了 wrangler 4.133.0 的資料夾（裡面有 node_modules\wrangler）
node tools/guzheng/pack.mjs --wrangler '<工具資料夾>' --outdir '<輸出資料夾>\guzheng'
node tools/guzheng/pack.mjs --wrangler '<工具資料夾>' --outdir '<輸出資料夾>\aurora' --config wrangler.mcp.jsonc --no-scan
$env:GUZHENG_TEST_BUNDLE = '<輸出資料夾>\guzheng\bundle\buyer-worker.js'
$env:GUZHENG_TEST_AURORA_BUNDLE = '<輸出資料夾>\aurora\bundle\cloud-worker.js'
$env:GUZHENG_TEST_MINIFLARE = '<工具資料夾>\node_modules\miniflare'
$env:AURORA_TEST_GUZHENG_DIRECTORY = '<取樣資料夾>'
npm run test:guzheng
```

`pack.mjs` 用 `wrangler deploy --dry-run` 打包，不登入、不上傳，並檢查打包檔裡沒有試用相關的識別字與音訊內容；結果寫在 `<輸出資料夾>\guzheng\manifest.json`。測試用的簽章金鑰、寄信金鑰與管理權杖都是測試自己產生的假值，信件會被攔截，不會真的寄出。

量測渲染的 CPU 與記憶體：

```powershell
node tools/guzheng/measure-render.mjs '<取樣資料夾>' 100 40
```
