// Issue/rotate a buyer key and mail it, recording delivery state. Never throws on mail failure.
import { buildKeyEmail, licensingProfile, sendMail } from './mailer.mjs';
import { hashKey } from './keys.mjs';

const store = (env) => env.KEYS.get(env.KEYS.idFromName('keys'));
const call = (env, route, body) => store(env).fetch('https://keys/' + route, { method: 'POST', body: JSON.stringify(body) });
const note = (err) => String((err && err.message) || err).slice(0, 100);

async function deliver(env, { orderId, email, key, origin, replacement }) {
  const mail = buildKeyEmail({ key, endpoint: origin + '/mcp', purchaseUrl: env.PURCHASE_URL, replacement, profile: licensingProfile(env) });
  let detail;
  try {
    await sendMail(env, { to: email, ...mail });
  } catch (err) {
    detail = note(err);
  }
  // Bookkeeping failures never change the outcome and each step is independent.
  // Resolves to false only when the key has been replaced or disabled, so nothing more needs to be done about this mail.
  const attempt = async (route, payload) => {
    try {
      const res = await call(env, route, payload);
      if (res.status === 409) return false;
      if (!res.ok) throw new Error('HTTP ' + res.status);
    } catch (err) {
      console.error('delivery bookkeeping failed: ' + note(err));
    }
    return true;
  };
  const hash = await hashKey(key);
  if (detail === undefined) {
    const current = await attempt('delivery', { orderId, hash, delivery: 'sent' });
    if (current && replacement) for (const id of ['delivery-', 'unconfirmed-']) await attempt('pending-clear', { id: id + orderId });
    return 'sent';
  }
  const current = await attempt('delivery', { orderId, hash, delivery: 'failed', error: detail });
  if (current) await attempt('pending-add', { id: 'delivery-' + orderId, reason: 'DELIVERY_FAILED', orderId, email, detail });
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

/** `retryOf` marks an automatic attempt for a key issued at that time; it is skipped if the order has changed since. */
export async function rotateAndDeliver(env, { orderId, origin, retryOf }) {
  const id = typeof orderId === 'string' ? orderId.trim() : orderId;
  const res = await call(env, 'rotate', { orderId: id, retryOf });
  if (res.status === 409) return { delivery: 'skipped' };
  if (res.status === 410) return { delivery: 'stopped' };
  if (res.status === 404) throw new Error('ORDER_NOT_FOUND');
  const data = await readStore(res);
  return { delivery: await deliver(env, { orderId: id, email: data.email, key: data.key, origin, replacement: true }) };
}
