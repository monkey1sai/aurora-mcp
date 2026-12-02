import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker, { KeyStore } from '../cloud-worker.mjs';
import { parseOrderCsv } from '../licensing/csv.mjs';
import { ns } from './fake-env.mjs';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const TOKEN = 'test-admin-token';
const makeEnv = (extra = {}) => ({ KEYS: ns(KeyStore), ADMIN_TOKEN: TOKEN, RESEND_API_KEY: 're_test', MAIL_FROM: 'Aurora <k@example.com>', ...extra });
const stubMail = (status = 200) => {
  const calls = [];
  globalThis.fetch = async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return new Response('ok', { status }); };
  return calls;
};
const api = (env, path, { method = 'POST', body, token = TOKEN, headers = {} } = {}) =>
  worker.fetch(new Request('https://aurora.example/admin/api/' + path, {
    method, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
    headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...headers },
  }), env);
const store = (env, route, body = {}) => env.KEYS.get('keys').fetch('https://keys/' + route, { method: 'POST', body: JSON.stringify(body) });
const list = async (env) => (await api(env, 'list', { method: 'GET' })).json();
const HEADER = '訂單編號,成立時間,Email,姓名\r\n';

test('parseOrderCsv handles BOM, CRLF, quoted commas and missing column', () => {
  const csv = '\uFEFF訂單編號,成立時間,Email,姓名\r\nO1,2026-12-01,"A@b.com","王, 小明"\r\nO1,2026-12-01,a@b.com,x\r\n';
  assert.deepEqual(parseOrderCsv(csv).rows, [{ orderId: 'O1', email: 'a@b.com' }]);
  assert.equal(parseOrderCsv('Email\r\na@b.com').rejected[0].reason, 'ORDER_ID_COLUMN_MISSING');
});

test('parseOrderCsv reports physical lines, trims ids and handles quoted newlines', () => {
  const csv = HEADER + '"O1\n",d,a@b.com,"x\ny"\r\n  ,d,c@d.com,n\r\nO3,d,not-an-email,n\r\nO4,d,E@F.com,n';
  const out = parseOrderCsv(csv);
  assert.deepEqual(out.rows, [{ orderId: 'O1', email: 'a@b.com' }, { orderId: 'O4', email: 'e@f.com' }]);
  assert.deepEqual(out.rejected, [{ line: 5, reason: 'ORDER_ID_EMPTY' }, { line: 6, reason: 'EMAIL_INVALID' }]);
});

test('admin API requires ADMIN_TOKEN and 503 when unset', async () => {
  const env = makeEnv();
  const none = await api(env, 'list', { method: 'GET', token: null });
  assert.equal(none.status, 401); assert.deepEqual(await none.json(), { error: 'ADMIN_UNAUTHORIZED' });
  assert.equal(none.headers.get('cache-control'), 'no-store');
  assert.equal((await api(env, 'list', { method: 'GET', token: 'wrong' })).status, 401);
  const unset = await api(makeEnv({ ADMIN_TOKEN: undefined }), 'list', { method: 'GET' });
  assert.equal(unset.status, 503); assert.deepEqual(await unset.json(), { error: 'ADMIN_NOT_CONFIGURED' });
  assert.equal((await api(env, 'list', { method: 'GET' })).status, 200);
});

test('routing: page shell, unknown route, wrong method, non-admin paths', async () => {
  const env = makeEnv();
  const page = await worker.fetch(new Request('https://aurora.example/admin'), env);
  assert.equal(page.status, 200); assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal((await api(env, 'nope', { method: 'GET' })).status, 404);
  assert.equal((await (await api(env, 'nope', { method: 'GET' })).json()).error, 'NOT_FOUND');
  assert.equal((await api(env, 'list', { method: 'POST', body: {} })).status, 405);
  assert.equal((await api(env, 'import-csv', { method: 'GET' })).status, 405);
  const { handleAdmin } = await import('../licensing/admin.mjs');
  assert.equal(await handleAdmin(new Request('https://aurora.example/administrator'), env), null);
  assert.equal(await handleAdmin(new Request('https://aurora.example/health'), env), null);
});

test('import-csv issues only new orders', async () => {
  const env = makeEnv(); const mail = stubMail();
  await store(env, 'issue', { orderId: 'O1', email: 'a@b.com', source: 'email' });
  const res = await api(env, 'import-csv', { body: HEADER + 'O1,d,a@b.com,n\r\nO2,d,c@d.com,n\r\n' });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { issued: 1, undelivered: 0, skipped: 1, rejected: [], remaining: 0, productFilter: false });
  assert.equal(mail.length, 1);
  assert.equal((await list(env)).keys.find((k) => k.orderId === 'O2').source, 'csv');
});

test('import-csv rejects bad rows, records pending for empty id, survives failures', async () => {
  const env = makeEnv(); stubMail();
  const res = await api(env, 'import-csv', { body: HEADER + ' ,d,a@b.com,n\r\nO2,d,bad,n\r\nO3,d,c@d.com,n\r\n' });
  const body = await res.json();
  assert.deepEqual(body.rejected, [{ line: 2, reason: 'ORDER_ID_EMPTY' }, { line: 3, reason: 'EMAIL_INVALID' }]);
  assert.equal(body.issued, 1);
  const data = await list(env);
  assert.equal(data.pending.length, 1); assert.equal(data.pending[0].reason, 'CSV_NO_ORDER_ID');
  assert.ok(!JSON.stringify(body).includes('@'));
});

test('import-csv continues after a row throws and ISSUE_FAILED leaks no key', async () => {
  const env = makeEnv(); stubMail();
  const real = env.KEYS.get;
  let n = 0;
  env.KEYS.get = (id) => { const s = real(id); return { fetch: (u, i) => (String(u).endsWith('/issue') && ++n === 1 ? Promise.resolve(new Response('{}', { status: 500 })) : s.fetch(u, i)) }; };
  const res = await api(env, 'import-csv', { body: HEADER + 'O1,d,a@b.com,n\r\nO2,d,c@d.com,n\r\n' });
  const body = await res.json();
  assert.deepEqual(body, { issued: 1, undelivered: 0, skipped: 0, rejected: [{ line: 2, reason: 'ISSUE_FAILED' }], remaining: 0, productFilter: false });
  assert.ok(!JSON.stringify(body).includes('aur_'));
});

test('import-csv enforces 1,000,000 byte cap', async () => {
  const env = makeEnv();
  const res = await api(env, 'import-csv', { body: 'x'.repeat(1000001) });
  assert.equal(res.status, 413); assert.deepEqual(await res.json(), { error: 'PAYLOAD_TOO_LARGE' });
});

test('owner-key returns key once and list never shows it', async () => {
  const env = makeEnv();
  const res = await api(env, 'owner-key');
  const { key } = await res.json();
  assert.match(key, /^aur_/); assert.equal(res.headers.get('cache-control'), 'no-store');
  const text = JSON.stringify(await list(env));
  assert.ok(!text.includes(key));
});

test('disable, enable, set-email, resend, pending-clear', async () => {
  const env = makeEnv(); const mail = stubMail();
  await api(env, 'import-csv', { body: HEADER + 'O1,d,a@b.com,n\r\n' });
  assert.equal((await api(env, 'disable', { body: { orderId: ' O1 ' } })).status, 200);
  assert.equal((await list(env)).keys[0].status, 'disabled');
  assert.equal((await api(env, 'enable', { body: { orderId: 'O1' } })).status, 200);
  assert.equal((await list(env)).keys[0].status, 'active');
  assert.equal((await api(env, 'set-email', { body: { orderId: 'O1', email: 'New@B.com' } })).status, 200);
  assert.equal((await list(env)).keys[0].email, 'new@b.com');
  const resend = await api(env, 'resend', { body: { orderId: 'O1' } });
  assert.deepEqual(await resend.json(), { delivery: 'sent' });
  assert.deepEqual(mail.at(-1).body.to, ['new@b.com']);
  assert.equal((await api(env, 'resend', { body: { orderId: 'ZZ' } })).status, 404);
  assert.equal((await api(env, 'disable', { body: { orderId: 'ZZ' } })).status, 404);
  assert.equal((await api(env, 'disable', { body: {} })).status, 400);
  assert.equal((await api(env, 'disable', { body: '{not json' })).status, 400);
  await store(env, 'pending-add', { reason: 'X', detail: 'd' });
  const [{ id }] = (await list(env)).pending;
  assert.equal((await api(env, 'pending-clear', { body: { id } })).status, 200);
  assert.equal((await list(env)).pending.length, 0);
});

const countKeys = (env) => {
  const calls = []; const real = env.KEYS.get;
  env.KEYS.get = (id) => { const s = real(id); return { fetch: (u, i) => { calls.push(String(u).replace('https://keys/', '')); return s.fetch(u, i); } }; };
  return calls;
};

test('import-csv stays within the subrequest budget and resumes on re-import', async () => {
  const env = makeEnv(); const mail = stubMail(); const keyCalls = countKeys(env);
  const csv = HEADER + Array.from({ length: 20 }, (_, i) => `O${i},d,u${i}@b.com,n`).join('\r\n');
  const first = await (await api(env, 'import-csv', { body: csv })).json();
  assert.ok(first.issued < 20 && first.issued > 0); assert.ok(first.remaining > 0);
  assert.equal(first.issued + first.remaining, 20);
  assert.ok(keyCalls.length + mail.length <= 45);
  const before = keyCalls.length + mail.length;
  const second = await (await api(env, 'import-csv', { body: csv })).json();
  assert.equal(second.skipped, first.issued); assert.equal(second.issued + second.remaining + second.skipped, 20);
  assert.ok(keyCalls.length + mail.length - before <= 45);
  let last = second;
  while (last.remaining > 0) last = await (await api(env, 'import-csv', { body: csv })).json();
  assert.equal(last.remaining, 0);
  assert.equal((await list(env)).keys.length, 20);
  const to = mail.map((m) => m.body.to[0]);
  assert.equal(new Set(to).size, 20); assert.equal(to.length, 20);
});

test('import-csv sends one pending-add for all empty-orderId rows', async () => {
  const env = makeEnv(); stubMail(); const keyCalls = countKeys(env);
  const res = await (await api(env, 'import-csv', { body: HEADER + ' ,d,a@b.com,n\r\n,d,b@b.com,n\r\n ,d,c@b.com,n\r\n' })).json();
  assert.equal(res.rejected.filter((r) => r.reason === 'ORDER_ID_EMPTY').length, 3);
  assert.equal(keyCalls.filter((c) => c === 'pending-add').length, 1);
  const { pending } = await list(env);
  assert.equal(pending.length, 1); assert.match(pending[0].detail, /2, 3, 4/);
});

test('import-csv skips known orders without calling issue', async () => {
  const env = makeEnv(); stubMail();
  await store(env, 'issue', { orderId: 'O1', email: 'a@b.com', source: 'email' });
  const keyCalls = countKeys(env);
  const res = await (await api(env, 'import-csv', { body: HEADER + 'O1,d,a@b.com,n\r\n' })).json();
  assert.equal(res.skipped, 1); assert.equal(res.issued, 0);
  assert.ok(!keyCalls.includes('issue')); assert.equal(keyCalls.filter((c) => c === 'known').length, 1);
});

test('GET /admin serves the admin page with CSP, no token leak, and no innerHTML', async () => {
  const env = makeEnv();
  const res = await worker.fetch(new Request('https://aurora.example/admin'), env);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  assert.equal(res.headers.get('content-security-policy'), "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'");
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const html = await res.text();
  for (const needle of ['管理', 'import-csv', 'owner-key']) assert.ok(html.includes(needle), needle);
  assert.ok(!html.includes(TOKEN));
  assert.ok(!html.includes('innerHTML') && !html.includes('insertAdjacentHTML'));
  assert.ok(!/https?:\/\//.test(html), 'no external resources');
});

const PHEADER = '訂單編號,成立時間,狀態,商品ID,商品名稱,金額,幣別,Email,姓名,電話\r\n';
const prow = (id, status, product, email) => `${id},d,${status},${product},n,1,TWD,${email},x,0\r\n`;

test('parseOrderCsv product filter runs before dedup', () => {
  const csv = PHEADER + prow('O1', '成功', 'P-OTHER', 'a@b.com') + prow('O1', '成功', 'P-1', 'a@b.com');
  const out = parseOrderCsv(csv, { productId: 'P-1' });
  assert.deepEqual(out.rows, [{ orderId: 'O1', email: 'a@b.com' }]);
  assert.deepEqual(out.rejected, [{ line: 2, reason: 'OTHER_PRODUCT' }]);
  assert.equal(parseOrderCsv(csv).rows.length, 1);
});

test('parseOrderCsv PRODUCT_COLUMN_MISSING when product configured', () => {
  const out = parseOrderCsv(HEADER + 'O1,d,a@b.com,n\r\nO2,d,c@d.com,n\r\n', { productId: 'P-1' });
  assert.deepEqual(out.rows, []);
  assert.deepEqual(out.rejected.map((r) => r.reason), ['PRODUCT_COLUMN_MISSING', 'PRODUCT_COLUMN_MISSING']);
});

test('parseOrderCsv rejects non-effective statuses only', () => {
  const csv = PHEADER + prow('O1', '已退款', 'P-1', 'a@b.com') + prow('O2', 'Failed', 'P-1', 'b@b.com') + prow('O3', '付款失敗', 'P-1', 'c@b.com') + prow('O4', '已完成', 'P-1', 'd@b.com');
  const out = parseOrderCsv(csv, { productId: 'P-1' });
  assert.deepEqual(out.rows.map((r) => r.orderId), ['O4']);
  assert.deepEqual(out.rejected.map((r) => r.reason), ['STATUS_NOT_EFFECTIVE', 'STATUS_NOT_EFFECTIVE', 'STATUS_NOT_EFFECTIVE']);
});

test('import-csv filters by PORTALY_PRODUCT_ID and reports productFilter', async () => {
  const env = makeEnv({ PORTALY_PRODUCT_ID: 'P-1' }); const mail = stubMail();
  const csv = PHEADER + prow('O1', '成功', 'P-OTHER', 'a@b.com') + prow('O1', '成功', 'P-1', 'a@b.com') + prow('O2', '退款', 'P-1', 'c@d.com');
  const body = await (await api(env, 'import-csv', { body: csv })).json();
  assert.equal(body.productFilter, true); assert.equal(body.issued, 1);
  assert.deepEqual(body.rejected.map((r) => r.reason), ['OTHER_PRODUCT', 'STATUS_NOT_EFFECTIVE']);
  assert.equal(mail.length, 1);
});

test('import-csv treats placeholder PORTALY_PRODUCT_ID as unconfigured', async () => {
  const env = makeEnv({ PORTALY_PRODUCT_ID: 'set-before-deploy' }); stubMail();
  const body = await (await api(env, 'import-csv', { body: PHEADER + prow('O1', '成功', 'P-X', 'a@b.com') })).json();
  assert.equal(body.productFilter, false); assert.equal(body.issued, 1);
});

test('import-csv counts created-but-undelivered', async () => {
  const env = makeEnv(); stubMail(500);
  const body = await (await api(env, 'import-csv', { body: HEADER + 'O1,d,a@b.com,n\r\n' })).json();
  assert.equal(body.issued, 1); assert.equal(body.undelivered, 1);
});

test('admin mails use PUBLIC_ORIGIN when configured, request origin otherwise', async () => {
  const env = makeEnv({ PUBLIC_ORIGIN: 'https://public.example/' }); const mail = stubMail();
  await api(env, 'import-csv', { body: HEADER + 'O1,d,a@b.com,n\r\n' });
  assert.ok(mail[0].body.text.includes('https://public.example/mcp'));
  assert.ok(!mail[0].body.text.includes('https://public.example//'));
  await api(env, 'resend', { body: { orderId: 'O1' } });
  assert.ok(mail[1].body.text.includes('https://public.example/mcp/k/'));
  const env2 = makeEnv({ PUBLIC_ORIGIN: 'set-before-deploy' }); const mail2 = stubMail();
  await api(env2, 'import-csv', { body: HEADER + 'O1,d,a@b.com,n\r\n' });
  assert.ok(mail2[0].body.text.includes('https://aurora.example/mcp'));
});
