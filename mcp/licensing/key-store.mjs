import { generateKey, hashKey, normalizeEmail } from './keys.mjs';
import { rotateAndDeliver } from './deliver.mjs';
import { notifyOwner } from './mailer.mjs';
import { configured } from './config.mjs';

export const BUYER_DAILY_REQUESTS = 500;
export const BUYER_DAILY_JOBS = 10;
/** Minutes to wait before each automatic resend of a key mail that was never confirmed as sent. */
export const RETRY_MINUTES = [5, 30, 120, 360, 720];

const SOURCES = new Set(['email', 'csv', 'manual', 'webhook']);
const STATUSES = new Set(['active', 'disabled']);
const DELIVERIES = new Set(['sent', 'failed']);
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const invalid = () => json({ error: 'INVALID_ARGUMENT' }, 400);
const today = () => new Date().toISOString().slice(0, 10);
const isText = v => typeof v === 'string' && v.trim() !== '';
const validEmail = v => { if (!isText(v)) return null; const e = normalizeEmail(v); return e.includes('@') ? e : null; };

/** Durable Object holding one key record per purchased order plus the owner key. Only SHA-256 hashes are stored. */
export class KeyStore {
  constructor(state, env) { this.state = state; this.env = env; }

  async fetch(request) {
    let body;
    try { body = await request.json(); } catch { return invalid(); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return invalid();
    const route = new URL(request.url).pathname, handler = ROUTES[route];
    if (!handler) return json({ error: 'NOT_FOUND' }, 404);
    const res = await this.state.storage.transaction(txn => handler(txn, body));
    // A new key is about to be mailed, or an unsent order is active again: check later that the mail really went out.
    if (res.ok && (route === '/rotate' || res.status === 201 && route === '/issue' || route === '/status' && body.status === 'active')) await this.wake(Date.now() + RETRY_MINUTES[0] * 60000);
    return res;
  }

  // The key is already stored, so a scheduling problem must not stop its mail.
  async wake(at) {
    try {
      const current = await this.state.storage.getAlarm();
      if (current === null || current > at) await this.state.storage.setAlarm(at);
    } catch (err) {
      console.error('key mail retry not scheduled: ' + String(err?.message || err).slice(0, 100));
    }
  }

  /** Mail a fresh key for every order whose key mail failed or was cut off. Only hashes are stored, so the old key cannot be mailed again. */
  async alarm() {
    const { storage } = this.state;
    if (!configured(this.env?.PUBLIC_ORIGIN)) return;
    const local = { idFromName: String, get: () => ({ fetch: (url, init) => this.fetch(new Request(url, init)) }) };
    const env = Object.create(this.env, { KEYS: { value: local } });
    const origin = this.env.PUBLIC_ORIGIN.trim().replace(/\/+$/, '');
    // A Worker run allows 50 outside requests and each order sends a mail; the rest waits for the next alarm.
    for (const rec of (await unsent(storage)).filter(r => dueAt(r) <= Date.now()).slice(0, 20)) {
      const { orderId } = rec;
      try {
        const { delivery } = await rotateAndDeliver(env, { orderId, origin, retryOf: rec.issuedAt });
        if (delivery === 'stopped') await notifyOwner(env, { subject: 'Aurora：金鑰信多次寄送失敗', text: `訂單編號：${orderId.slice(0, 100)}\n系統已停止自動重寄。請確認寄信服務與買家 email，再到管理介面按「重寄」。` });
      } catch (err) {
        console.error('key mail retry failed: ' + String(err?.message || err).slice(0, 100));
      }
    }
    const next = Math.min(...(await unsent(storage)).map(dueAt));
    if (Number.isFinite(next)) await storage.setAlarm(Math.max(next, Date.now() + 60000));
  }
}

// After the last attempt, one more check tells the owner if that mail was not confirmed either.
const dueAt = rec => rec.issuedAt + (RETRY_MINUTES[rec.retries || 0] ?? RETRY_MINUTES[0]) * 60000;
// Orders from before automatic resending, and orders it gave up on, have no issuedAt and are left alone.
const unsent = async storage => [...(await storage.list({ prefix: 'key:' })).values()].filter(rec =>
  rec.kind === 'buyer' && rec.status === 'active' && rec.delivery !== 'sent' && rec.issuedAt);

async function usageFor(txn, hash) {
  const u = await txn.get('usage:' + hash);
  return u && u.day === today() ? u : { day: today(), requests: 0, jobs: 0 };
}

async function findRecord(txn, hash) {
  if (!isText(hash)) return null;
  return (await txn.get('key:' + hash)) || null;
}

async function activeRecord(txn, hash) {
  const record = await findRecord(txn, hash);
  return record?.status === 'active' ? record : null;
}

// Hashing is not a storage operation, so it must finish before the first transactional read.
async function newKey() {
  const key = generateKey();
  return { key, hash: await hashKey(key) };
}

const ROUTES = {
  async '/verify'(txn, { hash }) {
    const rec = await activeRecord(txn, hash);
    if (!rec) return json({ error: 'KEY_INVALID' }, 401);
    if (rec.kind === 'buyer') {
      const u = await usageFor(txn, hash);
      if (u.requests >= BUYER_DAILY_REQUESTS) return json({ error: 'KEY_DAILY_REQUESTS' }, 429);
      u.requests++;
      await txn.put('usage:' + hash, u);
    }
    return json({ kind: rec.kind, orderId: rec.orderId });
  },

  async '/reserve-job'(txn, { hash }) {
    const rec = await activeRecord(txn, hash);
    if (!rec) return json({ error: 'KEY_INVALID' }, 401);
    if (rec.kind === 'buyer') {
      const u = await usageFor(txn, hash);
      if (u.jobs >= BUYER_DAILY_JOBS) return json({ error: 'KEY_DAILY_JOBS' }, 429);
      u.jobs++;
      await txn.put('usage:' + hash, u);
    }
    return json({ ok: true });
  },

  // Reached only through the application-owned KEYS binding. Leave usage and alarms untouched.
  // A caller that names an order is answered only for the current buyer key of that order.
  async '/revalidate-guzheng'(txn, { hash, orderId }) {
    const rejected = () => json({ error: 'KEY_INVALID' }, 401);
    if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) return rejected();
    const rec = await activeRecord(txn, hash);
    if (!rec || (rec.expiresAt !== undefined && (!Number.isSafeInteger(rec.expiresAt) || rec.expiresAt <= Date.now()))) {
      return rejected();
    }
    if (orderId !== undefined && (rec.kind !== 'buyer' || !isText(orderId) || rec.orderId !== orderId)) return rejected();
    const index = rec.kind === 'buyer' && isText(rec.orderId) ? 'order:' + rec.orderId
      : rec.kind === 'owner' && rec.orderId === null ? 'owner' : null;
    return index && await txn.get(index) === hash ? json({ ok: true }) : rejected();
  },

  async '/issue'(txn, { orderId, email, source }) {
    const e = validEmail(email);
    if (!isText(orderId) || !e || !SOURCES.has(source)) return invalid();
    const { key, hash } = await newKey();
    const existing = await txn.get('order:' + orderId);
    if (existing) {
      const rec = await txn.get('key:' + existing);
      return json({ created: false, delivery: rec?.status === 'disabled' ? 'disabled' : rec?.delivery });
    }
    await txn.put('key:' + hash, {
      kind: 'buyer', orderId, email: e, status: 'active', source, delivery: 'pending', createdAt: new Date().toISOString(), issuedAt: Date.now(),
    });
    await txn.put('order:' + orderId, hash);
    return json({ created: true, key }, 201);
  },

  async '/rotate'(txn, { orderId, retryOf }) {
    if (!isText(orderId)) return invalid();
    const { key, hash } = await newKey();
    const oldHash = await txn.get('order:' + orderId);
    const rec = oldHash && await txn.get('key:' + oldHash);
    if (!rec) return json({ error: 'NOT_FOUND' }, 404);
    if (retryOf) {
      if (rec.status !== 'active' || rec.delivery === 'sent' || rec.issuedAt !== retryOf) return json({ error: 'CHANGED' }, 409);
      // A used key proves the mail arrived; replacing it would cut the buyer off.
      if (await txn.get('usage:' + oldHash)) {
        const { deliveryError, ...used } = rec;
        await txn.put('key:' + oldHash, { ...used, delivery: 'sent' });
        for (const id of ['delivery-', 'unconfirmed-']) await txn.delete('pending:' + id + orderId);
        return json({ error: 'IN_USE' }, 409);
      }
      if ((rec.retries || 0) >= RETRY_MINUTES.length) {
        const { issuedAt, ...stopped } = rec, detail = 'automatic resending stopped';
        await txn.put('key:' + oldHash, { ...stopped, delivery: 'failed', deliveryError: rec.deliveryError || detail });
        await ROUTES['/pending-add'](txn, { id: 'delivery-' + orderId, reason: 'DELIVERY_FAILED', orderId, email: rec.email, detail });
        return json({ error: 'STOPPED' }, 410);
      }
    }
    const next = { ...rec, status: 'active', delivery: 'pending', issuedAt: Date.now(), retries: retryOf ? (rec.retries || 0) + 1 : 0 };
    delete next.deliveryError;
    await txn.put('key:' + hash, next);
    await txn.delete('key:' + oldHash);
    await txn.delete('usage:' + oldHash);
    await txn.put('order:' + orderId, hash);
    return json({ key, email: rec.email });
  },

  async '/status'(txn, { orderId, status }) {
    if (!isText(orderId) || !STATUSES.has(status)) return invalid();
    const hash = await txn.get('order:' + orderId), rec = hash && await txn.get('key:' + hash);
    if (!rec) return json({ error: 'NOT_FOUND' }, 404);
    await txn.put('key:' + hash, { ...rec, status });
    return json({ ok: true });
  },

  // Also drops the order's resend reminders: following one would give a refunded buyer a working key.
  async '/refund'(txn, { orderId, email }) {
    if (!isText(orderId)) return invalid();
    const unused = await newKey();
    const hash = await txn.get('order:' + orderId), rec = hash && await txn.get('key:' + hash);
    if (!rec) {
      // A disabled record with a key nobody has keeps a late payment notice or a CSV import from issuing one.
      await txn.put('key:' + unused.hash, {
        kind: 'buyer', orderId, email: validEmail(email) || '', status: 'disabled', source: 'webhook', delivery: 'pending', createdAt: new Date().toISOString(), issuedAt: Date.now(),
      });
      await txn.put('order:' + orderId, unused.hash);
      await ROUTES['/pending-add'](txn, { id: 'refund-' + orderId, reason: 'REFUND_NO_KEY', orderId, email, detail: 'refunded order had no key' });
      return json({ changed: true, hadKey: false });
    }
    for (const id of ['delivery-', 'unconfirmed-']) await txn.delete('pending:' + id + orderId);
    await txn.put('key:' + hash, { ...rec, status: 'disabled' });
    return json({ changed: rec.status !== 'disabled', hadKey: true });
  },

  // `hash` names the mailed key; a result for a key that has since been replaced is refused.
  async '/delivery'(txn, { orderId, hash: mailed, delivery, error }) {
    if (!isText(orderId) || !DELIVERIES.has(delivery)) return invalid();
    const hash = await txn.get('order:' + orderId), rec = hash && await txn.get('key:' + hash);
    if (!rec) return json({ error: 'NOT_FOUND' }, 404);
    if (mailed && mailed !== hash) return json({ error: 'REPLACED' }, 409);
    const next = { ...rec, delivery };
    if (delivery === 'failed' && typeof error === 'string') next.deliveryError = error.slice(0, 300); else delete next.deliveryError;
    await txn.put('key:' + hash, next);
    // No resend reminder for a disabled order.
    if (delivery === 'failed' && rec.status === 'disabled') return json({ error: 'DISABLED' }, 409);
    return json({ ok: true });
  },

  async '/set-email'(txn, { orderId, email }) {
    const e = validEmail(email);
    if (!isText(orderId) || !e) return invalid();
    const hash = await txn.get('order:' + orderId), rec = hash && await txn.get('key:' + hash);
    if (!rec) return json({ error: 'NOT_FOUND' }, 404);
    await txn.put('key:' + hash, { ...rec, email: e });
    return json({ ok: true });
  },

  async '/owner'(txn) {
    const { key, hash } = await newKey();
    const oldHash = await txn.get('owner');
    await txn.put('key:' + hash, {
      kind: 'owner', orderId: null, email: null, status: 'active', source: 'manual', delivery: 'sent', createdAt: new Date().toISOString(),
    });
    if (oldHash) { await txn.delete('key:' + oldHash); await txn.delete('usage:' + oldHash); }
    await txn.put('owner', hash);
    return json({ key });
  },

  async '/known'(txn, { orderIds }) {
    if (!Array.isArray(orderIds) || orderIds.length > 5000 || !orderIds.every(isText)) return invalid();
    const known = [];
    for (const id of new Set(orderIds.map(v => v.trim()))) if (await txn.get('order:' + id)) known.push(id);
    return json({ known });
  },

  async '/list'(txn) {
    const keys = [];
    for (const [k, rec] of await txn.list({ prefix: 'key:' })) {
      const u = await txn.get('usage:' + k.slice(4));
      const day = u && u.day === today() ? u : { requests: 0, jobs: 0 };
      keys.push({
        orderId: rec.orderId, email: rec.email, kind: rec.kind, status: rec.status, source: rec.source,
        delivery: rec.delivery, deliveryError: rec.deliveryError, createdAt: rec.createdAt,
        today: { requests: day.requests, jobs: day.jobs },
      });
    }
    const pending = [...(await txn.list({ prefix: 'pending:' })).values()];
    return json({ keys, pending });
  },

  // A caller-supplied id makes the item unique: repeats return 200 and store nothing new.
  async '/pending-add'(txn, { id, reason, orderId, email, detail }) {
    if (!isText(reason)) return invalid();
    if (isText(id) && await txn.get('pending:' + id)) return json({ id });
    const item = { id: isText(id) ? id : crypto.randomUUID(), reason, detail: typeof detail === 'string' ? detail.slice(0, 500) : '', createdAt: new Date().toISOString() };
    if (isText(orderId)) item.orderId = orderId;
    if (isText(email)) item.email = normalizeEmail(email);
    await txn.put('pending:' + item.id, item);
    return json({ id: item.id }, 201);
  },

  async '/pending-clear'(txn, { id }) {
    if (!isText(id)) return invalid();
    await txn.delete('pending:' + id);
    return json({ ok: true });
  },
};
