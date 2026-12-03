import { generateKey, hashKey, normalizeEmail } from './keys.mjs';

export const BUYER_DAILY_REQUESTS = 500;
export const BUYER_DAILY_JOBS = 10;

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
  constructor(state) { this.state = state; }

  async fetch(request) {
    let body;
    try { body = await request.json(); } catch { return invalid(); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return invalid();
    const handler = ROUTES[new URL(request.url).pathname];
    if (!handler) return json({ error: 'NOT_FOUND' }, 404);
    return this.state.storage.transaction(txn => handler(txn, body));
  }
}

async function usageFor(txn, hash) {
  const u = await txn.get('usage:' + hash);
  return u && u.day === today() ? u : { day: today(), requests: 0, jobs: 0 };
}

async function findRecord(txn, hash) {
  if (!isText(hash)) return null;
  return (await txn.get('key:' + hash)) || null;
}

// Hashing is not a storage operation, so it must finish before the first transactional read.
async function newKey() {
  const key = generateKey();
  return { key, hash: await hashKey(key) };
}

const ROUTES = {
  async '/verify'(txn, { hash }) {
    const rec = await findRecord(txn, hash);
    if (!rec || rec.status !== 'active') return json({ error: 'KEY_INVALID' }, 401);
    if (rec.kind === 'buyer') {
      const u = await usageFor(txn, hash);
      if (u.requests >= BUYER_DAILY_REQUESTS) return json({ error: 'KEY_DAILY_REQUESTS' }, 429);
      u.requests++;
      await txn.put('usage:' + hash, u);
    }
    return json({ kind: rec.kind, orderId: rec.orderId });
  },

  async '/reserve-job'(txn, { hash }) {
    const rec = await findRecord(txn, hash);
    if (!rec || rec.status !== 'active') return json({ error: 'KEY_INVALID' }, 401);
    if (rec.kind === 'buyer') {
      const u = await usageFor(txn, hash);
      if (u.jobs >= BUYER_DAILY_JOBS) return json({ error: 'KEY_DAILY_JOBS' }, 429);
      u.jobs++;
      await txn.put('usage:' + hash, u);
    }
    return json({ ok: true });
  },

  async '/issue'(txn, { orderId, email, source }) {
    const e = validEmail(email);
    if (!isText(orderId) || !e || !SOURCES.has(source)) return invalid();
    const { key, hash } = await newKey();
    const existing = await txn.get('order:' + orderId);
    if (existing) return json({ created: false, delivery: (await txn.get('key:' + existing))?.delivery });
    await txn.put('key:' + hash, {
      kind: 'buyer', orderId, email: e, status: 'active', source, delivery: 'pending', createdAt: new Date().toISOString(),
    });
    await txn.put('order:' + orderId, hash);
    return json({ created: true, key }, 201);
  },

  async '/rotate'(txn, { orderId }) {
    if (!isText(orderId)) return invalid();
    const { key, hash } = await newKey();
    const oldHash = await txn.get('order:' + orderId);
    const rec = oldHash && await txn.get('key:' + oldHash);
    if (!rec) return json({ error: 'NOT_FOUND' }, 404);
    const next = { ...rec, status: 'active', delivery: 'pending' };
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

  async '/delivery'(txn, { orderId, delivery, error }) {
    if (!isText(orderId) || !DELIVERIES.has(delivery)) return invalid();
    const hash = await txn.get('order:' + orderId), rec = hash && await txn.get('key:' + hash);
    if (!rec) return json({ error: 'NOT_FOUND' }, 404);
    const next = { ...rec, delivery };
    if (delivery === 'failed' && typeof error === 'string') next.deliveryError = error.slice(0, 300); else delete next.deliveryError;
    await txn.put('key:' + hash, next);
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
