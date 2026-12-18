// Creator-only admin API: bearer auth, routing, and calls into the key store / delivery.
import { safeEqual } from './keys.mjs';
import { configured } from './config.mjs';
import { parseOrderCsv } from './csv.mjs';
import { ADMIN_HTML } from './admin-page.mjs';
import { issueAndDeliver, rotateAndDeliver } from './deliver.mjs';
import { licensingProfile } from './mailer.mjs';

export const MAX_CSV_BYTES = 1000000;
// Worker subrequest cap (Free plan: 50). Each new issuance may cost issue + mail + delivery + pending-add.
export const IMPORT_SUBREQUEST_BUDGET = 45;
const ISSUE_COST = 4;
const ADMIN_CSP = "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'";

const json = (data, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } });
const fail = (error, status) => json({ error }, status);
const store = (env) => env.KEYS.get(env.KEYS.idFromName('keys'));
const call = (env, route, body) => store(env).fetch('https://keys/' + route, { method: 'POST', body: JSON.stringify(body) });
const text = (v) => (typeof v === 'string' ? v.trim() : '');

async function readJson(request) {
  try { const body = await request.json(); return body && typeof body === 'object' && !Array.isArray(body) ? body : null; } catch { return null; }
}

// Map a keystore response onto the admin response; 404 means unknown order.
async function relay(res) {
  if (res.status === 404) return fail('ORDER_NOT_FOUND', 404);
  if (res.status === 400) return fail('INVALID_ARGUMENT', 400);
  if (!res.ok) return fail('KEYSTORE_FAILED', 502);
  return json({ ok: true });
}

async function importCsv(request, env, origin) {
  const announced = Number(request.headers.get('content-length'));
  if (announced > MAX_CSV_BYTES) return fail('PAYLOAD_TOO_LARGE', 413);
  const body = new Uint8Array(await request.arrayBuffer());
  if (body.length > MAX_CSV_BYTES) return fail('PAYLOAD_TOO_LARGE', 413);
  const productFilter = configured(env.PORTALY_PRODUCT_ID);
  const { rows, rejected, lines } = parseOrderCsv(new TextDecoder().decode(body), productFilter ? { productId: env.PORTALY_PRODUCT_ID } : {});
  let issued = 0, undelivered = 0, skipped = 0, used = 0, remaining = 0;
  const empty = rejected.filter((r) => r.reason === 'ORDER_ID_EMPTY').map((r) => r.line);
  if (empty.length) {
    used++;
    await call(env, 'pending-add', { reason: 'CSV_NO_ORDER_ID', detail: 'CSV lines without order id: ' + empty.join(', ') });
  }
  let known = new Set();
  if (rows.length) {
    used++;
    const res = await call(env, 'known', { orderIds: rows.map((r) => r.orderId) });
    if (!res.ok) return fail('KEYSTORE_FAILED', 502);
    known = new Set((await res.json()).known);
  }
  for (const [i, { orderId, email }] of rows.entries()) {
    if (known.has(orderId)) { skipped++; continue; }
    if (used + ISSUE_COST > IMPORT_SUBREQUEST_BUDGET) { remaining++; continue; }
    used += ISSUE_COST;
    try {
      const result = await issueAndDeliver(env, { orderId, email, source: 'csv', origin });
      if (result.created) { issued++; if (result.delivery === 'failed') undelivered++; } else skipped++;
    } catch {
      rejected.push({ line: lines[i], reason: 'ISSUE_FAILED' });
    }
  }
  return json({ issued, undelivered, skipped, rejected, remaining, productFilter });
}

const ROUTES = {
  list: { method: 'GET', run: async (_r, env) => relayData(await call(env, 'list', {})) },
  'import-csv': { method: 'POST', run: (request, env, origin) => importCsv(request, env, origin) },
  disable: { method: 'POST', run: (r, env) => setStatus(r, env, 'disabled') },
  enable: { method: 'POST', run: (r, env) => setStatus(r, env, 'active') },
  resend: { method: 'POST', run: resend },
  'set-email': { method: 'POST', run: setEmail },
  'owner-key': { method: 'POST', run: async (_r, env) => relayData(await call(env, 'owner', {})) },
  'pending-clear': { method: 'POST', run: pendingClear },
};

async function relayData(res) {
  if (!res.ok) return fail('KEYSTORE_FAILED', 502);
  return json(await res.json());
}
async function setStatus(request, env, status) {
  const body = await readJson(request), orderId = text(body?.orderId);
  if (!orderId) return fail('INVALID_ARGUMENT', 400);
  return relay(await call(env, 'status', { orderId, status }));
}
async function resend(request, env, origin) {
  const body = await readJson(request), orderId = text(body?.orderId);
  if (!orderId) return fail('INVALID_ARGUMENT', 400);
  try {
    return json(await rotateAndDeliver(env, { orderId, origin }));
  } catch (err) {
    if (String(err?.message).startsWith('ORDER_NOT_FOUND')) return fail('ORDER_NOT_FOUND', 404);
    return fail('KEYSTORE_FAILED', 502);
  }
}
async function setEmail(request, env) {
  const body = await readJson(request), orderId = text(body?.orderId), email = text(body?.email);
  if (!orderId || !email) return fail('INVALID_ARGUMENT', 400);
  return relay(await call(env, 'set-email', { orderId, email }));
}
async function pendingClear(request, env) {
  const body = await readJson(request), id = text(body?.id);
  if (!id) return fail('INVALID_ARGUMENT', 400);
  return relay(await call(env, 'pending-clear', { id }));
}

export async function handleAdmin(request, env) {
  const url = new URL(request.url), path = url.pathname;
  if (path === '/admin' || path === '/admin/') {
    if (request.method !== 'GET' && request.method !== 'HEAD') return fail('METHOD_NOT_ALLOWED', 405);
    // Another store that reuses this page shows its own name in the two headings.
    const { tag } = licensingProfile(env);
    const html = tag === 'Aurora' ? ADMIN_HTML : ADMIN_HTML.replaceAll('Aurora 金鑰管理', tag.replace(/[&<>"']/g, '') + ' 金鑰管理');
    return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': ADMIN_CSP } });
  }
  if (!path.startsWith('/admin/api/')) return path.startsWith('/admin/') ? fail('NOT_FOUND', 404) : null;
  if (!env.ADMIN_TOKEN) return fail('ADMIN_NOT_CONFIGURED', 503);
  const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') || '');
  if (!bearer || !await safeEqual(bearer[1], env.ADMIN_TOKEN)) return fail('ADMIN_UNAUTHORIZED', 401);
  const route = ROUTES[path.slice('/admin/api/'.length)];
  if (!route) return fail('NOT_FOUND', 404);
  if (request.method !== route.method) return fail('METHOD_NOT_ALLOWED', 405);
  const origin = configured(env.PUBLIC_ORIGIN) ? env.PUBLIC_ORIGIN.trim().replace(/\/+$/, '') : url.origin;
  return route.run(request, env, origin);
}
