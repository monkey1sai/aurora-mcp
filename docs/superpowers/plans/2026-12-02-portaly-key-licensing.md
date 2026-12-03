# Portaly 金鑰授權 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 雲端 MCP 只接受有效金鑰；Portaly 每筆訂單自動（通知信）或半自動（CSV）發出一把專屬金鑰並寄給買家；創作者有管理頁。

**Architecture:** 新增 `mcp/licensing/` 模組群與一個 SQLite Durable Object `KeyStore`（單一實例 `idFromName('keys')`，序列化所有金鑰與每把金鑰的每日計數）。`mcp/cloud-worker.mjs` 在 `/mcp` 前加驗證，並新增 `email` handler 與 `/admin` 路由。寄信用 Resend HTTP API。

**Tech Stack:** Cloudflare Workers、Durable Objects（SQLite）、Email Routing／Email Worker、Resend API、`node:test`、Web Crypto（`crypto.subtle`）。

**Spec:** `docs/superpowers/specs/2026-12-02-portaly-key-licensing-design.md`

## Global Constraints

- Node 22、ESM、不新增 npm 依賴（用 Web Crypto、`fetch`、手寫 CSV 與 MIME 解析）。
- 金鑰明文不得存入 storage、不得出現在任何回應（除發放／重新產生當下的那一次）、錯誤訊息或 `console.*`。只存 SHA-256 hex。
- 金鑰格式：`aur_` + 32 bytes 隨機的 base64url（無 padding）。
- 額度：買家金鑰每日（UTC）500 requests、10 jobs；擁有者金鑰跳過單把限制。全站每日 200 jobs、2,000,000,000 bytes、50,000 requests。
- 金鑰來源：標頭 `Authorization: Bearer <key>` 優先，否則路徑 `/mcp/k/<key>`。
- 驗證順序：IP 限流 → 金鑰驗證 → 單把金鑰額度 → 全站額度。401 不扣任何預算。`/jobs/*` 只受 IP 限流，不計任何每日請求數。
- 一筆 `orderId` 只有一筆金鑰紀錄；自動來源（`email`、`csv`）不得建立第二筆或覆蓋既有金鑰。email 一律 `trim().toLowerCase()`。
- 重寄 = 輪替：新金鑰取代舊金鑰（舊鑰立即失效），只寄到紀錄中的 email。
- Secrets（創作者自己設定，不寫入 repo）：`ADMIN_TOKEN`、`RESEND_API_KEY`。Vars：`PURCHASE_URL`、`MAIL_FROM`、`OWNER_EMAIL`、`ORDER_SENDER`（允許的通知信寄件者，可為網域）。
- 不執行 `npm run deploy`、不設定 DNS／Email Routing／secrets：這些是外部寫入，交由創作者授權後操作。
- 本機 Node（stdio／loopback HTTP）行為不變。

## Review Focus

1. 金鑰放在路徑時，任何錯誤回應與 MCP handler 看到的 URL 都不含金鑰 → Task 3 測試。
2. 標頭與路徑同時帶不同金鑰時以標頭為準；標頭是無效金鑰時不回退用路徑 → Task 3 測試。
3. Excel 另存過的 CSV（UTF-8 BOM、CRLF、含逗號的引號欄位）仍能正確解析 → Task 5 測試。
4. 金鑰已建立但寄信失敗 → 紀錄 `delivery: 'failed'`，出現在管理頁待處理，可重寄；重送同一通知信不會產生新金鑰 → Task 4 測試。
5. 金鑰被停用後同一天內下一個請求立即 401；跨 UTC 日計數重置 → Task 2 測試。

---

### Task 1: 金鑰基本函式

**Files:**
- Create: `mcp/licensing/keys.mjs`
- Test: `mcp/test/licensing-keys.test.mjs`

**Interfaces:**
- Produces:
  - `generateKey(): string` — `aur_` + 43 字元 base64url。
  - `hashKey(key: string): Promise<string>` — 64 字元小寫 hex SHA-256。
  - `extractKey(request: Request): { key: string|null, source: 'header'|'path'|null, mcpUrl: string }` — `mcpUrl` 為移除 `/k/<key>` 後的同源 `/mcp` URL（保留 query）。
  - `normalizeEmail(s: string): string`
  - `safeEqual(a: string, b: string): Promise<boolean>` — 比較兩者 SHA-256，長度無關。

- [ ] **Step 1: Write the failing tests**

```js
test('generateKey format and uniqueness', () => {
  const a = generateKey(), b = generateKey();
  assert.match(a, /^aur_[A-Za-z0-9_-]{43}$/); assert.notEqual(a, b);
});
test('hashKey is stable hex', async () => {
  assert.equal(await hashKey('aur_x'), await hashKey('aur_x'));
  assert.match(await hashKey('aur_x'), /^[0-9a-f]{64}$/);
});
test('extractKey prefers header over path and strips path key', () => {
  const r = new Request('https://h/mcp/k/aur_PATH?x=1', { headers: { authorization: 'Bearer aur_HEAD' } });
  assert.deepEqual(extractKey(r), { key: 'aur_HEAD', source: 'header', mcpUrl: 'https://h/mcp?x=1' });
  assert.deepEqual(extractKey(new Request('https://h/mcp/k/aur_PATH')), { key: 'aur_PATH', source: 'path', mcpUrl: 'https://h/mcp' });
  assert.equal(extractKey(new Request('https://h/mcp')).key, null);
  assert.equal(extractKey(new Request('https://h/mcp', { headers: { authorization: 'Basic abc' } })).key, null);
});
test('normalizeEmail and safeEqual', async () => {
  assert.equal(normalizeEmail('  A@B.com '), 'a@b.com');
  assert.equal(await safeEqual('tok', 'tok'), true); assert.equal(await safeEqual('tok', 'tok2'), false);
});
```

- [ ] **Step 2: Run to verify fail** — `node --test mcp/test/licensing-keys.test.mjs` → FAIL（module not found）
- [ ] **Step 3: Implement `mcp/licensing/keys.mjs`** — `crypto.getRandomValues` + base64url；`crypto.subtle.digest('SHA-256')`；路徑比對 `/^\/mcp\/k\/([A-Za-z0-9_-]+)$/`。
- [ ] **Step 4: Run to verify pass** — 同上 → PASS
- [ ] **Step 5: Commit** — `git add mcp/licensing/keys.mjs mcp/test/licensing-keys.test.mjs && git commit -m "feat(licensing): add key generation, hashing and extraction"`

### Task 2: KeyStore Durable Object

**Files:**
- Create: `mcp/licensing/key-store.mjs`
- Test: `mcp/test/licensing-store.test.mjs`（沿用 `cloud.test.mjs` 的 in-memory `Storage` 寫法；把該 `Storage` 類別抽到 `mcp/test/fake-storage.mjs` 並讓兩個測試共用）

**Interfaces:**
- Consumes: Task 1 `generateKey`、`hashKey`、`normalizeEmail`。
- Produces: `export class KeyStore`，`fetch(request)` 以 POST JSON 路由（皆回 JSON）：
  - `/verify {hash}` → 200 `{kind:'buyer'|'owner', orderId}` 並計 1 次 request；401 `{error:'KEY_INVALID'}`（不存在或 disabled）；429 `{error:'KEY_DAILY_REQUESTS'}`。
  - `/reserve-job {hash}` → 200；429 `{error:'KEY_DAILY_JOBS'}`。擁有者一律 200。
  - `/issue {orderId, email, source:'email'|'csv'|'manual'}` → 201 `{created:true, key}`；已存在 → 200 `{created:false}`（不回 key、不改紀錄）。
  - `/rotate {orderId}` → 200 `{key, email}`；404。
  - `/status {orderId, status:'active'|'disabled'}` → 200；404。
  - `/delivery {orderId, delivery:'sent'|'failed', error?}` → 200。
  - `/set-email {orderId, email}` → 200。
  - `/owner {}` → 200 `{key}`（作廢舊擁有者金鑰）。
  - `/list {}` → 200 `{keys:[{orderId,email,kind,status,source,delivery,createdAt,today:{requests,jobs}}], pending:[...]}`（不含 hash）。
  - `/pending-add {reason, orderId?, email?, detail}`、`/pending-clear {id}`。
  - 常數 `export const BUYER_DAILY_REQUESTS = 500, BUYER_DAILY_JOBS = 10`。
  - 儲存鍵：`key:<hash>` → record、`order:<orderId>` → hash、`owner` → hash、`usage:<hash>` → `{day,requests,jobs}`、`pending:<id>`。所有寫入在 `storage.transaction` 內。

- [ ] **Step 1: Write the failing tests**

```js
test('issue is idempotent per orderId and normalizes email', async () => {
  const s = store(); const a = await call(s, '/issue', { orderId: 'O1', email: ' A@B.com', source: 'email' });
  assert.equal(a.status, 201); const { key } = await a.json(); assert.match(key, /^aur_/);
  const b = await call(s, '/issue', { orderId: 'O1', email: 'x@y.com', source: 'csv' });
  assert.equal(b.status, 200); assert.deepEqual(await b.json(), { created: false });
  const list = await (await call(s, '/list', {})).json(); assert.equal(list.keys[0].email, 'a@b.com');
  assert.equal(JSON.stringify(list).includes(key), false);
});
test('buyer limits 500 requests and 10 jobs per UTC day; owner bypasses', async () => { /* loop 500 → 200, 501st → 429 KEY_DAILY_REQUESTS; 10 jobs → 11th 429; set usage day to 2000-01-01 → 200; owner 600 verifies all 200 */ });
test('disabled key is rejected immediately; rotate invalidates old key', async () => { /* verify 200 → status disabled → verify 401; rotate → old hash 401, new hash 200 */ });
test('new owner key revokes previous owner key', async () => { /* owner → owner → first hash 401 */ });
```

（第 2–4 個測試依註解寫出實際斷言。）

- [ ] **Step 2: Run to verify fail** — `node --test mcp/test/licensing-store.test.mjs` → FAIL
- [ ] **Step 3: Implement `KeyStore`** in `mcp/licensing/key-store.mjs`；`day = new Date().toISOString().slice(0,10)`。
- [ ] **Step 4: Run to verify pass**，並跑 `node --test mcp/test/cloud.test.mjs` 確認抽出 `fake-storage.mjs` 後仍 PASS。
- [ ] **Step 5: Commit** — `feat(licensing): add KeyStore durable object with per-key daily quota`

### Task 3: Worker 驗證接線、全站額度與設定

**Files:**
- Modify: `mcp/cloud-worker.mjs:9`（常數）、`:33-53`（`/mcp` 分支）、`:54-59`（`/jobs/*` 不計預算）、export 加 `KeyStore`
- Modify: `wrangler.mcp.jsonc`
- Modify: `mcp/test/cloud.test.mjs`（全站額度測試改為 200 jobs／2e9 bytes／50000 requests）
- Test: `mcp/test/licensing-worker.test.mjs`

**Interfaces:**
- Consumes: Task 1 `extractKey`、`hashKey`；Task 2 `/verify`、`/reserve-job`。
- Produces: 常數 `DAILY_REQUESTS = 50000, DAILY_JOBS = 200, DAILY_AUDIO_BYTES = 2000000000`；401 回應 `{error:'KEY_REQUIRED', message:'A purchased Aurora key is required. Send Authorization: Bearer <key> or use /mcp/k/<key>.', purchaseUrl: env.PURCHASE_URL}`；路由 `/mcp` 與 `/mcp/k/*` 同一分支；交給 MCP handler 的 Request 使用 `extractKey().mcpUrl`。
- wrangler：`durable_objects.bindings` 加 `{name:'KEYS', class_name:'KeyStore'}`；`migrations` 加 `{tag:'v3', new_sqlite_classes:['KeyStore']}`；`run_worker_first` 加 `"/mcp/*"`、`"/admin"`、`"/admin/*"`；`vars` 加 `PURCHASE_URL`、`MAIL_FROM`、`OWNER_EMAIL`、`ORDER_SENDER`（值用佔位字串 `"set-before-deploy"`，Task 8 說明替換）。

- [ ] **Step 1: Write the failing tests** — 以 fake env 呼叫 `worker.fetch`：`LIMITER.limit` 回 `{success:true}`、`BUDGET`／`KEYS`／`JOBS` 為把 `get(id).fetch` 轉給對應類別單一實例的 namespace、`ASSETS.fetch` 回 404。

```js
test('no key → 401 KEY_REQUIRED and no budget consumed', async () => { /* status 401, body.error, body.purchaseUrl; BUDGET counter undefined */ });
test('path key works, header wins, invalid header does not fall back to path', async () => { /* tools/list via /mcp/k/<good> → 200; header bad + path good → 401 */ });
test('401 and MCP responses never contain the path key', async () => { /* bad path key → body text excludes key */ });
test('per-key request quota returns 429 KEY_DAILY_REQUESTS', async () => { /* preset usage to 500 → 429 */ });
test('/jobs/* consumes no daily request budget', async () => { /* GET /jobs/<uuid> → BUDGET counter unchanged */ });
test('render reserves key job before global job', async () => { /* key usage jobs 10 → render_audio tool error contains KEY_DAILY_JOBS; global jobs unchanged */ });
```

- [ ] **Step 2: Run to verify fail** — `node --test mcp/test/licensing-worker.test.mjs` → FAIL
- [ ] **Step 3: Implement** 驗證順序依 Global Constraints；`adapter.render` 在呼叫全站 `budget(env, plan.bytes)` 前先打 `KEYS /reserve-job`，失敗拋 `Error('KEY_DAILY_JOBS: ...')`；`/jobs/*` 刪除 `budget(env)` 呼叫但保留 `LIMITER`。
- [ ] **Step 4: Run** — `npm run test:mcp` → 全部 PASS
- [ ] **Step 5: Commit** — `feat(cloud): require purchased keys on /mcp and raise global caps`

### Task 4: 金鑰信與發放流程

**Files:**
- Create: `mcp/licensing/mailer.mjs`、`mcp/licensing/deliver.mjs`
- Test: `mcp/test/licensing-deliver.test.mjs`

**Interfaces:**
- Consumes: Task 2 `/issue`、`/rotate`、`/delivery`、`/pending-add`。
- Produces:
  - `buildKeyEmail({key, endpoint, purchaseUrl}): {subject, text, html}` — 中文內容：金鑰、`endpoint`（`<origin>/mcp`）、標頭範例 `Authorization: Bearer <key>`、網址範例 `<origin>/mcp/k/<key>`、每日 10 渲染／500 請求、渲染需開 renderUrl、請勿分享。
  - `sendMail(env, {to, subject, text, html}): Promise<void>` — `fetch('https://api.resend.com/emails', {method:'POST', headers:{authorization:'Bearer '+env.RESEND_API_KEY,'content-type':'application/json'}, body:JSON.stringify({from:env.MAIL_FROM,to:[to],subject,text,html})})`；非 2xx 拋錯（錯誤訊息不含金鑰）。
  - `issueAndDeliver(env, {orderId, email, source, origin}): Promise<{created:boolean, delivery?:'sent'|'failed'}>`
  - `rotateAndDeliver(env, {orderId, origin}): Promise<{delivery:'sent'|'failed'}>`
  - `notifyOwner(env, {subject, text}): Promise<void>`（寄到 `OWNER_EMAIL`，失敗只 `console.error` 不含個資）

- [ ] **Step 1: Write the failing tests**（以 `globalThis.fetch` 假物件記錄呼叫）

```js
test('issueAndDeliver sends once per order', async () => { /* 2 calls same orderId → 1 Resend call; second returns {created:false} */ });
test('send failure records delivery failed and a pending item', async () => { /* fetch → 500; list.keys[0].delivery==='failed'; list.pending.length===1; pending JSON excludes key */ });
test('buildKeyEmail contains endpoint, both config styles and limits', () => { /* text includes '/mcp', 'Authorization: Bearer aur_', '/mcp/k/aur_', '10', '500' */ });
```

- [ ] **Step 2–4:** 跑 `node --test mcp/test/licensing-deliver.test.mjs` fail → implement → pass
- [ ] **Step 5: Commit** — `feat(licensing): email key delivery via Resend with failure tracking`

### Task 5: CSV 匯入與管理 API

**Files:**
- Create: `mcp/licensing/csv.mjs`、`mcp/licensing/admin.mjs`
- Modify: `mcp/cloud-worker.mjs`（`/admin` 與 `/admin/api/*` 交給 `handleAdmin`，位於 Origin 檢查之後、`/mcp` 分支之前）
- Test: `mcp/test/licensing-admin.test.mjs`

**Interfaces:**
- Consumes: Task 1 `safeEqual`；Task 2 全部路由；Task 4 `issueAndDeliver`、`rotateAndDeliver`。
- Produces:
  - `parseOrderCsv(text: string): {rows:{orderId,email}[], rejected:{line:number, reason:string}[]}` — 去 BOM、支援 CRLF 與 RFC 4180 引號；欄位以表頭比對：訂單編號欄＝表頭包含 `訂單編號`，email 欄＝表頭包含 `Email`（不分大小寫）；找不到訂單編號欄 → 全部 rejected，reason `ORDER_ID_COLUMN_MISSING`；同檔重複 orderId 只保留第一筆。
  - `handleAdmin(request, env): Promise<Response|null>`（非 admin 路徑回 null）。`/admin/api/*` 需 `Authorization: Bearer <ADMIN_TOKEN>`（`safeEqual`），否則 401；`ADMIN_TOKEN` 未設定 → 503。API：`GET list`、`POST import-csv`（body 為 CSV 文字，回 `{issued, skipped, rejected}`）、`POST disable|enable {orderId}`、`POST resend {orderId}`（輪替並寄出）、`POST set-email {orderId,email}`、`POST owner-key`（回 `{key}`，唯一一次顯示）、`POST pending-clear {id}`。
  - `GET /admin` 回 Task 6 的 HTML。

- [ ] **Step 1: Write the failing tests**

```js
test('parseOrderCsv handles BOM, CRLF, quoted commas and missing column', () => {
  const csv = '﻿訂單編號,成立時間,Email,姓名\r\nO1,2026-12-01,"A@b.com",\"王, 小明\"\r\nO1,2026-12-01,a@b.com,x\r\n';
  assert.deepEqual(parseOrderCsv(csv).rows, [{ orderId: 'O1', email: 'a@b.com' }]);
  assert.equal(parseOrderCsv('Email\r\na@b.com').rejected[0].reason, 'ORDER_ID_COLUMN_MISSING');
});
test('admin API requires ADMIN_TOKEN and 503 when unset', async () => { /* no header 401; wrong 401; env without ADMIN_TOKEN 503 */ });
test('import-csv issues only new orders', async () => { /* pre-issued O1 via email source; CSV O1,O2 → {issued:1, skipped:1} */ });
test('owner-key returns key once and list never shows it', async () => {});
```

- [ ] **Step 2–4:** `node --test mcp/test/licensing-admin.test.mjs` fail → implement → pass；`npm run test:mcp` PASS
- [ ] **Step 5: Commit** — `feat(licensing): admin API with CSV import and owner key`

### Task 6: 管理頁 UI

**Files:**
- Create: `mcp/licensing/admin-page.mjs`（`export const ADMIN_HTML` 字串，內嵌 CSS／JS，無外部資源）
- Modify: `mcp/licensing/admin.mjs`（`GET /admin` 回 `ADMIN_HTML`，標頭 `content-security-policy: default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'`、`cache-control: no-store`）
- Test: 加到 `mcp/test/licensing-admin.test.mjs`

**Interfaces:**
- Consumes: Task 5 API。
- Produces: 頁面功能：輸入 ADMIN_TOKEN（存 `sessionStorage`）、金鑰表（訂單、email、類型、狀態、來源、寄送狀態、今日用量）與停用／啟用／重寄／改 email 按鈕、待處理清單與清除、CSV 檔案上傳與結果、產生擁有者金鑰（顯示一次並提示立即複製）。繁體中文介面。

- [ ] **Step 1: Write the failing test** — `GET /admin` → 200、`content-type` 含 `text/html`、body 含 `管理`、`import-csv`、`owner-key`，且不含 `ADMIN_TOKEN` 的值。
- [ ] **Step 2–4:** fail → implement → pass
- [ ] **Step 5: 本機手動檢查** — `npm run mcp:cloud:dev`（以 `.dev.vars` 提供測試用 `ADMIN_TOKEN`；`.dev.vars` 加入 `.gitignore`），用瀏覽器開 `/admin` 走一次：登入、上傳範例 CSV、產生擁有者金鑰、停用一把。截圖存於 `docs/mcp/evidence/admin-local.png`。
- [ ] **Step 6: Commit** — `feat(licensing): admin page`

### Task 7: 收信管線（與 Portaly 格式無關的部分）

**Files:**
- Create: `mcp/licensing/inbound.mjs`
- Modify: `mcp/cloud-worker.mjs`（default export 加 `async email(message, env, ctx)` → `handleInboundEmail`）
- Test: `mcp/test/licensing-inbound.test.mjs`

**Interfaces:**
- Consumes: Task 4 `issueAndDeliver`、`notifyOwner`；Task 2 `/pending-add`。
- Produces:
  - `decodeMessage(raw: Uint8Array): {from, subject, text}` — 處理 `Content-Transfer-Encoding: quoted-printable|base64`、`charset=utf-8`、multipart 取第一個 `text/plain`（無則 `text/html` 去標籤）。
  - `handleInboundEmail(message, env, {parse}): Promise<'issued'|'duplicate'|'rejected-sender'|'unparsed'>` — `parse(decoded) → {orderId, email}|null` 由呼叫端注入（Task 8 提供 Portaly 版）。寄件者（`message.from` 或原信 `From`）不符 `ORDER_SENDER` → `rejected-sender`，加 pending 並通知擁有者。`parse` 回 null → `unparsed`，加 pending（含主旨，不含全文）並通知擁有者。
  - Worker 的 `email` handler 在 Task 8 前使用 `parse = () => null`（所有信都進待處理，不會漏）。

- [ ] **Step 1: Write the failing tests** — 用手寫的 quoted-printable 與 base64 UTF-8 樣本：解碼正確；陌生寄件者 → `rejected-sender` + 1 筆 pending + 1 次通知；`parse` 回 null → `unparsed`；`parse` 回值 → `issued`，同信再送 → `duplicate`。
- [ ] **Step 2–4:** fail → implement → pass
- [ ] **Step 5: Commit** — `feat(licensing): inbound order email pipeline with pending fallback`

### Task 8: Portaly 通知信解析器（需要樣本才開始）

**前置條件：** 創作者用測試商品實買一次，把 Portaly 新訂單通知信「原始信件」（.eml）去識別化後存成 `mcp/test/fixtures/portaly-order.eml`（買家 email 換成 `buyer@example.com`、訂單編號保留格式）。沒有這個檔案時本 Task 標 HELD，其餘 Task 照常完成並可上線（通知信全進待處理，以 CSV 補發）。

**Files:**
- Create: `mcp/licensing/portaly-parser.mjs`、`mcp/test/fixtures/portaly-order.eml`
- Modify: `mcp/cloud-worker.mjs`（`email` handler 改用 `parsePortalyOrder`）
- Test: `mcp/test/licensing-portaly.test.mjs`

**Interfaces:**
- Consumes: Task 7 `decodeMessage` 輸出。
- Produces: `parsePortalyOrder({from, subject, text}): {orderId, email}|null` — 依樣本中的標籤文字擷取；任一欄位缺少回 null。若樣本沒有訂單編號，`orderId = 'mail:' + normalizeEmail(email) + ':' + <樣本中的購買時間字串>`，並回頭在 spec「審查後補充的決定」第 4 點記錄。

- [ ] **Step 1: Write the failing test** — fixture → `{orderId:<樣本值>, email:'buyer@example.com'}`；把 fixture 的 email 欄位刪掉 → null；主旨不是訂單通知 → null。
- [ ] **Step 2–4:** fail → implement → pass
- [ ] **Step 5: Commit** — `feat(licensing): parse Portaly order notification emails`

### Task 9: 文件、本機整合驗證與部署清單

**Files:**
- Modify: `README.md`、`docs/mcp/MCP.md`（金鑰需求、兩種設定方式、額度、401 說明、雲端 tools 數量不變）
- Create: `docs/mcp/LICENSING.md`（創作者操作手冊）
- Modify: `.gitignore`（`.dev.vars`，若 Task 6 尚未加）

**Interfaces:**
- Consumes: 全部前述 Task。

- [ ] **Step 1: 寫 `docs/mcp/LICENSING.md`** — 內容：(1) 部署前設定：`wrangler secret put ADMIN_TOKEN`、`wrangler secret put RESEND_API_KEY`（Resend 驗證寄件網域）、`wrangler.mcp.jsonc` 的四個 vars；(2) Email Routing：在自訂網域建立 `orders@<domain>` → 此 Worker；在信箱設定把 Portaly 新訂單通知自動轉寄到該地址；(3) Portaly 商品感謝頁文案：「金鑰將寄到您的購買 email，數分鐘內送達；未收到請聯絡 <OWNER_EMAIL>」；(4) 日常：看待處理、CSV 補發（後台以「訂單」模式匯出）、停用外流金鑰；(5) 首次上線後先產生擁有者金鑰並更新自用工具（如 Grok）。
- [ ] **Step 2: 更新 README 與 MCP.md** 的雲端連線範例為帶金鑰版本（標頭與 `/mcp/k/<key>` 各一）。
- [ ] **Step 3: 全套測試** — `npm run test:mcp` → 全 PASS；`npm test -- --quick` → 無 FAIL。
- [ ] **Step 4: 本機 workerd 驗證** — `npm run mcp:cloud:dev`：無金鑰 `/mcp` → 401；管理頁產生擁有者金鑰；用官方 MCP client（`@modelcontextprotocol/client`）以標頭與路徑各列一次 tools → 43；`/health` 200。
- [ ] **Step 5: 部署 dry-run** — `npx wrangler@4.133.0 deploy --config wrangler.mcp.jsonc --dry-run` → 成功且列出 `KEYS` binding 與 v3 migration。**不執行正式 deploy。**
- [ ] **Step 6: Commit** — `docs(licensing): operator guide and keyed connection examples`
