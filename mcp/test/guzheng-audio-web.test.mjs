// Can a web page of any origin download a buyer's WAV with the key in a header, and is that the only thing opened?
// `page` does what a browser does with a cross-origin fetch: it asks first when the request is not a simple one,
// and hands the answer to the script only when the server allows it. A refusal is all the script ever learns
// ("Load failed" in Safari, "Failed to fetch" in Chrome).
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import worker, { AdmissionBudget, GuzhengWorks, KeyStore, RenderJob } from '../guzheng-commerce/buyer-worker.mjs';
import { createPrivateGuzhengHost, privateJobCall, privateRoutes } from '../guzheng/private-host.mjs';
import { audioBody } from '../guzheng/render-store.mjs';
import { digestChunks, wavChunks } from '../guzheng/wav-chunks.mjs';
import { hashKey } from '../licensing/keys.mjs';
import { Storage } from './fake-storage.mjs';

const config = JSON.parse(readFileSync(new URL('../../wrangler.guzheng.jsonc', import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, ''));
const ORIGIN = config.vars.PUBLIC_ORIGIN, SECRET = 'synthetic-portaly-secret', JOB = '11111111-2222-3333-4444-555555555555';
const FOREIGN = ['https://tool.example', 'null', 'http://localhost:8080'];
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const bindings = ['KEYS', 'BUDGET', 'JOBS', 'WORKS', 'LIMITER', 'GUZHENG_PRIVATE_SAMPLES'];
const cors = response => [...response.headers.keys()].filter(name => name.startsWith('access-control-'));

function namespace(Class, env) {
  const instances = new Map(), identity = hex => ({ toString: () => hex, equals: other => other?.toString() === hex });
  return {
    instances, idFromName: name => identity(digest(String(name))),
    get(id) {
      const hex = id.toString();
      if (!instances.has(hex)) instances.set(hex, new Class({ id: identity(hex), storage: new Storage() }, env));
      return { fetch: (input, init) => instances.get(hex).fetch(new Request(input, init)) };
    },
  };
}
const storageOf = (binding, name) => binding.instances.get(binding.idFromName(name).toString()).state.storage;

// A paid order for each name, and one stored WAV that belongs to the first.
async function shop(t, ...orders) {
  const sent = [], env = { ...config.vars, PORTALY_WEBHOOK_SECRET: SECRET, RESEND_API_KEY: 'synthetic', OWNER_EMAIL: 'owner@example.test',
    ADMIN_TOKEN: 'synthetic-admin', LIMITER: { limit: async () => ({ success: true }) } };
  Object.assign(env, { KEYS: namespace(KeyStore, env), BUDGET: namespace(AdmissionBudget, env), JOBS: namespace(RenderJob, env), WORKS: namespace(GuzhengWorks, env) });
  t.mock.method(globalThis, 'fetch', async (_url, init) => { sent.push(JSON.parse(init.body)); return new Response('{}'); });
  t.mock.method(console, 'log', () => {});
  const hook = async (event, orderId) => {
    const data = { id: orderId, productId: config.vars.PORTALY_PRODUCT_ID, customerData: { email: orderId + '@example.test' } };
    assert.equal((await worker.fetch(new Request(ORIGIN + '/hooks/portaly', { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-portaly-signature': createHmac('sha256', SECRET).update(JSON.stringify(data)).digest('hex') },
      body: JSON.stringify({ event, data }) }), env)).status, 200);
  };
  const keys = [];
  for (const order of orders) { await hook('paid', order); keys.push(/aur_[A-Za-z0-9_-]{43}/.exec(sent.at(-1).text)[0]); }
  const L = Float32Array.from({ length: 80000 }, (_, i) => Math.sin(i * 0.01)), audio = wavChunks({ L, R: L }, 48000, 24, 65536), { sha256, each } = await digestChunks(audio);
  const info = { id: JOB, status: 'artifact-ready', renderer: 'private-local', expiresAt: Date.now() + 3600000, bytes: audio.bytes, sha256, metrics: { peakDb: -1 } };
  assert.equal((await privateJobCall(env, { origin: ORIGIN }, JOB, await hashKey(keys[0]), privateRoutes.store, audioBody(info, each, audio))).status, 201);
  return { env, keys, info, refund: order => hook('refund', order) };
}

// The Fetch standard's CORS protocol, as far as a GET with at most an Authorization header needs it.
async function page(env, origin, route, { method = 'GET', headers = {} } = {}) {
  const failed = reason => { throw new TypeError('Load failed: ' + reason); };
  const allows = response => [origin, '*'].includes(response.headers.get('access-control-allow-origin')) || failed('no access-control-allow-origin, status ' + response.status);
  const list = (response, name) => (response.headers.get(name) ?? '').toLowerCase().split(',').map(item => item.trim()).filter(Boolean);
  const asked = Object.keys(headers).map(name => name.toLowerCase()).sort();
  if (asked.length || !['GET', 'HEAD', 'POST'].includes(method)) {
    const preflight = await worker.fetch(new Request(ORIGIN + route, { method: 'OPTIONS', headers: { origin, 'access-control-request-method': method,
      ...(asked.length ? { 'access-control-request-headers': asked.join(',') } : {}) } }), env);
    allows(preflight);
    if (!preflight.ok) failed('preflight status ' + preflight.status);
    if (!['GET', 'HEAD', 'POST', ...list(preflight, 'access-control-allow-methods').map(name => name.toUpperCase())].includes(method)) failed('method ' + method);
    const allowed = list(preflight, 'access-control-allow-headers');
    // A wildcard never covers Authorization.
    for (const name of asked) if (!allowed.includes(name) && !(allowed.includes('*') && name !== 'authorization')) failed('header ' + name);
  }
  const response = await worker.fetch(new Request(ORIGIN + route, { method, headers: { origin, ...headers } }), env);
  allows(response);
  const readable = ['cache-control', 'content-language', 'content-length', 'content-type', 'expires', 'last-modified', 'pragma', ...list(response, 'access-control-expose-headers')];
  return { status: response.status, headers: Object.fromEntries([...response.headers].filter(([name]) => readable.includes(name))), bytes: new Uint8Array(await response.arrayBuffer()) };
}
const bearer = key => ({ headers: { authorization: 'Bearer ' + key } });
const route = (id = JOB) => `/jobs/${id}/audio`;

test('a page of any origin downloads the WAV with the key in a header, and reads its size and name', async t => {
  const { env, keys: [key], info } = await shop(t, 'order-page');
  for (const origin of [...FOREIGN, ORIGIN]) {
    const { status, headers, bytes } = await page(env, origin, route(), bearer(key));
    assert.equal(status, 200, origin); assert.equal(digest(bytes), info.sha256, origin);
    assert.equal(headers['content-type'], 'audio/wav'); assert.equal(headers['content-length'], String(info.bytes));
    assert.equal(headers['content-disposition'], `inline; filename="guzheng-${JOB}.wav"`);
  }
});

test('a page can read why a download was refused', async t => {
  const { env, keys: [mine, other, gone], refund } = await shop(t, 'order-mine', 'order-other', 'order-gone');
  await refund('order-gone');
  const refused = async (label, status, error, path, init, target = env) => {
    const answer = await page(target, 'null', path, init);
    assert.equal(answer.status, status, label); assert.equal(JSON.parse(new TextDecoder().decode(answer.bytes)).error, error, label);
  };
  await refused('no key', 401, 'KEY_REQUIRED', route());
  await refused('a key nobody bought', 403, 'GUZHENG_ACCESS_DENIED', route(), bearer('aur_' + 'A'.repeat(43)));
  await refused('a key that did not render it', 403, 'GUZHENG_ACCESS_DENIED', route(), bearer(other));
  await refused('a refunded key', 403, 'GUZHENG_ACCESS_DENIED', route(), bearer(gone));
  await refused('no such job', 403, 'GUZHENG_ACCESS_DENIED', route(crypto.randomUUID()), bearer(mine));
  await refused('a query in the address', 403, 'GUZHENG_ACCESS_DENIED', route() + '?t=1', bearer(mine));
  await refused('too many requests', 429, 'RATE_LIMIT', route(), bearer(mine), { ...env, LIMITER: { limit: async () => ({ success: false }) } });
  await refused('not configured', 503, 'PRIVATE_HOST_UNAVAILABLE', route(), bearer(mine), { ...env, BUDGET: undefined });
  const jobs = storageOf(env.JOBS, JOB), job = await jobs.get('job');
  await jobs.put('job', { ...job, expiresAt: Date.now() - 1 });
  await refused('expired', 403, 'GUZHENG_ACCESS_DENIED', route(), bearer(mine));
});

test('asking for permission needs no key and reaches no key store, quota, limiter or object', async () => {
  const touched = [], env = { ...config.vars };
  for (const name of bindings) Object.defineProperty(env, name, { enumerable: true, get() { touched.push(name); throw new Error(name); } });
  for (const origin of FOREIGN) {
    const response = await worker.fetch(new Request(ORIGIN + route(), { method: 'OPTIONS',
      headers: { origin, 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization' } }), env);
    assert.equal(response.status, 204); assert.equal(await response.text(), '');
    assert.deepEqual(Object.fromEntries(response.headers), { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET',
      'access-control-allow-headers': 'authorization', 'access-control-max-age': '600', 'cache-control': 'no-store' });
  }
  assert.deepEqual(touched, []);
});

test('a page gets no cookies, no other method and no internal header, and a download changes no counter', async t => {
  const { env, keys: [key] } = await shop(t, 'order-limits');
  const counters = () => structuredClone([storageOf(env.KEYS, 'keys').values, env.BUDGET.instances.size]);
  const before = counters();
  await page(env, 'null', route(), bearer(key));
  assert.deepEqual(counters(), before);
  for (const method of ['PUT', 'DELETE', 'PATCH']) await assert.rejects(page(env, 'null', route(), { method, ...bearer(key) }), /Load failed: method/);
  await assert.rejects(page(env, 'null', route(), { headers: { ...bearer(key).headers, 'x-aurora-private-owner': await hashKey(key) } }), /Load failed: header x-aurora-private-owner/);
  for (const init of [{ method: 'POST' }, { method: 'PUT' }, { method: 'HEAD' }, { headers: { 'x-aurora-private-owner': 'a'.repeat(64) } }]) {
    const response = await worker.fetch(new Request(ORIGIN + route(), { ...init, headers: { origin: 'null', ...bearer(key).headers, ...init.headers } }), env);
    assert.equal(response.status, 403); assert.equal(response.headers.get('access-control-allow-credentials'), null);
  }
});

// Passes before and after the change: nothing outside the header form of the download was opened.
test('every other address answers a foreign origin as it always did', async t => {
  const { env, keys: [key] } = await shop(t, 'order-closed'), closed = { ...env };
  const reached = [];
  for (const name of bindings) Object.defineProperty(closed, name, { enumerable: true, get() { reached.push(name); return env[name]; } });
  const paths = ['/', '/health', '/mcp', '/mcp/k/' + key, '/admin', '/admin/', '/admin/api/list', '/admin/api/owner-key', '/hooks/portaly', '/studio.html', '/jobs', '/jobs/',
    `/jobs/${JOB}`, `/jobs/${JOB}/project`, `/jobs/${JOB}/status`, `/jobs/${JOB}/audio/`, `/jobs/${JOB}/audio/k`, `/jobs/${JOB}/audio/k/${key}`, `/jobs/${JOB}/audio/k/${key}/`, `/jobs/${JOB}/audio/x`,
    `/jobs/${JOB}/audio.wav`, `/jobs/${JOB.slice(1)}/audio`, `/jobs//audio`, `//jobs/${JOB}/audio`, `/x/jobs/${JOB}/audio`, `/mcp/jobs/${JOB}/audio`, ...Object.values(privateRoutes)];
  for (const path of paths) for (const origin of FOREIGN) for (const method of ['GET', 'HEAD', 'POST', 'OPTIONS']) {
    const label = [method, path.replace(key, '<key>'), origin].join(' ');
    const response = await worker.fetch(new Request(ORIGIN + path, { method, headers: { origin, ...bearer(path.startsWith('/admin') ? 'synthetic-admin' : key).headers,
      'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization' } }), closed);
    assert.equal(response.status, 403, label); assert.deepEqual(await response.json(), { error: 'ORIGIN_REJECTED' }, label);
    assert.deepEqual(Object.fromEntries(response.headers), { 'cache-control': 'no-store', 'content-type': 'application/json' }, label);
  }
  assert.deepEqual(reached, []);
  // The second check, behind the entry, still refuses a foreign origin for MCP.
  assert.equal((await createPrivateGuzhengHost(env).authorize(new Request(ORIGIN + '/mcp', { method: 'POST', headers: { origin: 'null', ...bearer(key).headers } }))).status, 403);
  // Without a foreign origin these still work, and none of them invites other pages.
  for (const [path, status, init] of [['/health', 200], ['/admin', 200], ['/admin/api/list', 200, bearer('synthetic-admin')], ['/hooks/portaly', 405], ['/mcp', 401], ['/jobs/x', 403]]) {
    for (const headers of [{}, { origin: ORIGIN }]) {
      const response = await worker.fetch(new Request(ORIGIN + path, { headers: { ...headers, ...init?.headers } }), env);
      assert.equal(response.status, status, path); assert.deepEqual(cors(response), [], path);
    }
  }
});

test('the address with the key still opens in a browser, keeps the key out of the file name and is not opened to pages', async t => {
  const { env, keys: [key, other], info } = await shop(t, 'order-address', 'order-stranger');
  // A link or the address bar sends no Origin.
  const open = suffix => worker.fetch(new Request(ORIGIN + route() + suffix), env);
  const response = await open('/k/' + key);
  assert.equal(response.status, 200); assert.equal(digest(new Uint8Array(await response.arrayBuffer())), info.sha256);
  assert.equal(response.headers.get('content-disposition'), `inline; filename="guzheng-${JOB}.wav"`); assert.deepEqual(cors(response), []);
  assert.equal((await open('/k/' + other)).status, 403);
  await assert.rejects(page(env, 'null', route() + '/k/' + key), /Load failed/);
});
