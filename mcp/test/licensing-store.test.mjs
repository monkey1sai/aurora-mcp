import test from 'node:test';
import assert from 'node:assert/strict';
import { KeyStore, BUYER_DAILY_REQUESTS, BUYER_DAILY_JOBS } from '../licensing/key-store.mjs';
import { hashKey } from '../licensing/keys.mjs';
import { Storage } from './fake-storage.mjs';

const store = () => { const state = { storage: new Storage() }; const s = new KeyStore(state); s.state = state; return s; };
const call = (s, path, body) => s.fetch(new Request('https://keys' + path, { method: 'POST', body: JSON.stringify(body) }));
const issue = async (s, orderId = 'O1') => (await (await call(s, '/issue', { orderId, email: 'a@b.com', source: 'manual' })).json()).key;
const setDay = async (s, hash, day) => { const u = await s.state.storage.get('usage:' + hash); u.day = day; await s.state.storage.put('usage:' + hash, u); };

test('issue is idempotent per orderId and normalizes email', async () => {
  const s = store(); const a = await call(s, '/issue', { orderId: 'O1', email: ' A@B.com', source: 'email' });
  assert.equal(a.status, 201); const { key } = await a.json(); assert.match(key, /^aur_/);
  const b = await call(s, '/issue', { orderId: 'O1', email: 'x@y.com', source: 'csv' });
  assert.equal(b.status, 200); assert.deepEqual(await b.json(), { created: false, delivery: 'pending' });
  const list = await (await call(s, '/list', {})).json(); assert.equal(list.keys[0].email, 'a@b.com');
  assert.equal(list.keys[0].delivery, 'pending');
  assert.equal(JSON.stringify(list).includes(key), false);
  assert.equal(JSON.stringify(list).includes(await hashKey(key)), false);
  assert.equal((await call(s, '/issue', { orderId: '', email: 'a@b.com', source: 'email' })).status, 400);
  assert.equal((await call(s, '/issue', { orderId: 'O2', email: 'nope', source: 'email' })).status, 400);
  assert.equal((await call(s, '/nothing', {})).status, 404);
});

test('buyer limits 500 requests and 10 jobs per UTC day; owner bypasses', async () => {
  const s = store(); const key = await issue(s); const hash = await hashKey(key);
  assert.equal(BUYER_DAILY_REQUESTS, 500); assert.equal(BUYER_DAILY_JOBS, 10);
  for (let i = 0; i < 500; i++) assert.equal((await call(s, '/verify', { hash })).status, 200);
  const over = await call(s, '/verify', { hash }); assert.equal(over.status, 429);
  assert.deepEqual(await over.json(), { error: 'KEY_DAILY_REQUESTS' });
  for (let i = 0; i < 10; i++) assert.equal((await call(s, '/reserve-job', { hash })).status, 200);
  const jobs = await call(s, '/reserve-job', { hash }); assert.equal(jobs.status, 429);
  assert.deepEqual(await jobs.json(), { error: 'KEY_DAILY_JOBS' });
  await setDay(s, hash, '2000-01-01');
  assert.equal((await call(s, '/verify', { hash })).status, 200);
  assert.equal((await call(s, '/reserve-job', { hash })).status, 200);
  const owner = (await (await call(s, '/owner', {})).json()).key; const oh = await hashKey(owner);
  for (let i = 0; i < 600; i++) assert.equal((await call(s, '/verify', { hash: oh })).status, 200);
  for (let i = 0; i < 20; i++) assert.equal((await call(s, '/reserve-job', { hash: oh })).status, 200);
  const v = await (await call(s, '/verify', { hash: oh })).json(); assert.deepEqual(v, { kind: 'owner', orderId: null });
});

test('disabled key is rejected immediately; rotate invalidates old key', async () => {
  const s = store(); const key = await issue(s); const hash = await hashKey(key);
  const ok = await call(s, '/verify', { hash }); assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { kind: 'buyer', orderId: 'O1' });
  assert.equal((await call(s, '/status', { orderId: 'O1', status: 'disabled' })).status, 200);
  const bad = await call(s, '/verify', { hash }); assert.equal(bad.status, 401);
  assert.deepEqual(await bad.json(), { error: 'KEY_INVALID' });
  await call(s, '/status', { orderId: 'O1', status: 'active' });
  assert.equal((await call(s, '/verify', { hash })).status, 200);
  const r = await call(s, '/rotate', { orderId: 'O1' }); assert.equal(r.status, 200);
  const rot = await r.json(); assert.equal(rot.email, 'a@b.com'); assert.notEqual(rot.key, key);
  assert.equal((await call(s, '/verify', { hash })).status, 401);
  assert.equal((await call(s, '/verify', { hash: await hashKey(rot.key) })).status, 200);
  assert.equal((await call(s, '/rotate', { orderId: 'MISSING' })).status, 404);
  assert.equal((await call(s, '/status', { orderId: 'MISSING', status: 'active' })).status, 404);
  assert.equal((await call(s, '/verify', { hash: 'f'.repeat(64) })).status, 401);
});

test('rotating a disabled key yields an active key with reset delivery', async () => {
  const s = store(); const old = await issue(s); const oldHash = await hashKey(old);
  await call(s, '/delivery', { orderId: 'O1', delivery: 'failed', error: 'smtp down' });
  await call(s, '/status', { orderId: 'O1', status: 'disabled' });
  const rotated = await (await call(s, '/rotate', { orderId: 'O1' })).json();
  const newHash = await hashKey(rotated.key);
  assert.equal((await call(s, '/verify', { hash: newHash })).status, 200);
  assert.equal((await call(s, '/verify', { hash: oldHash })).status, 401);
  const list = await (await call(s, '/list', {})).json();
  assert.equal(list.keys[0].status, 'active'); assert.equal(list.keys[0].delivery, 'pending');
  assert.equal('deliveryError' in await s.state.storage.get('key:' + newHash), false);
});

test('new owner key revokes previous owner key', async () => {
  const s = store();
  const first = (await (await call(s, '/owner', {})).json()).key;
  const second = (await (await call(s, '/owner', {})).json()).key;
  assert.notEqual(first, second);
  assert.equal((await call(s, '/verify', { hash: await hashKey(first) })).status, 401);
  assert.equal((await call(s, '/verify', { hash: await hashKey(second) })).status, 200);
  assert.equal([...s.state.storage.values.keys()].filter(k => k.startsWith('key:')).length, 1);
});

test('delivery, set-email and pending bookkeeping', async () => {
  const s = store(); const key = await issue(s);
  await call(s, '/delivery', { orderId: 'O1', delivery: 'failed', error: 'smtp down' });
  await call(s, '/set-email', { orderId: 'O1', email: ' New@X.com ' });
  assert.equal((await call(s, '/set-email', { orderId: 'O1', email: 'bad' })).status, 400);
  await call(s, '/pending-add', { reason: 'no-order', email: 'q@z.com', detail: 'd' });
  let list = await (await call(s, '/list', {})).json();
  assert.equal(list.keys[0].delivery, 'failed'); assert.equal(list.keys[0].email, 'new@x.com');
  assert.equal(list.pending.length, 1); assert.equal(typeof list.pending[0].id, 'string');
  await call(s, '/delivery', { orderId: 'O1', delivery: 'sent' });
  await call(s, '/pending-clear', { id: list.pending[0].id });
  list = await (await call(s, '/list', {})).json();
  assert.equal(list.keys[0].delivery, 'sent'); assert.equal(list.pending.length, 0);
  assert.equal(JSON.stringify(list).includes('"hash"'), false); assert.equal(JSON.stringify(list).includes(key), false);
});

test('known lists only existing orderIds, trims, validates, leaks nothing', async () => {
  const s = store(); const key = await issue(s, 'O1');
  const res = await call(s, '/known', { orderIds: [' O1 ', 'O2', 'O1'] });
  assert.equal(res.status, 200);
  const text = JSON.stringify(await res.json());
  assert.equal(text, '{"known":["O1"]}');
  assert.equal(text.includes(key) || text.includes('a@b.com'), false);
  assert.equal((await call(s, '/known', { orderIds: 'O1' })).status, 400);
  assert.equal((await call(s, '/known', { orderIds: ['O1', 5] })).status, 400);
  assert.equal((await call(s, '/known', { orderIds: Array.from({ length: 5001 }, (_, i) => 'x' + i) })).status, 400);
  assert.equal((await call(s, '/known', { orderIds: Array.from({ length: 5000 }, (_, i) => 'x' + i) })).status, 200);
});
