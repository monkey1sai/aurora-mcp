import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { KeyStore, RETRY_MINUTES } from '../licensing/key-store.mjs';
import { buildKeyEmail, sendMail, notifyOwner } from '../licensing/mailer.mjs';
import { issueAndDeliver, rotateAndDeliver } from '../licensing/deliver.mjs';
import { ns } from './fake-env.mjs';

const realFetch = globalThis.fetch;
const realError = console.error;
afterEach(() => { globalThis.fetch = realFetch; console.error = realError; });

const makeEnv = (extra = {}) => ({ KEYS: ns(KeyStore), RESEND_API_KEY: 're_test', MAIL_FROM: 'Aurora <k@example.com>', ...extra });
const stubFetch = (status = 200) => {
  const calls = [];
  globalThis.fetch = async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return new Response('secret-body', { status }); };
  return calls;
};
const keys = (env) => env.KEYS.get('keys');
const post = (env, route, body) => keys(env).fetch('https://keys/' + route, { method: 'POST', body: JSON.stringify(body) });
const list = async (env) => (await post(env, 'list', {})).json();
const input = { orderId: 'ord-1', email: 'buyer@example.com', source: 'manual', origin: 'https://aurora.example' };

test('issueAndDeliver sends once per order', async () => {
  const env = makeEnv(); const calls = stubFetch();
  const first = await issueAndDeliver(env, input);
  const second = await issueAndDeliver(env, input);
  assert.deepEqual(first, { created: true, delivery: 'sent' });
  assert.equal(second.created, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.resend.com/emails');
  assert.equal(calls[0].init.headers.authorization, 'Bearer re_test');
  assert.deepEqual(calls[0].body.to, ['buyer@example.com']);
  assert.match(calls[0].body.text, /aur_/);
  assert.equal((await list(env)).keys[0].delivery, 'sent');
});

test('orderId is trimmed before issuing', async () => {
  const env = makeEnv(); stubFetch();
  await issueAndDeliver(env, { ...input, orderId: '  ord-1  ' });
  assert.equal((await list(env)).keys[0].orderId, 'ord-1');
});

test('invalid order throws INVALID_ORDER without sending', async () => {
  const env = makeEnv(); const calls = stubFetch();
  await assert.rejects(issueAndDeliver(env, { ...input, email: 'not-an-email' }), /^Error: INVALID_ORDER/);
  assert.equal(calls.length, 0);
});

test('send failure records delivery failed and a pending item', async () => {
  const env = makeEnv(); const calls = stubFetch(500);
  const r = await issueAndDeliver(env, input);
  assert.deepEqual(r, { created: true, delivery: 'failed' });
  const key = calls[0].body.text.match(/aur_[A-Za-z0-9_-]+/)[0];
  const l = await list(env);
  assert.equal(l.keys[0].delivery, 'failed');
  assert.equal(l.pending.length, 1);
  assert.equal(l.pending[0].reason, 'DELIVERY_FAILED');
  assert.equal(l.pending[0].orderId, 'ord-1');
  const dump = JSON.stringify(l);
  assert.ok(!dump.includes(key));
  assert.ok(!dump.includes('secret-body'));
  assert.match(l.keys[0].deliveryError, /500/);
});

test('rotateAndDeliver mails the new key and records delivery', async () => {
  const env = makeEnv(); const calls = stubFetch();
  await issueAndDeliver(env, input);
  const r = await rotateAndDeliver(env, { orderId: 'ord-1', origin: input.origin });
  assert.deepEqual(r, { delivery: 'sent' });
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0].body.text.match(/aur_[A-Za-z0-9_-]+/)[0], calls[1].body.text.match(/aur_[A-Za-z0-9_-]+/)[0]);
  assert.equal((await list(env)).keys[0].delivery, 'sent');
});

test('rotateAndDeliver failure is tracked; unknown order throws', async () => {
  const env = makeEnv(); stubFetch();
  await issueAndDeliver(env, input);
  stubFetch(502);
  assert.deepEqual(await rotateAndDeliver(env, { orderId: 'ord-1', origin: input.origin }), { delivery: 'failed' });
  const l = await list(env);
  assert.equal(l.keys[0].delivery, 'failed');
  assert.equal(l.pending.length, 1);
  await assert.rejects(rotateAndDeliver(env, { orderId: 'nope', origin: input.origin }), /ORDER_NOT_FOUND/);
});

test('buildKeyEmail contains endpoint, both config styles and limits', () => {
  const { subject, text, html } = buildKeyEmail({ key: 'aur_abc123', endpoint: 'https://aurora.example/mcp', purchaseUrl: 'https://shop.example/a' });
  assert.ok(subject);
  for (const part of ['https://aurora.example/mcp', 'Authorization: Bearer aur_abc123', '/mcp/k/aur_abc123', '10', '500', 'aur_abc123']) {
    assert.ok(text.includes(part), part);
    assert.ok(html.includes(part), 'html ' + part);
  }
  assert.ok(text.includes('https://shop.example/a'));
  assert.ok(!buildKeyEmail({ key: 'aur_x', endpoint: 'https://a/mcp' }).text.includes('undefined'));
});

test('sendMail throws MAIL_NOT_CONFIGURED before any fetch', async () => {
  const calls = stubFetch();
  await assert.rejects(sendMail({ MAIL_FROM: 'x@y.z' }, { to: 'a@b.co', subject: 's', text: 't', html: 'h' }), /MAIL_NOT_CONFIGURED/);
  await assert.rejects(sendMail({ RESEND_API_KEY: 'k' }, { to: 'a@b.co', subject: 's', text: 't', html: 'h' }), /MAIL_NOT_CONFIGURED/);
  assert.equal(calls.length, 0);
});

test('placeholder MAIL_FROM is MAIL_NOT_CONFIGURED without fetch', async () => {
  const calls = stubFetch();
  await assert.rejects(sendMail(makeEnv({ MAIL_FROM: 'set-before-deploy' }), { to: 'a@b.co', subject: 's', text: 't', html: 'h' }), /MAIL_NOT_CONFIGURED/);
  assert.equal(calls.length, 0);
});

test('reply_to is OWNER_EMAIL only when configured', async () => {
  const calls = stubFetch();
  await sendMail(makeEnv({ OWNER_EMAIL: 'o@example.com' }), { to: 'a@b.co', subject: 's', text: 't', html: 'h' });
  assert.equal(calls[0].body.reply_to, 'o@example.com');
  await sendMail(makeEnv({ OWNER_EMAIL: 'set-before-deploy' }), { to: 'a@b.co', subject: 's', text: 't', html: 'h' });
  assert.ok(!('reply_to' in calls[1].body));
});

test('unconfigured PURCHASE_URL is omitted from the key mail', () => {
  const { text, html } = buildKeyEmail({ key: 'aur_x', endpoint: 'https://a/mcp', purchaseUrl: 'set-before-deploy' });
  assert.ok(!text.includes('set-before-deploy') && !html.includes('set-before-deploy'));
});

test('sendMail error carries status only', async () => {
  stubFetch(403);
  await assert.rejects(sendMail(makeEnv(), { to: 'a@b.co', subject: 's', text: 'aur_secret', html: 'h' }), (e) => e.message === 'MAIL_FAILED: HTTP 403');
});

test('notifyOwner is silent without OWNER_EMAIL and never throws', async () => {
  const calls = stubFetch();
  await notifyOwner(makeEnv(), { subject: 's', text: 't' });
  assert.equal(calls.length, 0);
  await notifyOwner(makeEnv({ OWNER_EMAIL: 'o@example.com' }), { subject: 's', text: 't' });
  assert.deepEqual(calls[0].body.to, ['o@example.com']);
  stubFetch(500);
  const logged = []; console.error = (m) => logged.push(m);
  await notifyOwner(makeEnv({ OWNER_EMAIL: 'o@example.com' }), { subject: 's', text: 't' });
  assert.deepEqual(logged, ['notifyOwner failed: MAIL_FAILED: HTTP 500']);
});

const wrapKeys = (env, fn) => {
  const inner = env.KEYS;
  env.KEYS = { idFromName: inner.idFromName, get: (id) => ({ fetch: (input, init) => fn(String(input), () => inner.get(id).fetch(input, init)) }) };
  return env;
};

test('/issue 500 rejects KEYSTORE_FAILED and sends no mail', async () => {
  const env = wrapKeys(makeEnv(), async (url, real) => (url.endsWith('/issue') ? new Response('boom', { status: 500 }) : real()));
  const calls = stubFetch();
  await assert.rejects(issueAndDeliver(env, input), /KEYSTORE_FAILED: HTTP 500/);
  assert.equal(calls.length, 0);
});

test('/rotate 500 rejects KEYSTORE_FAILED and sends no mail', async () => {
  const env = wrapKeys(makeEnv(), async (url, real) => (url.endsWith('/rotate') ? new Response('boom', { status: 500 }) : real()));
  const calls = stubFetch();
  await assert.rejects(rotateAndDeliver(env, { orderId: 'ord-1', origin: input.origin }), /KEYSTORE_FAILED: HTTP 500/);
  assert.equal(calls.length, 0);
});

test('mail failure with throwing /delivery still records pending and resolves failed', async () => {
  const env = wrapKeys(makeEnv(), async (url, real) => { if (url.endsWith('/delivery')) throw new Error('do down'); return real(); });
  stubFetch(500);
  const logged = []; console.error = (m) => logged.push(m);
  assert.deepEqual(await issueAndDeliver(env, input), { created: true, delivery: 'failed' });
  assert.equal((await list(env)).pending.length, 1);
  assert.ok(logged.some((m) => m.startsWith('delivery bookkeeping failed')));
});

test('mail sent but /delivery fails is not recorded as failed', async () => {
  const env = wrapKeys(makeEnv(), async (url, real) => (url.endsWith('/delivery') ? new Response('x', { status: 500 }) : real()));
  stubFetch();
  const logged = []; console.error = (m) => logged.push(m);
  assert.deepEqual(await issueAndDeliver(env, input), { created: true, delivery: 'sent' });
  const l = await list(env);
  assert.equal(l.pending.length, 0);
  assert.notEqual(l.keys[0].delivery, 'failed');
  assert.deepEqual(logged, ['delivery bookkeeping failed: HTTP 500']);
});

test('html body escapes purchaseUrl', () => {
  const { html } = buildKeyEmail({ key: 'aur_x', endpoint: 'https://a/mcp', purchaseUrl: 'https://s/?a=<script>alert(1)</script>' });
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;'));
});

const bodyKey = (call) => call.body.text.match(/aur_[A-Za-z0-9_-]+/)[0];
// Runs the store's alarm as if `minutes` had passed since the last attempt.
const later = async (env, minutes) => {
  const { obj, state } = env.KEYS.instanceFor('keys'), realNow = Date.now, at = realNow() + minutes * 60000;
  obj.env = env; state.storage.alarm = undefined; Date.now = () => at;
  try { await obj.alarm(); } finally { Date.now = realNow; }
  return state.storage.alarm;
};
const retryEnv = () => makeEnv({ PUBLIC_ORIGIN: 'https://aurora.example/', OWNER_EMAIL: 'o@example.com' });

test('a failed key mail is sent again automatically with a working key', async () => {
  const env = retryEnv(); stubFetch(500);
  await issueAndDeliver(env, input);
  assert.ok(env.KEYS.instanceFor('keys').state.storage.alarm > Date.now());
  const calls = stubFetch();
  await later(env, 4); assert.equal(calls.length, 0);
  await later(env, 6);
  assert.deepEqual(calls.map((c) => c.body.to[0]), ['buyer@example.com']);
  assert.match(calls[0].body.subject, /新金鑰/); assert.match(calls[0].body.text, /已經失效/);
  assert.ok(calls[0].body.text.includes('https://aurora.example/mcp/k/aur_'));
  const { hashKey } = await import('../licensing/keys.mjs');
  assert.equal((await post(env, 'verify', { hash: await hashKey(bodyKey(calls[0])) })).status, 200);
  const l = await list(env);
  assert.equal(l.keys.length, 1); assert.equal(l.keys[0].delivery, 'sent'); assert.equal(l.pending.length, 0);
  await later(env, 60); assert.equal(calls.length, 1);
});

test('a key mail cut off before it was confirmed is sent again', async () => {
  const env = retryEnv(); const calls = stubFetch();
  await post(env, 'issue', { orderId: 'ord-1', email: 'buyer@example.com', source: 'webhook' });
  await later(env, 6);
  assert.equal(calls.length, 1); assert.equal((await list(env)).keys[0].delivery, 'sent');
});

test('a key that is already in use is never replaced', async () => {
  const env = retryEnv(); const failed = stubFetch(500);
  await issueAndDeliver(env, input);
  const { hashKey } = await import('../licensing/keys.mjs'), hash = await hashKey(bodyKey(failed[0]));
  await post(env, 'verify', { hash });
  const calls = stubFetch(); await later(env, 6);
  assert.equal(calls.length, 0); assert.equal((await post(env, 'verify', { hash })).status, 200);
  const l = await list(env); assert.equal(l.keys[0].delivery, 'sent'); assert.equal(l.pending.length, 0); assert.equal(l.keys[0].deliveryError, undefined);
});

test('automatic resending stops after the last attempt and tells the owner once', async () => {
  const env = retryEnv(); stubFetch(500);
  await issueAndDeliver(env, input);
  const calls = stubFetch(500); console.error = () => {};
  // Each attempt is stamped with the simulated time, so the waits add up.
  let minutes = 0; for (const wait of RETRY_MINUTES) await later(env, minutes += wait + 1);
  const buyer = () => calls.filter((c) => c.body.to[0] === 'buyer@example.com').length;
  assert.equal(calls.length, buyer());
  await later(env, minutes += 6);
  assert.equal(buyer(), RETRY_MINUTES.length);
  assert.equal(calls.length - buyer(), 1);
  assert.equal(await later(env, minutes + 10000), undefined); assert.equal(buyer(), RETRY_MINUTES.length);
  assert.equal((await list(env)).pending.length, 1);
});

test('disabled orders and orders from before automatic resending are left alone', async () => {
  const env = retryEnv(); stubFetch(500);
  await issueAndDeliver(env, input); await issueAndDeliver(env, { ...input, orderId: 'ord-2' });
  await post(env, 'status', { orderId: 'ord-1', status: 'disabled' });
  const { values } = env.KEYS.instanceFor('keys').state.storage;
  for (const rec of values.values()) if (rec?.orderId === 'ord-2') delete rec.issuedAt;
  const calls = stubFetch(); await later(env, 6); assert.equal(calls.length, 0);
});

test('a scheduling failure does not stop the key mail', async () => {
  const env = retryEnv(); const calls = stubFetch(); console.error = () => {};
  env.KEYS.instanceFor('keys').state.storage.getAlarm = async () => { throw new Error('x'); };
  assert.deepEqual(await issueAndDeliver(env, input), { created: true, delivery: 'sent' }); assert.equal(calls.length, 1);
});

test('an order disabled, resent or delivered while the alarm is busy is not mailed again', async () => {
  for (const [change, mails, status] of [
    [(env, orderId) => post(env, 'status', { orderId, status: 'disabled' }), 0, 'disabled'],
    [(env, orderId) => post(env, 'delivery', { orderId, delivery: 'sent' }), 0, 'active'],
    [(env, orderId) => rotateAndDeliver(env, { orderId, origin: input.origin }), 1, 'active'],
    // Resent, with that mail still on its way.
    [(env, orderId) => post(env, 'rotate', { orderId }), 0, 'active'],
  ]) {
    const env = retryEnv(); stubFetch(500);
    await issueAndDeliver(env, input); await issueAndDeliver(env, { ...input, orderId: 'ord-2', email: 'second@example.com' });
    const sent = []; let other;
    globalThis.fetch = async (_url, init) => {
      const to = JSON.parse(init.body).to[0]; sent.push(to);
      // The alarm goes by key hash, so either order may come first; change the one still waiting.
      if (!other) { other = to === input.email ? ['ord-2', 'second@example.com'] : [input.orderId, input.email]; await change(env, other[0]); }
      return new Response('{}');
    };
    await later(env, 6);
    assert.equal(sent.filter((t) => t === other[1]).length, mails);
    assert.equal((await list(env)).keys.find((k) => k.orderId === other[0]).status, status);
  }
});

test('a last attempt that was cut off still reaches the owner', async () => {
  const env = retryEnv(); stubFetch(500);
  await issueAndDeliver(env, input);
  for (const rec of env.KEYS.instanceFor('keys').state.storage.values.values()) if (rec?.orderId && rec.kind) { rec.retries = RETRY_MINUTES.length; rec.delivery = 'pending'; }
  const calls = stubFetch(); await later(env, 6);
  assert.deepEqual(calls.map((c) => c.body.to[0]), ['o@example.com']);
  await later(env, 600); assert.equal(calls.length, 1);
});

test('a replacement mail explains how to replace the old connection', () => {
  const mail = buildKeyEmail({ key: 'aur_x', endpoint: 'https://a/mcp', replacement: true });
  for (const part of [mail.text, mail.html]) { assert.match(part, /已經失效/); assert.match(part, /claude mcp remove aurora/); }
  assert.ok(!buildKeyEmail({ key: 'aur_x', endpoint: 'https://a/mcp' }).text.includes('已經失效'));
});

test('a late result for a replaced key does not change the order', async () => {
  for (const [late, newer] of [[200, 500], [500, 200]]) {
    const env = retryEnv(); let first = true;
    globalThis.fetch = async () => {
      if (!first) return new Response('{}', { status: newer });
      first = false; await rotateAndDeliver(env, { orderId: input.orderId, origin: input.origin });
      return new Response('{}', { status: late });
    };
    await issueAndDeliver(env, input);
    const l = await list(env);
    assert.equal(l.keys[0].delivery, newer === 200 ? 'sent' : 'failed'); assert.equal(l.pending.length, newer === 200 ? 0 : 1);
  }
});

test('enabling an order again schedules its unsent key mail', async () => {
  const env = retryEnv(); stubFetch(500); await issueAndDeliver(env, input);
  await post(env, 'status', { orderId: input.orderId, status: 'disabled' });
  assert.equal(await later(env, 6), undefined);
  await post(env, 'status', { orderId: input.orderId, status: 'active' });
  assert.ok(env.KEYS.instanceFor('keys').state.storage.alarm > Date.now());
  const calls = stubFetch(); await later(env, 6); assert.equal(calls.length, 1);
});
