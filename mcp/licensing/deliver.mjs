// Issue/rotate a buyer key and mail it, recording delivery state. Never throws on mail failure.
import { buildKeyEmail, sendMail } from './mailer.mjs';

const store = (env) => env.KEYS.get(env.KEYS.idFromName('keys'));
const call = (env, route, body) => store(env).fetch('https://keys/' + route, { method: 'POST', body: JSON.stringify(body) });

async function deliver(env, { orderId, email, key, origin }) {
  const mail = buildKeyEmail({ key, endpoint: origin + '/mcp', purchaseUrl: env.PURCHASE_URL });
  try {
    await sendMail(env, { to: email, ...mail });
    await call(env, 'delivery', { orderId, delivery: 'sent' });
    return 'sent';
  } catch (err) {
    const detail = String(err && err.message || 'MAIL_FAILED').slice(0, 100);
    await call(env, 'delivery', { orderId, delivery: 'failed', error: detail });
    await call(env, 'pending-add', { reason: 'DELIVERY_FAILED', orderId, email, detail });
    return 'failed';
  }
}

export async function issueAndDeliver(env, { orderId, email, source, origin }) {
  const id = typeof orderId === 'string' ? orderId.trim() : orderId;
  const res = await call(env, 'issue', { orderId: id, email, source });
  if (res.status === 400) throw new Error('INVALID_ORDER: orderId or email is invalid');
  const body = await res.json();
  if (!body.created) return { created: false };
  return { created: true, delivery: await deliver(env, { orderId: id, email, key: body.key, origin }) };
}

export async function rotateAndDeliver(env, { orderId, origin }) {
  const id = typeof orderId === 'string' ? orderId.trim() : orderId;
  const res = await call(env, 'rotate', { orderId: id });
  if (res.status === 404) throw new Error('ORDER_NOT_FOUND');
  const { key, email } = await res.json();
  return { delivery: await deliver(env, { orderId: id, email, key, origin }) };
}
