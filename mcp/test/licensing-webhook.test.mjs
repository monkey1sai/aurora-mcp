import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import worker, { RenderJob, AdmissionBudget, KeyStore } from '../cloud-worker.mjs';
import { ns } from './fake-env.mjs';

const SECRET = 'fixture-webhook-secret';
const PRODUCT = '3MAwq6SFZx6jPUOPnxKH';
const makeEnv = (extra = {}) => ({
  LIMITER: { limit: async () => ({ success: true }) },
  ASSETS: { fetch: async () => new Response('nf', { status: 404 }) },
  BUDGET: ns(AdmissionBudget), KEYS: ns(KeyStore), JOBS: ns(RenderJob),
  PORTALY_WEBHOOK_SECRET: SECRET, PORTALY_PRODUCT_ID: PRODUCT, PUBLIC_ORIGIN: 'https://aurora.example/',
  RESEND_API_KEY: 'fixture', MAIL_FROM: 'Aurora <keys@example.com>', OWNER_EMAIL: 'owner@example.com',
  ...extra,
});
// Shape published in Portaly's product webhook guide.
const order = (data = {}, event = 'paid') => ({
  data: {
    amount: 312, createdAt: '2024-01-31T07:42:32.151Z', currency: 'TWD',
    customerData: { customFields: [['自訂題目1', '回答A']], email: 'Buyer@example.com', name: '測試', phone: '' },
    id: 'zG143k1VNVULZxnvz0ee', productId: PRODUCT, ...data,
  },
  event, timestamp: '2024-01-31T07:42:32.151Z',
});
const hmac = (text) => createHmac('sha256', SECRET).update(text).digest('hex');
// Scheme observed on a real Portaly order: only the data object is signed.
const sign = (raw) => { try { return hmac(JSON.stringify(JSON.parse(raw).data)); } catch { return hmac(raw); } };
const post = (env, body, { signature, headers = {}, method = 'POST' } = {}) => {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  return worker.fetch(new Request('https://aurora.example/hooks/portaly', {
    method, headers: { 'content-type': 'application/json', 'x-portaly-signature': signature ?? sign(raw), ...headers },
    ...(method === 'POST' ? { body: raw } : {}),
  }), env);
};
const list = async (env) => (await env.KEYS.get('keys').fetch('https://keys/list', { method: 'POST', body: '{}' })).json();
const withMail = async (fn, status = 200) => {
  const real = globalThis.fetch, sent = [];
  globalThis.fetch = async (_url, init) => { sent.push(JSON.parse(init.body)); return new Response('{}', { status }); };
  try { await fn(sent); } finally { globalThis.fetch = real; }
};

test('a signed paid order issues one key and mails the buyer once', () => withMail(async (sent) => {
  const env = makeEnv();
  assert.equal((await post(env, order())).status, 200);
  assert.equal((await post(env, order(), { signature: 'sha256=' + sign(JSON.stringify(order())) })).status, 200);
  const { keys, pending } = await list(env);
  assert.equal(keys.length, 1); assert.equal(pending.length, 0);
  assert.equal(keys[0].orderId, 'zG143k1VNVULZxnvz0ee'); assert.equal(keys[0].source, 'webhook'); assert.equal(keys[0].delivery, 'sent');
  assert.equal(sent.length, 1); assert.deepEqual(sent[0].to, ['buyer@example.com']);
  assert.match(sent[0].text, /https:\/\/aurora\.example\/mcp/);
}));

test('a signature over the data with sorted keys is accepted', () => withMail(async (sent) => {
  const env = makeEnv(), body = order(), { productId, id, customerData, ...rest } = body.data;
  const { email, ...customer } = customerData;
  // Sent out of order, signed in alphabetical order.
  const raw = JSON.stringify({ ...body, data: { productId, id, customerData: { phone: customer.phone, email, name: customer.name, customFields: customer.customFields }, ...rest } });
  assert.equal((await post(env, raw, { signature: hmac(JSON.stringify(order().data)) })).status, 200);
  assert.equal((await list(env)).keys.length, 1); assert.deepEqual(sent.map((m) => m.to[0]), ['buyer@example.com']);
}));

test('missing, wrong or tampered signatures are rejected without side effects', () => withMail(async (sent) => {
  const env = makeEnv(), good = JSON.stringify(order());
  for (const signature of ['', 'abc', hmac('other'), hmac(good), sign(good).slice(0, 63)]) assert.equal((await post(env, good, { signature })).status, 401);
  assert.equal((await post(env, good.replace('Buyer@', 'thief@'), { signature: sign(good) })).status, 401);
  assert.equal((await post(env, 'not json')).status, 400);
  const { keys, pending } = await list(env);
  assert.equal(keys.length, 0);
  // Several rejections leave one reminder and one mail to the creator, never one per request.
  assert.deepEqual(pending.map((p) => p.reason), ['WEBHOOK_SIGNATURE_REJECTED']);
  assert.deepEqual(sent.map((m) => m.to[0]), ['owner@example.com']);
}));

test('a retry after an interrupted first attempt alerts the creator once and keeps the key', () => withMail(async (sent) => {
  const env = makeEnv();
  await env.KEYS.get('keys').fetch('https://keys/issue', { method: 'POST', body: JSON.stringify({ orderId: order().data.id, email: 'buyer@example.com', source: 'webhook' }) });
  for (let i = 0; i < 2; i++) assert.equal((await post(env, order())).status, 200);
  const { keys, pending } = await list(env);
  assert.equal(keys.length, 1); assert.deepEqual(pending.map((p) => p.reason), ['DELIVERY_UNCONFIRMED']);
  assert.deepEqual(sent.map((m) => m.to[0]), ['owner@example.com']);
}));

test('work continues through waitUntil when the sender disconnects', () => withMail(async () => {
  const env = makeEnv(), raw = JSON.stringify(order()), waited = [];
  const request = new Request('https://aurora.example/hooks/portaly', { method: 'POST', headers: { 'x-portaly-signature': sign(raw) }, body: raw });
  await worker.fetch(request, env, { waitUntil: (p) => waited.push(p) });
  assert.equal(waited.length, 1); await waited[0];
  assert.equal((await list(env)).keys[0].delivery, 'sent');
}));

test('other products and unknown events are acknowledged without effect', () => withMail(async (sent) => {
  const env = makeEnv();
  for (const body of [order({ productId: 'another' }), order({}, 'shipped'), order({ productId: 'another' }, 'refund')]) assert.equal((await post(env, body)).status, 200);
  const { keys, pending } = await list(env);
  assert.equal(keys.length + pending.length + sent.length, 0);
}));

test('a refund disables the key and tells the owner once', () => withMail(async (sent) => {
  const env = makeEnv(); await post(env, order()); await post(env, order({ id: 'other-order' }));
  const key = sent[0].text.match(/aur_[A-Za-z0-9_-]+/)[0];
  const use = async () => (await worker.fetch(new Request('https://aurora.example/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' }), env)).status;
  assert.notEqual(await use(), 401);
  assert.equal((await post(env, order({}, 'refund'), { signature: 'bad' })).status, 401); assert.notEqual(await use(), 401);
  sent.length = 0; await env.KEYS.get('keys').fetch('https://keys/pending-clear', { method: 'POST', body: JSON.stringify({ id: (await list(env)).pending[0].id }) });
  // A repeated refund or payment notice changes nothing more.
  for (const event of ['refund', 'refund', 'paid']) assert.equal((await post(env, order({}, event))).status, 200);
  assert.equal(await use(), 401);
  assert.deepEqual(sent.map((m) => m.to[0]), ['owner@example.com']); assert.match(sent[0].subject, /已退款/);
  const { keys, pending } = await list(env);
  assert.equal(pending.length, 0);
  assert.deepEqual(Object.fromEntries(keys.map((k) => [k.orderId, k.status])), { [order().data.id]: 'disabled', 'other-order': 'active' });
}));

test('a refund before the key mail arrived drops the resend reminder', () => withMail(async () => {
  const env = makeEnv(); await post(env, order()); assert.equal((await list(env)).pending.length, 1);
  await post(env, order({}, 'refund'));
  const { keys, pending } = await list(env); assert.equal(keys[0].status, 'disabled'); assert.equal(pending.length, 0);
}, 500));

test('a payment notice that arrives after the refund does not issue a key', () => withMail(async (sent) => {
  const env = makeEnv();
  for (const event of ['refund', 'refund', 'paid', 'paid']) assert.equal((await post(env, order({}, event))).status, 200);
  const { keys, pending } = await list(env);
  assert.deepEqual(keys.map((k) => k.status), ['disabled']); assert.deepEqual(pending.map((p) => p.reason), ['REFUND_NO_KEY']);
  assert.deepEqual(sent.map((m) => m.to[0]), ['owner@example.com']); assert.match(sent[0].subject, /找不到/);
}));

test('a refund leaves no reminder that would lead to a new key', () => withMail(async () => {
  // Refunded while the key mail is on its way and then fails.
  const env = makeEnv(); let first = true;
  globalThis.fetch = async () => { if (first) { first = false; await post(env, order({}, 'refund')); } return new Response('{}', { status: 500 }); };
  await post(env, order());
  // Refunded with the mail never confirmed, then the payment notice is repeated.
  const call = (route, body) => env.KEYS.get('keys').fetch('https://keys/' + route, { method: 'POST', body: JSON.stringify(body) });
  await call('issue', { orderId: 'cut-off', email: 'b@example.com', source: 'webhook' });
  for (const event of ['refund', 'paid']) await post(env, order({ id: 'cut-off' }, event));
  const { keys, pending } = await list(env);
  assert.deepEqual(keys.map((k) => k.status), ['disabled', 'disabled']); assert.deepEqual(pending, []);
}));

test('a refund that could not be handled can be retried and is reported', () => withMail(async (sent) => {
  assert.equal((await post(makeEnv(), order({ id: '' }, 'refund'))).status, 200); assert.equal(sent.length, 1);
  const down = makeEnv({ KEYS: { idFromName: (n) => n, get: () => ({ fetch: async () => new Response('x', { status: 500 }) }) } });
  assert.equal((await post(down, order({}, 'refund'))).status, 500); assert.match(sent[1].text, /按「停用」/);
}));

test('an order without a usable id or email goes to pending and notifies the owner', () => withMail(async (sent) => {
  const env = makeEnv();
  assert.equal((await post(env, order({ customerData: { email: 'nope' } }))).status, 200);
  const { keys, pending } = await list(env);
  assert.equal(keys.length, 0); assert.equal(pending[0].reason, 'WEBHOOK_INVALID_ORDER');
  assert.deepEqual(sent[0].to, ['owner@example.com']);
}));

test('a keystore failure answers 500 so the sender can retry, and tells the owner', () => withMail(async (sent) => {
  const env = makeEnv({ KEYS: { idFromName: (n) => n, get: () => ({ fetch: async () => new Response('x', { status: 500 }) }) } });
  assert.equal((await post(env, order())).status, 500);
  assert.deepEqual(sent.map((m) => m.to[0]), ['owner@example.com']);
}));

test('a failed key mail is kept for resending and reported', () => withMail(async () => {
  const env = makeEnv();
  assert.equal((await post(env, order())).status, 200);
  const { keys, pending } = await list(env);
  assert.equal(keys[0].delivery, 'failed'); assert.equal(pending[0].reason, 'DELIVERY_FAILED');
}, 500));

test('fails closed when unconfigured, rate limited, oversized or not POST', async () => {
  for (const name of ['PORTALY_WEBHOOK_SECRET', 'PORTALY_PRODUCT_ID', 'PUBLIC_ORIGIN']) assert.equal((await post(makeEnv({ [name]: 'set-before-deploy' }), order())).status, 503);
  assert.equal((await post(makeEnv({ LIMITER: { limit: async () => ({ success: false }) } }), order())).status, 429);
  assert.equal((await post(makeEnv(), 'x'.repeat(70000))).status, 413);
  assert.equal((await post(makeEnv(), '', { method: 'GET' })).status, 405);
});
