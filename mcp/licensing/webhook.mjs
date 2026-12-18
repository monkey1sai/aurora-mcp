// Portaly product webhook: a signed "paid" order issues a key and mails it to the buyer; "refund" disables it.
import { issueAndDeliver } from './deliver.mjs';
import { notifyOwner } from './mailer.mjs';
import { normalizeEmail, safeEqual } from './keys.mjs';
import { configured } from './config.mjs';

export const WEBHOOK_PATH = '/hooks/portaly';
export const MAX_WEBHOOK_BYTES = 65536;

const encoder = new TextEncoder();
const json = (data, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } });
const text = (v) => (typeof v === 'string' ? v.trim() : '');

// X-Portaly-Signature = hex HMAC-SHA256 of JSON.stringify(data), see
// https://portaly.notion.site/Portaly-Webhook-42514a68630346dca528d5b5bc42df3f. The guide does not say
// how keys are ordered, so the form with sorted keys is accepted too. `event` is outside the signature.
const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
async function validSignature(secret, data, signature) {
  if (!data || typeof data !== 'object' || !signature) return false;
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  // The observed check also tolerated a "sha256=" prefix, so it is unknown whether Portaly sends one.
  const given = signature.toLowerCase().replace(/^sha256=/, '');
  for (const form of [data, sorted(data)]) {
    const bytes = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(JSON.stringify(form))));
    if (await safeEqual(given, [...bytes].map((b) => b.toString(16).padStart(2, '0')).join(''))) return true;
  }
  return false;
}

// With an id, a repeated report is stored and mailed only once.
async function report(env, reason, { id, orderId = '', email, detail, advice }) {
  try {
    const res = await env.KEYS.get(env.KEYS.idFromName('keys')).fetch('https://keys/pending-add', { method: 'POST', body: JSON.stringify({ id, reason, orderId, email, detail }) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    if (id && res.status === 200) return;
  } catch (err) {
    console.error('pending-add failed: ' + String(err?.message || err).slice(0, 100));
    // Without the stored item an unauthenticated caller could trigger a mail per request.
    if (id) return;
  }
  await notifyOwner(env, {
    subject: 'Aurora：有一筆訂單的金鑰需要人工處理',
    text: `原因：${reason}\n訂單編號：${orderId.slice(0, 100) || '（無）'}\n${advice || '請到管理介面的金鑰清單找這筆訂單：已存在就按「重寄」，不存在才用 Portaly 訂單 CSV 補發。'}`,
  });
}

async function refund(env, orderId, email) {
  try {
    const res = await env.KEYS.get(env.KEYS.idFromName('keys')).fetch('https://keys/refund', { method: 'POST', body: JSON.stringify({ orderId, email }) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const { changed, hadKey } = await res.json();
    if (changed) await notifyOwner(env, {
      subject: hadKey ? 'Aurora：訂單已退款，金鑰已停用' : 'Aurora：訂單已退款，但找不到它的金鑰',
      text: `訂單編號：${orderId.slice(0, 100)}\n` + (hadKey ? '買家的金鑰已經不能使用。如果是誤停，請到管理介面按「啟用」。'
        : '這筆訂單之後也不會自動發金鑰。如果曾用其他訂單編號補發給這位買家，請到管理介面停用那一把，再清除待處理項目。'),
    });
    return json({ status: 'disabled' });
  } catch (err) {
    await report(env, 'REFUND_FAILED', { orderId, email, detail: String(err?.message || err).slice(0, 100), advice: '訂單已退款，但金鑰沒有停用成功。請到管理介面的金鑰清單找這筆訂單，按「停用」。' });
    return json({ error: 'REFUND_FAILED' }, 500);
  }
}

// The Portaly store has one webhook for every product. A correctly signed notice for the guzheng
// product is handed to the guzheng Worker through its service binding, which verifies the same
// signature again and keeps its own orders and keys. Without both settings nothing is forwarded.
const forwards = (env, data) => configured(env.GUZHENG_PRODUCT_ID) && typeof env.GUZHENG_WEBHOOK?.fetch === 'function' &&
  text(data.productId) === env.GUZHENG_PRODUCT_ID.trim();

// The destination and path are fixed here; nothing from the request chooses them.
async function forward(env, bytes, headers) {
  let status;
  try {
    const response = await env.GUZHENG_WEBHOOK.fetch('https://guzheng-mcp' + WEBHOOK_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-portaly-signature': headers.get('x-portaly-signature') ?? '' },
      body: bytes,
    });
    status = response.status;
    await response.body?.cancel();
  } catch {
    status = 0;
  }
  // Never log the signature or buyer data.
  console.log('portaly webhook forwarded: status=' + status);
  // Portaly retries on a server error, so a failed hand-over must never look delivered.
  if (!(status >= 200 && status <= 599)) return json({ error: 'FORWARD_FAILED' }, 502);
  if (status >= 400) return json({ error: 'FORWARD_FAILED' }, status);
  // A status that cannot carry a body is still a delivered notice.
  return json({ status: 'forwarded' }, [204, 205, 304].includes(status) ? 200 : status);
}

export async function handleWebhook(bytes, headers, env) {
  if (![env.PORTALY_WEBHOOK_SECRET, env.PORTALY_PRODUCT_ID, env.PUBLIC_ORIGIN].every(configured)) {
    console.error('portaly webhook is not configured');
    return json({ error: 'WEBHOOK_NOT_CONFIGURED' }, 503);
  }
  const raw = new TextDecoder().decode(bytes);
  let body;
  try { body = JSON.parse(raw); } catch { return json({ error: 'INVALID_JSON' }, 400); }
  const signature = text(headers.get('x-portaly-signature'));
  const data = body?.data;
  let valid = false;
  // Deeply nested JSON can overflow JSON.stringify; treat it as unsigned.
  try { valid = await validSignature(env.PORTALY_WEBHOOK_SECRET.trim(), data, signature); } catch { /* rejected below */ }
  if (!valid) {
    // Never log the signature, the secret or buyer data.
    console.warn('portaly webhook rejected: signatureLength=' + signature.length);
    // Could be a real paid order with a mismatched secret, so tell the creator.
    if (signature) {
      await report(env, 'WEBHOOK_SIGNATURE_REJECTED', {
        id: 'webhook-signature-' + new Date().toISOString().slice(0, 10), detail: 'signature length ' + signature.length,
        advice: '有 Webhook 因簽章不符被拒絕；清除該待處理項目前，今天不會再重複通知。請確認 Portaly 與 Cloudflare 的簽章金鑰相同，並對照 Portaly 訂單，漏發的用 CSV 補發。',
      });
    }
    return json({ error: 'INVALID_SIGNATURE' }, 401);
  }
  const ours = text(data.productId) === env.PORTALY_PRODUCT_ID.trim();
  console.log(`portaly webhook accepted: event=${text(body?.event).slice(0, 20)} productMatches=${ours}`);
  if (!ours && forwards(env, data)) return forward(env, bytes, headers);
  if (!ours || !['paid', 'refund'].includes(body?.event)) return json({ status: 'ignored' });
  const orderId = text(data.id), email = normalizeEmail(text(data.customerData?.email));
  if (body.event === 'refund' && orderId) return refund(env, orderId, email);
  if (!orderId || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    await report(env, 'WEBHOOK_INVALID_ORDER', { orderId, email, detail: 'order id or buyer email missing' });
    return json({ status: 'pending' });
  }
  let result;
  try {
    result = await issueAndDeliver(env, { orderId, email, source: 'webhook', origin: env.PUBLIC_ORIGIN.trim().replace(/\/+$/, '') });
  } catch (err) {
    await report(env, 'ISSUE_FAILED', { orderId, email, detail: String(err?.message || err).split(':')[0].slice(0, 100) });
    return json({ error: 'ISSUE_FAILED' }, 500);
  }
  if (!result.created) {
    // An earlier attempt stopped before its mail was confirmed. Rotating here could void a key that
    // is being mailed right now, so the creator decides.
    if (result.delivery === 'pending') await report(env, 'DELIVERY_UNCONFIRMED', { id: 'unconfirmed-' + orderId, orderId, email, detail: 'key exists but its mail was never confirmed', advice: '請過幾分鐘再看管理介面的金鑰清單：這筆訂單仍顯示 pending 才按「重寄」；已是 sent 就不用處理。' });
    return json({ status: 'duplicate' });
  }
  // deliver() already queued DELIVERY_FAILED; the creator still has to be told.
  if (result.delivery === 'failed') await notifyOwner(env, { subject: 'Aurora：訂單金鑰已建立但寄送失敗', text: `訂單編號：${orderId.slice(0, 100)}\n系統會自動重寄；多次失敗才需要你處理，屆時會再通知。` });
  return json({ status: 'issued' });
}
