import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { RenderJob, AdmissionBudget, KeyStore } from '../cloud-worker.mjs';
import { designSfx } from '../../src/creation/compose.js';
import { hashKey } from '../licensing/keys.mjs';
import { Storage } from './fake-storage.mjs';

const ns = (Cls) => {
  const instances = new Map();
  const instanceFor = (id) => {
    if (!instances.has(id)) { const state = { storage: new Storage() }; instances.set(id, { state, obj: new Cls(state) }); }
    return instances.get(id);
  };
  return { idFromName: (n) => n, get: (id) => ({ fetch: (input, init) => instanceFor(id).obj.fetch(new Request(input, init)) }), instanceFor };
};
const makeEnv = () => ({
  LIMITER: { limit: async () => ({ success: true }) },
  ASSETS: { fetch: async () => new Response('nf', { status: 404 }) },
  BUDGET: ns(AdmissionBudget), KEYS: ns(KeyStore), JOBS: ns(RenderJob),
  PURCHASE_URL: 'https://shop.example/aurora',
});
const issue = async (env, orderId = 'ord-1') => {
  const r = await env.KEYS.get('keys').fetch('https://keys/issue', { method: 'POST', body: JSON.stringify({ orderId, email: 'a@b.co', source: 'manual' }) });
  const body = await r.json();
  return body['key'];
};
const rpc = (env, { path = '/mcp', headers = {}, method = 'tools/list', params = {} } = {}) =>
  worker.fetch(new Request('https://aurora.example' + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }), env);
const parse = (text) => { const line = text.split('\n').find((l) => l.startsWith('data:')); return JSON.parse(line ? line.slice(5) : text); };
const counter = (env) => env.BUDGET.instanceFor('daily').state.storage.get('counter');
const today = () => new Date().toISOString().slice(0, 10);

test('no key → 401 KEY_REQUIRED and no budget consumed', async () => {
  const env = makeEnv();
  const r = await rpc(env);
  assert.equal(r.status, 401);
  const body = await r.json();
  assert.equal(body.error, 'KEY_REQUIRED');
  assert.equal(body.purchaseUrl, 'https://shop.example/aurora');
  assert.equal(body.message, 'A purchased Aurora key is required. Send Authorization: Bearer <key> or use /mcp/k/<key>.');
  assert.equal(await counter(env), undefined);
});

test('path key works, header wins, invalid header does not fall back to path', async () => {
  const env = makeEnv(); const secret = await issue(env);
  const ok = await rpc(env, { path: '/mcp/k/' + secret });
  assert.equal(ok.status, 200);
  assert.ok(parse(await ok.text()).result.tools.length > 0);
  const hdr = await rpc(env, { headers: { authorization: 'Bearer ' + secret } });
  assert.equal(hdr.status, 200);
  const bad = await rpc(env, { path: '/mcp/k/' + secret, headers: { authorization: 'Bearer aur_wrong' } });
  assert.equal(bad.status, 401);
  assert.equal((await bad.json()).error, 'KEY_INVALID');
});

test('401 and MCP responses never contain the path key', async () => {
  const env = makeEnv(); const good = await issue(env);
  const bad = 'aur_notarealkey123';
  const r = await rpc(env, { path: '/mcp/k/' + bad });
  assert.equal(r.status, 401);
  assert.ok(!(await r.text()).includes(bad));
  const ok = await rpc(env, { path: '/mcp/k/' + good });
  assert.ok(!(await ok.text()).includes(good));
});

test('per-key request quota returns 429 KEY_DAILY_REQUESTS', async () => {
  const env = makeEnv(); const secret = await issue(env), hash = await hashKey(secret);
  await env.KEYS.instanceFor('keys').state.storage.put('usage:' + hash, { day: today(), requests: 500, jobs: 0 });
  const r = await rpc(env, { headers: { authorization: 'Bearer ' + secret } });
  assert.equal(r.status, 429);
  const text = await r.text();
  assert.equal(JSON.parse(text).error, 'KEY_DAILY_REQUESTS');
  assert.ok(!text.includes(secret));
});

test('/jobs/* consumes no daily request budget', async () => {
  const env = makeEnv();
  const r = await worker.fetch(new Request('https://aurora.example/jobs/' + crypto.randomUUID()), env);
  assert.equal(r.status, 404);
  assert.equal(await counter(env), undefined);
});

test('render reserves key job before global job', async () => {
  const env = makeEnv(); const secret = await issue(env), hash = await hashKey(secret);
  await env.KEYS.instanceFor('keys').state.storage.put('usage:' + hash, { day: today(), requests: 0, jobs: 10 });
  const r = await rpc(env, { headers: { authorization: 'Bearer ' + secret }, method: 'tools/call', params: { name: 'render_audio', arguments: { project: designSfx({ type: 'ui', seconds: 0.1 }), options: { sampleRate: 16000, tailSeconds: 0, bitDepth: 16 } } } });
  const text = await r.text();
  assert.ok(text.includes('KEY_DAILY_JOBS'), text.slice(0, 300));
  const c = await counter(env);
  assert.equal(c.jobs, 0);
  assert.equal(c.requests, 1);
});
