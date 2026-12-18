// The Portaly store has one webhook, pointed at Aurora. Aurora hands correctly signed notices for
// the guzheng product to the guzheng Worker through a service binding and leaves everything else as it was.
//
// The first tests always run, with both Workers in this process. The last one runs the two packed
// Workers in local workerd and skips without:
//   GUZHENG_TEST_BUNDLE         buyer-worker.js from `node tools/guzheng/pack.mjs`
//   GUZHENG_TEST_AURORA_BUNDLE  cloud-worker.js from the same tool with `--config wrangler.mcp.jsonc --no-scan`
//   GUZHENG_TEST_MINIFLARE      the miniflare package that ships with wrangler 4.133.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import aurora, { AdmissionBudget, KeyStore, RenderJob } from '../cloud-worker.mjs';
import guzheng from '../guzheng-commerce/buyer-worker.mjs';
import { ns } from './fake-env.mjs';

const read = name => JSON.parse(readFileSync(new URL('../../' + name, import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, ''));
const auroraConfig = read('wrangler.mcp.jsonc'), guzhengConfig = read('wrangler.guzheng.jsonc');
const AURORA_PRODUCT = auroraConfig.vars.PORTALY_PRODUCT_ID, GUZHENG_PRODUCT = guzhengConfig.vars.PORTALY_PRODUCT_ID;
const SECRET = 'synthetic-shared-portaly-secret', OWNER = 'owner@example.test';
const AURORA_ORIGIN = 'https://aurora.example';

const sign = (data, secret = SECRET) => createHmac('sha256', secret).update(JSON.stringify(data)).digest('hex');
const order = (id, productId, email = id + '@example.test') => ({
  amount: 490, createdAt: '2026-12-18T00:00:00.000Z', currency: 'TWD',
  customerData: { customFields: [], email, name: 'Test Buyer', phone: '' }, id, productId,
});
const notice = (event, data) => JSON.stringify({ event, data, timestamp: '2026-12-18T00:00:00.000Z' });
const limiter = () => ({ limit: async () => ({ success: true }) });

function guzhengEnv(extra = {}) {
  return { ...guzhengConfig.vars, PORTALY_WEBHOOK_SECRET: SECRET, RESEND_API_KEY: 'synthetic', OWNER_EMAIL: OWNER, LIMITER: limiter(), KEYS: ns(KeyStore), ...extra };
}
// Service binding stand-in: records exactly what Aurora sent, then runs the real guzheng Worker.
function binding(target = guzhengEnv(), respond) {
  const calls = [];
  return { calls, target, fetch: async (input, init) => {
    const request = new Request(input, init), bytes = new Uint8Array(await request.clone().arrayBuffer());
    calls.push({ url: request.url, method: request.method, headers: Object.fromEntries(request.headers), body: new TextDecoder().decode(bytes) });
    return respond ? respond(request) : guzheng.fetch(request, target);
  } };
}
function auroraEnv(extra = {}) {
  return { LIMITER: limiter(), ASSETS: { fetch: async () => new Response('nf', { status: 404 }) },
    BUDGET: ns(AdmissionBudget), KEYS: ns(KeyStore), JOBS: ns(RenderJob),
    PORTALY_WEBHOOK_SECRET: SECRET, PORTALY_PRODUCT_ID: AURORA_PRODUCT, PUBLIC_ORIGIN: AURORA_ORIGIN,
    RESEND_API_KEY: 'synthetic', MAIL_FROM: 'Aurora <keys@example.test>', OWNER_EMAIL: OWNER, ...extra };
}
const forwarding = (service = binding(), extra = {}) => auroraEnv({ GUZHENG_PRODUCT_ID: auroraConfig.vars.GUZHENG_PRODUCT_ID, GUZHENG_WEBHOOK: service, ...extra });
const post = async (env, raw, { signature, headers = {}, method = 'POST' } = {}) => {
  const response = await aurora.fetch(new Request(AURORA_ORIGIN + '/hooks/portaly', { method,
    headers: { 'content-type': 'application/json', 'x-portaly-signature': signature ?? sign(JSON.parse(raw).data), ...headers },
    ...(method === 'POST' ? { body: raw } : {}) }), env);
  return { status: response.status, body: await response.json() };
};
const list = async env => (await env.KEYS.get('keys').fetch('https://keys/list', { method: 'POST', body: '{}' })).json();
// Keys are listed in storage order, which follows their random hashes.
const brief = ({ keys, pending }) => ({ keys: keys.map(({ orderId, email, kind, status, source, delivery }) => ({ orderId, email, kind, status, source, delivery })).sort((x, y) => x.orderId.localeCompare(y.orderId)),
  pending: pending.map(({ reason, orderId }) => ({ reason, orderId })).sort((x, y) => (x.reason + x.orderId).localeCompare(y.reason + y.orderId)) });
// Mail from both Workers goes through fetch; console output is captured to check what is logged.
const observed = async run => {
  const real = globalThis.fetch, mails = [], logs = [], original = {};
  globalThis.fetch = async (_url, init) => { mails.push(JSON.parse(init.body)); return new Response('{}'); };
  for (const level of ['log', 'warn', 'error']) { original[level] = console[level]; console[level] = (...args) => { logs.push(args.join(' ')); }; }
  try { return await run({ mails, logs, buyers: () => mails.filter(mail => !mail.to.includes(OWNER)) }); }
  finally { globalThis.fetch = real; Object.assign(console, original); }
};

test('Aurora deploy config names the guzheng product and a fixed service binding', () => {
  assert.equal(auroraConfig.vars.GUZHENG_PRODUCT_ID, GUZHENG_PRODUCT);
  assert.notEqual(GUZHENG_PRODUCT, AURORA_PRODUCT);
  assert.deepEqual(auroraConfig.services, [{ binding: 'GUZHENG_WEBHOOK', service: guzhengConfig.name }]);
  // Everything else in the Aurora config is as it was.
  assert.deepEqual(Object.keys(auroraConfig).sort(), ['$schema', 'assets', 'build', 'compatibility_date', 'durable_objects', 'keep_vars',
    'main', 'migrations', 'name', 'preview_urls', 'ratelimits', 'services', 'vars', 'workers_dev']);
  assert.deepEqual(Object.keys(auroraConfig.vars).sort(), ['GUZHENG_PRODUCT_ID', 'MAIL_FROM', 'ORDER_SENDER', 'PORTALY_PRODUCT_ID', 'PUBLIC_ORIGIN', 'PURCHASE_URL']);
  assert.equal(auroraConfig.name, 'aurora-mcp'); assert.equal(auroraConfig.main, 'mcp/cloud-worker.mjs');
  assert.equal(auroraConfig.vars.PORTALY_PRODUCT_ID, 'M0A4c1Oa2ilfcvgS1h0u'); assert.equal(auroraConfig.vars.PUBLIC_ORIGIN, 'https://aurora.jackshappybot.com');
  assert.deepEqual(auroraConfig.ratelimits, [{ name: 'LIMITER', namespace_id: '1001', simple: { limit: 60, period: 60 } }]);
});

test('a guzheng order is handed over byte for byte and Aurora issues nothing itself', () => observed(async ({ mails, logs, buyers }) => {
  const service = binding(), env = forwarding(service);
  // Odd spacing and key order must survive: the guzheng Worker verifies the signature on its own.
  const data = order('gz-order-1', GUZHENG_PRODUCT, 'Buyer.One@example.test');
  const raw = '{ "timestamp":"2026-12-18T00:00:00.000Z",\n  "data": ' + JSON.stringify(data) + ' , "event":"paid" }';
  const signature = sign(data);
  const paid = await post(env, raw, { signature, headers: { cookie: 'session=1', authorization: 'Bearer nothing', 'x-forwarded-for': '203.0.113.9', 'cf-connecting-ip': '203.0.113.9' } });
  assert.deepEqual(paid, { status: 200, body: { status: 'forwarded' } });
  assert.equal(service.calls.length, 1);
  const [call] = service.calls;
  assert.equal(call.url, 'https://guzheng-mcp/hooks/portaly'); assert.equal(call.method, 'POST');
  assert.equal(call.body, raw);
  // Only the signature travels with the body; nothing else from the caller is passed on.
  assert.deepEqual(call.headers, { 'content-type': 'application/json', 'x-portaly-signature': signature });

  assert.deepEqual(brief(await list(env)), { keys: [], pending: [] });
  assert.deepEqual(brief(await list(service.target)), { keys: [{ orderId: 'gz-order-1', email: 'buyer.one@example.test', kind: 'buyer', status: 'active', source: 'webhook', delivery: 'sent' }], pending: [] });
  assert.equal(mails.length, 1); assert.deepEqual(buyers()[0].to, ['buyer.one@example.test']);
  assert.equal(buyers()[0].subject, '你的 古箏 MCP 金鑰'); assert.equal(buyers()[0].from, guzhengConfig.vars.MAIL_FROM);
  assert.ok(buyers()[0].text.includes(guzhengConfig.vars.PUBLIC_ORIGIN + '/mcp') && !/aurora/i.test(buyers()[0].text));

  // A repeated notice and a refund follow the same road.
  assert.deepEqual(await post(env, raw, { signature }), { status: 200, body: { status: 'forwarded' } });
  assert.equal(buyers().length, 1); assert.equal((await list(service.target)).keys.length, 1);
  assert.deepEqual(await post(env, notice('refund', data)), { status: 200, body: { status: 'forwarded' } });
  assert.equal((await list(service.target)).keys[0].status, 'disabled');
  assert.deepEqual(await post(env, raw, { signature }), { status: 200, body: { status: 'forwarded' } });
  assert.equal((await list(service.target)).keys[0].status, 'disabled'); assert.equal(buyers().length, 1);
  assert.equal(service.calls.length, 4);
  assert.deepEqual(brief(await list(env)), { keys: [], pending: [] });

  // Logs carry the event and a status code, never the signature, secret, order or buyer.
  assert.ok(logs.includes('portaly webhook forwarded: status=200'));
  for (const line of logs) for (const secretive of [signature, SECRET, 'gz-order-1', 'example.test', 'Buyer']) assert.ok(!line.includes(secretive), line);
}));

test('Aurora orders are never forwarded and behave exactly as without the setting', () => observed(async ({ mails }) => {
  const steps = [
    ['paid', order('au-order-1', AURORA_PRODUCT)], ['paid', order('au-order-1', AURORA_PRODUCT)],
    ['paid', order('', AURORA_PRODUCT)], ['shipped', order('au-order-2', AURORA_PRODUCT)],
    ['refund', order('au-order-1', AURORA_PRODUCT)], ['paid', order('au-order-1', AURORA_PRODUCT)],
    ['refund', order('au-order-3', AURORA_PRODUCT)], ['paid', order('other-1', 'someOtherProduct123')],
  ];
  const run = async env => {
    const from = mails.length, replies = [];
    for (const [event, data] of steps) replies.push(await post(env, notice(event, data)));
    replies.push(await post(env, notice('paid', order('au-order-4', AURORA_PRODUCT)), { signature: sign(order('au-order-4', AURORA_PRODUCT), 'wrong-secret') }));
    replies.push(await post(env, 'not json', { signature: 'aa' }));
    return { replies, state: brief(await list(env)), mails: mails.slice(from).map(({ to, subject, from: sender }) => ({ to, subject, sender })) };
  };
  const service = binding(), plain = await run(auroraEnv()), configured = await run(forwarding(service));
  assert.deepEqual(configured, plain);
  assert.equal(service.calls.length, 0);
  assert.deepEqual(plain.replies.map(reply => reply.body.status ?? reply.body.error),
    ['issued', 'duplicate', 'pending', 'ignored', 'disabled', 'duplicate', 'disabled', 'ignored', 'INVALID_SIGNATURE', 'INVALID_JSON']);
  // The refund that arrived before any payment leaves a disabled record, so a later paid notice cannot issue.
  assert.deepEqual(plain.state.keys.map(key => [key.orderId, key.status]), [['au-order-1', 'disabled'], ['au-order-3', 'disabled']]);
  assert.deepEqual(brief(await list(service.target)), { keys: [], pending: [] });
}));

test('nothing is forwarded unless both settings are present and the notice is correctly signed', () => observed(async () => {
  const data = order('gz-order-2', GUZHENG_PRODUCT), raw = notice('paid', data);
  const service = binding();
  for (const [name, env] of [
    ['no settings', auroraEnv()],
    ['product without a binding', auroraEnv({ GUZHENG_PRODUCT_ID: GUZHENG_PRODUCT })],
    ['binding without a product', auroraEnv({ GUZHENG_WEBHOOK: service })],
    ['placeholder product', auroraEnv({ GUZHENG_PRODUCT_ID: 'set-before-deploy', GUZHENG_WEBHOOK: service })],
    ['blank product', auroraEnv({ GUZHENG_PRODUCT_ID: '  ', GUZHENG_WEBHOOK: service })],
    ['binding that cannot fetch', auroraEnv({ GUZHENG_PRODUCT_ID: GUZHENG_PRODUCT, GUZHENG_WEBHOOK: {} })],
  ]) {
    assert.deepEqual(await post(env, raw), { status: 200, body: { status: 'ignored' } }, name);
    assert.deepEqual(brief(await list(env)), { keys: [], pending: [] }, name);
  }
  // With the setting on: forged, unsigned, oversized, rate-limited and non-POST requests stop at Aurora.
  const env = forwarding(service);
  assert.equal((await post(env, raw, { signature: sign(data, 'wrong-secret') })).status, 401);
  assert.equal((await post(env, raw, { signature: '' })).status, 401);
  assert.equal((await post(env, raw, { signature: sign({ ...data, productId: AURORA_PRODUCT }) })).status, 401);
  assert.equal((await post(env, notice('paid', order('x'.repeat(70000), GUZHENG_PRODUCT)))).status, 413);
  assert.equal((await post(env, raw, { method: 'GET' })).status, 405);
  assert.equal((await post(forwarding(service, { LIMITER: { limit: async () => ({ success: false }) } }), raw)).status, 429);
  // A third product is ignored, and a notice claiming both products belongs to Aurora.
  assert.deepEqual(await post(env, notice('paid', order('other-2', 'someOtherProduct123'))), { status: 200, body: { status: 'ignored' } });
  assert.equal(service.calls.length, 0);
  assert.deepEqual(brief(await list(service.target)), { keys: [], pending: [] });
  const same = binding(), both = forwarding(same, { GUZHENG_PRODUCT_ID: AURORA_PRODUCT });
  assert.deepEqual(await post(both, notice('paid', order('au-order-9', AURORA_PRODUCT))), { status: 200, body: { status: 'issued' } });
  assert.equal(same.calls.length, 0);
}));

test('a failed hand-over is a server error for Portaly, never a 200', () => observed(async ({ logs, buyers }) => {
  const data = order('gz-order-3', GUZHENG_PRODUCT), raw = notice('paid', data);
  const answer = async respond => post(forwarding(binding(undefined, respond)), raw);
  assert.deepEqual(await answer(() => { throw new Error('gz-order-3 buyer detail'); }), { status: 502, body: { error: 'FORWARD_FAILED' } });
  assert.deepEqual(await answer(() => new Response('boom', { status: 500 })), { status: 500, body: { error: 'FORWARD_FAILED' } });
  assert.deepEqual(await answer(() => new Response(null, { status: 503 })), { status: 503, body: { error: 'FORWARD_FAILED' } });
  assert.deepEqual(await answer(() => ({ status: 700 })), { status: 502, body: { error: 'FORWARD_FAILED' } });
  assert.deepEqual(await answer(() => undefined), { status: 502, body: { error: 'FORWARD_FAILED' } });
  // Refusals from the guzheng Worker keep their status.
  assert.deepEqual(await answer(() => new Response('{}', { status: 429 })), { status: 429, body: { error: 'FORWARD_FAILED' } });
  assert.deepEqual(await answer(() => new Response(null, { status: 204 })), { status: 200, body: { status: 'forwarded' } });

  // The real guzheng Worker: not configured yet -> 503; a different signing secret -> 401 and its owner is told.
  const unset = binding(guzhengEnv({ PORTALY_WEBHOOK_SECRET: undefined }));
  assert.deepEqual(await post(forwarding(unset), raw), { status: 503, body: { error: 'FORWARD_FAILED' } });
  const mismatched = binding(guzhengEnv({ PORTALY_WEBHOOK_SECRET: 'another-secret' }));
  assert.deepEqual(await post(forwarding(mismatched), raw), { status: 401, body: { error: 'FORWARD_FAILED' } });
  assert.deepEqual((await list(mismatched.target)).pending.map(item => item.reason), ['WEBHOOK_SIGNATURE_REJECTED']);
  // Its storage failing while issuing -> 500, so Portaly sends the notice again.
  const broken = binding(guzhengEnv({ KEYS: { idFromName: name => name, get: () => ({ fetch: async () => new Response('down', { status: 500 }) }) } }));
  assert.deepEqual(await post(forwarding(broken), raw), { status: 500, body: { error: 'FORWARD_FAILED' } });
  assert.equal(buyers().length, 0);
  for (const line of logs) assert.ok(!line.includes('gz-order-3') && !line.includes('buyer detail'), line);
}));

const bundle = process.env.GUZHENG_TEST_BUNDLE, auroraBundle = process.env.GUZHENG_TEST_AURORA_BUNDLE, miniflareDir = process.env.GUZHENG_TEST_MINIFLARE;
const skip = !(bundle && auroraBundle && miniflareDir) && 'requires both packed Workers and Miniflare';

test('two Workers in local workerd: paid, repeated and refunded guzheng orders through Aurora', { skip, timeout: 300000 }, async t => {
  const { Miniflare, convertV4MiniflareOptions } = await import(pathToFileURL(path.join(miniflareDir, 'dist/src/index.js')).href);
  const ADMIN_AURORA = 'synthetic-aurora-admin', ADMIN_GUZHENG = 'synthetic-guzheng-admin';
  const mails = { aurora: [], guzheng: [] };
  const mailbox = name => async request => { mails[name].push(await request.json()); return Response.json({ id: name + '-' + mails[name].length }); };
  const objects = config => Object.fromEntries(config.durable_objects.bindings.map(b => [b.name, { className: b.class_name, useSQLite: true }]));
  const limits = config => Object.fromEntries(config.ratelimits.map(r => [r.name, { namespace_id: r.namespace_id, simple: r.simple }]));
  const secrets = admin => ({ PORTALY_WEBHOOK_SECRET: SECRET, RESEND_API_KEY: 'synthetic-mail-key', ADMIN_TOKEN: admin, OWNER_EMAIL: OWNER });
  // Bindings mirror the two deploy configs; only the secrets, OWNER_EMAIL and a stand-in for static assets are added.
  const mf = new Miniflare(convertV4MiniflareOptions({ workers: [
    { name: auroraConfig.name, modules: [{ type: 'ESModule', path: auroraBundle }], compatibilityDate: auroraConfig.compatibility_date,
      durableObjects: objects(auroraConfig), ratelimits: limits(auroraConfig), bindings: { ...auroraConfig.vars, ...secrets(ADMIN_AURORA) },
      serviceBindings: { ...Object.fromEntries(auroraConfig.services.map(s => [s.binding, s.service])), ASSETS: () => new Response('nf', { status: 404 }) },
      outboundService: mailbox('aurora') },
    { name: guzhengConfig.name, modules: [{ type: 'ESModule', path: bundle }], compatibilityDate: guzhengConfig.compatibility_date,
      compatibilityFlags: guzhengConfig.compatibility_flags, durableObjects: objects(guzhengConfig), ratelimits: limits(guzhengConfig),
      r2Buckets: Object.fromEntries(guzhengConfig.r2_buckets.map(b => [b.binding, b.bucket_name])),
      bindings: { ...guzhengConfig.vars, ...secrets(ADMIN_GUZHENG) }, outboundService: mailbox('guzheng') },
  ] }));
  t.after(() => mf.dispose());
  const direct = await mf.getWorker(guzhengConfig.name);
  let caller = 0;
  const finish = async response => ({ status: response.status, body: JSON.parse((await response.text()) || 'null') });
  // Portaly only ever calls Aurora.
  const hook = (event, data, signature = sign(data)) => mf.dispatchFetch(auroraConfig.vars.PUBLIC_ORIGIN + '/hooks/portaly', { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-portaly-signature': signature, 'cf-connecting-ip': '198.51.100.' + (caller++ % 250 + 1) },
    body: notice(event, data) }).then(finish);
  const keysAt = async (name) => name === 'aurora'
    ? (await finish(await mf.dispatchFetch(auroraConfig.vars.PUBLIC_ORIGIN + '/admin/api/list', { headers: { authorization: 'Bearer ' + ADMIN_AURORA } }))).body
    : (await finish(await direct.fetch(guzhengConfig.vars.PUBLIC_ORIGIN + '/admin/api/list', { headers: { authorization: 'Bearer ' + ADMIN_GUZHENG } }))).body;
  const tools = async (name, key) => {
    const init = { method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'cf-connecting-ip': '198.51.100.' + (caller++ % 250 + 1) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) };
    const response = name === 'aurora' ? await mf.dispatchFetch(auroraConfig.vars.PUBLIC_ORIGIN + '/mcp', init) : await direct.fetch(guzhengConfig.vars.PUBLIC_ORIGIN + '/mcp', init);
    const text = await response.text(), line = text.split('\n').find(l => l.startsWith('data:'));
    return { status: response.status, body: JSON.parse(line ? line.slice(5) : text) };
  };
  const buyerMails = name => mails[name].filter(mail => !mail.to.includes(OWNER));
  const keyIn = mail => /aur_[A-Za-z0-9_-]{43}/.exec(mail.text)[0];
  const data = order('gz-chain-1', GUZHENG_PRODUCT, 'chain.buyer@example.test');

  await t.test('paid: the guzheng Worker issues and mails the key, Aurora stores nothing', async () => {
    assert.deepEqual(await hook('paid', data), { status: 200, body: { status: 'forwarded' } });
    assert.equal(buyerMails('guzheng').length, 1); assert.equal(mails.aurora.length, 0);
    assert.equal(buyerMails('guzheng')[0].subject, '你的 古箏 MCP 金鑰'); assert.deepEqual(buyerMails('guzheng')[0].to, ['chain.buyer@example.test']);
    assert.deepEqual((await keysAt('guzheng')).keys.map(key => [key.orderId, key.status, key.source, key.delivery]), [['gz-chain-1', 'active', 'webhook', 'sent']]);
    assert.deepEqual(await keysAt('aurora'), { keys: [], pending: [] });
    const key = keyIn(buyerMails('guzheng')[0]);
    const mine = await tools('guzheng', key);
    assert.equal(mine.status, 200); assert.equal(mine.body.result.tools.length, 7);
    // The two stores are separate: a guzheng key is unknown to Aurora.
    assert.equal((await tools('aurora', key)).status, 401);
  });

  await t.test('repeated notices create nothing new', async () => {
    for (let i = 0; i < 3; i++) assert.deepEqual(await hook('paid', data), { status: 200, body: { status: 'forwarded' } });
    assert.equal(buyerMails('guzheng').length, 1); assert.equal((await keysAt('guzheng')).keys.length, 1);
    assert.deepEqual(await keysAt('aurora'), { keys: [], pending: [] });
  });

  await t.test('an Aurora order stays in Aurora', async () => {
    const own = order('au-chain-1', AURORA_PRODUCT, 'aurora.buyer@example.test');
    assert.deepEqual(await hook('paid', own), { status: 200, body: { status: 'issued' } });
    assert.equal(buyerMails('aurora').length, 1); assert.equal(buyerMails('aurora')[0].subject, '你的 Aurora MCP 金鑰');
    assert.deepEqual((await keysAt('aurora')).keys.map(key => key.orderId), ['au-chain-1']);
    assert.deepEqual((await keysAt('guzheng')).keys.map(key => key.orderId), ['gz-chain-1']);
    assert.equal(buyerMails('guzheng').length, 1);
    assert.equal((await tools('guzheng', keyIn(buyerMails('aurora')[0]))).status, 401);
    assert.deepEqual(await hook('paid', order('other-chain-1', 'someOtherProduct123')), { status: 200, body: { status: 'ignored' } });
  });

  await t.test('a forged guzheng notice stops at Aurora', async () => {
    const forged = order('gz-chain-forged', GUZHENG_PRODUCT);
    assert.equal((await hook('paid', forged, sign(forged, 'wrong-secret'))).status, 401);
    const guzhengKeys = await keysAt('guzheng');
    assert.deepEqual(guzhengKeys.keys.map(key => key.orderId), ['gz-chain-1']); assert.deepEqual(guzhengKeys.pending, []);
  });

  await t.test('refund: the key stops working at once and a repeated paid notice does not bring it back', async () => {
    const key = keyIn(buyerMails('guzheng')[0]);
    assert.deepEqual(await hook('refund', data), { status: 200, body: { status: 'forwarded' } });
    assert.equal((await tools('guzheng', key)).status, 401);
    assert.deepEqual((await keysAt('guzheng')).keys.map(k => [k.orderId, k.status]), [['gz-chain-1', 'disabled']]);
    assert.deepEqual(await hook('paid', data), { status: 200, body: { status: 'forwarded' } });
    assert.equal((await tools('guzheng', key)).status, 401); assert.equal(buyerMails('guzheng').length, 1);
    // The Aurora buyer is untouched by the guzheng refund.
    assert.equal((await tools('aurora', keyIn(buyerMails('aurora')[0]))).status, 200);
    assert.deepEqual((await keysAt('aurora')).keys.map(k => [k.orderId, k.status]), [['au-chain-1', 'active']]);
  });
});
