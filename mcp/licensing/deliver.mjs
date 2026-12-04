// Issue/rotate a buyer key and mail it, recording delivery state. Never throws on mail failure.
import { buildKeyEmail, sendMail } from './mailer.mjs';

const store = (env) => env.KEYS.get(env.KEYS.idFromName('keys'));
const call = (env, route, body) => store(env).fetch('https://keys/' + route, { method: 'POST', body: JSON.stringify(body) });
const note = (err) => String((err && err.message) || err).slice(0, 100);

async function deliver(env, { orderId, email, key, origin, replacement }) {
  const mail = buildKeyEmail({ key, endpoint: origin + '/mcp', purchaseUrl: env.PURCHASE_URL, replacement });
  let detail;
  try {
    await sendMail(env, { to: email, ...mail });
  } catch (err) {
    detail = note(err);
  }
  // Bookkeeping failures never change the outcome and each step is independent.
  const attempt = async (route, payload) => {
    try {
      const res = await call(env, route, payload);
      if (!res.ok) throw new Error('HTTP ' + res.status);
    } catch (err) {
      console.error('delivery bookkeeping failed: ' + note(err));
    }
  };
  if (detail === undefined) {
    await attempt('delivery', { orderId, delivery: 'sent' });
    if (replacement) await attempt('pending-clear', { id: 'delivery-' + orderId });
    return 'sent';
  }
  await attempt('delivery', { orderId, delivery: 'failed', error: detail });
  await attempt('pending-add', { id: 'delivery-' + orderId, reason: 'DELIVERY_FAILED', orderId, email, detail });
  return 'failed';
}

// Parse a keystore response; anything unexpected throws before any mail is sent.
const readStore = async (res) => {
  if (!res.ok) throw new Error('KEYSTORE_FAILED: HTTP ' + res.status);
  const data = await res.json();
  if (data.created === false) return data;
  if (typeof data.key !== 'string' || !data.key.startsWith('aur_')) throw new Error('KEYSTORE_FAILED: HTTP ' + res.status);
  return data;
};

export async function issueAndDeliver(env, { orderId, email, source, origin }) {
  const id = typeof orderId === 'string' ? orderId.trim() : orderId;
  const res = await call(env, 'issue', { orderId: id, email, source });
  if (res.status === 400) throw new Error('INVALID_ORDER: orderId or email is invalid');
  const data = await readStore(res);
  if (!data.created) return { created: false, delivery: data.delivery };
  return { created: true, delivery: await deliver(env, { orderId: id, email, key: data.key, origin }) };
}

/** `retry` marks an automatic attempt, which counts towards the key store's retry limit. */
export async function rotateAndDeliver(env, { orderId, origin, retry = false }) {
  const id = typeof orderId === 'string' ? orderId.trim() : orderId;
  const res = await call(env, 'rotate', { orderId: id, retry });
  if (res.status === 404) throw new Error('ORDER_NOT_FOUND');
  const data = await readStore(res);
  return { delivery: await deliver(env, { orderId: id, email: data.email, key: data.key, origin, replacement: true }) };
}
