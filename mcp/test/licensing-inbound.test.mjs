import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { KeyStore } from '../licensing/key-store.mjs';
import { decodeMessage, checkSender, handleInboundEmail } from '../licensing/inbound.mjs';
import { ns } from './fake-env.mjs';

const realFetch = globalThis.fetch;
const realError = console.error;
afterEach(() => { globalThis.fetch = realFetch; console.error = realError; });

const enc = (s) => new TextEncoder().encode(s);
const b64 = (s) => Buffer.from(s, 'utf-8').toString('base64').replace(/(.{60})/g, '$1\r\n');
const SENDER = 'orders@portaly.example.test';
const OWNER = 'owner@example.test';
const makeEnv = (extra = {}) => ({
  KEYS: ns(KeyStore), RESEND_API_KEY: 're_test', MAIL_FROM: 'Aurora <k@example.test>',
  OWNER_EMAIL: OWNER, ORDER_SENDER: SENDER, PUBLIC_ORIGIN: 'https://aurora.example.test', ...extra,
});
const stubFetch = () => {
  const calls = [];
  globalThis.fetch = async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return new Response('ok'); };
  return calls;
};
const mail = (headers, body) => enc(Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n\r\n' + body);
const msg = (rawBytes, { from = SENDER, rawSize } = {}) => ({
  from, to: 'in@example.test', headers: new Headers(), raw: new Response(rawBytes).body, rawSize: rawSize ?? rawBytes.length,
  setReject() { throw new Error('setReject must not be called'); },
});
const goodMail = () => mail({ From: `Portaly <${SENDER}>`, Subject: 'New order' }, 'order ord-1 buyer@example.test');
const parseOk = () => ({ orderId: ' ord-1 ', email: 'Buyer@Example.test' });
const pending = async (env) => (await (await env.KEYS.get('keys').fetch('https://keys/list', { method: 'POST', body: '{}' })).json()).pending;

test('decodeMessage: quoted-printable utf-8 body and plain headers', () => {
  const d = decodeMessage(mail({ From: 'A <a@example.test>', Subject: 'Hi', 'Content-Type': 'text/plain; charset=utf-8', 'Content-Transfer-Encoding': 'quoted-printable' }, '=E8=A8=82=E5=96=AE =3D ok=\r\n continued'));
  assert.equal(d.text, '訂單 = ok continued');
  assert.equal(d.subject, 'Hi');
  assert.equal(d.from, 'A <a@example.test>');
});

test('decodeMessage: base64 utf-8 body', () => {
  const d = decodeMessage(mail({ From: 'a@example.test', Subject: 's', 'Content-Type': 'text/plain; charset="UTF-8"', 'Content-Transfer-Encoding': 'base64' }, b64('買家：王小明 wang@example.test')));
  assert.equal(d.text, '買家：王小明 wang@example.test');
});

test('decodeMessage: multipart prefers text/plain', () => {
  const body = ['--B', 'Content-Type: text/html; charset=utf-8', '', '<p>html version</p>', '--B', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', b64('純文字版'), '--B--', ''].join('\r\n');
  const d = decodeMessage(mail({ From: 'a@example.test', Subject: 's', 'Content-Type': 'multipart/alternative; boundary="B"' }, body));
  assert.equal(d.text, '純文字版');
});

test('decodeMessage: html-only multipart is tag-stripped', () => {
  const body = ['--B', 'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: quoted-printable', '', '<div><b>Order</b> <a href=3D"x">ord-9</a></div><br>=E8=A8=82=E5=96=AE', '--B--', ''].join('\r\n');
  const d = decodeMessage(mail({ From: 'a@example.test', Subject: 's', 'Content-Type': 'multipart/mixed; boundary=B' }, body));
  assert.match(d.text, /Order ord-9/);
  assert.match(d.text, /訂單/);
  assert.doesNotMatch(d.text, /</);
});

test('decodeMessage: RFC 2047 B and Q subjects, folding, adjacent words', () => {
  const b = '=?UTF-8?B?' + Buffer.from('新訂單通知').toString('base64') + '?=';
  assert.equal(decodeMessage(mail({ From: 'a@example.test', Subject: b }, 'x')).subject, '新訂單通知');
  const q = decodeMessage(mail({ From: 'a@example.test', Subject: '=?UTF-8?Q?=E8=A8=82=E5=96=AE_#1?=' }, 'x')).subject;
  assert.equal(q, '訂單 #1');
  const folded = decodeMessage(mail({ From: 'a@example.test', Subject: '=?UTF-8?B?' + Buffer.from('新訂').toString('base64') + '?=\r\n =?UTF-8?B?' + Buffer.from('單').toString('base64') + '?=\r\n tail' }, 'x')).subject;
  assert.equal(folded, '新訂單 tail');
});

test('checkSender rules', () => {
  const env = makeEnv();
  const ok = { fromRaw: `Portaly <${SENDER.toUpperCase()}>`, fromCount: 1 };
  assert.equal(checkSender({ from: SENDER }, ok, env), true);
  assert.equal(checkSender({ from: OWNER }, ok, env), true);
  assert.equal(checkSender({ from: 'evil@example.test' }, ok, env), false);
  assert.equal(checkSender({ from: SENDER }, { fromRaw: 'evil@example.test', fromCount: 1 }, env), false);
  assert.equal(checkSender({ from: SENDER }, ok, makeEnv({ ORDER_SENDER: 'set-before-deploy' })), false);
  assert.equal(checkSender({ from: SENDER }, ok, makeEnv({ ORDER_SENDER: undefined })), false);
  // placeholder OWNER_EMAIL must not authorize an envelope sender of the same text
  assert.equal(checkSender({ from: 'set-before-deploy' }, ok, makeEnv({ OWNER_EMAIL: 'set-before-deploy' })), false);
});

test('forged header From with foreign envelope is rejected-sender with pending and one notification', async () => {
  const env = makeEnv(); const calls = stubFetch();
  const r = await handleInboundEmail(msg(goodMail(), { from: 'evil@example.test' }), env, { parse: parseOk });
  assert.equal(r, 'rejected-sender');
  const items = await pending(env);
  assert.equal(items.length, 1);
  assert.equal(items[0].reason, 'REJECTED_SENDER');
  assert.match(items[0].detail, /New order/);
  assert.match(items[0].detail, /evil@example\.test/);
  assert.doesNotMatch(items[0].detail, /buyer@example\.test/);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body.to, [OWNER]);
});

test('owner forwarding envelope with ORDER_SENDER header From is accepted', async () => {
  const env = makeEnv(); stubFetch();
  assert.equal(await handleInboundEmail(msg(goodMail(), { from: OWNER }), env, { parse: parseOk }), 'issued');
});

test('unparsed: parse null -> pending with subject, no body, one notification', async () => {
  const env = makeEnv(); const calls = stubFetch();
  const r = await handleInboundEmail(msg(goodMail()), env, { parse: () => null });
  assert.equal(r, 'unparsed');
  const items = await pending(env);
  assert.equal(items.length, 1);
  assert.equal(items[0].reason, 'UNPARSED');
  assert.match(items[0].detail, /New order/);
  assert.doesNotMatch(items[0].detail, /ord-1|buyer@example/);
  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0].body.text, /ord-1|buyer@example/);
});

test('parse result with empty orderId or invalid email is unparsed', async () => {
  for (const bad of [{ orderId: '  ', email: 'b@example.test' }, { orderId: 'o', email: 'nope' }, { orderId: 'o' }]) {
    const env = makeEnv(); stubFetch();
    assert.equal(await handleInboundEmail(msg(goodMail()), env, { parse: () => bad }), 'unparsed');
    assert.equal((await pending(env))[0].reason, 'UNPARSED');
  }
});

test('issued then duplicate; key mailed to buyer from email source, never stored in pending', async () => {
  const env = makeEnv(); const calls = stubFetch();
  assert.equal(await handleInboundEmail(msg(goodMail()), env, { parse: parseOk }), 'issued');
  assert.equal(await handleInboundEmail(msg(goodMail()), env, { parse: parseOk }), 'duplicate');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body.to, ['buyer@example.test']);
  assert.match(calls[0].body.text, /https:\/\/aurora\.example\.test\/mcp/);
  const keyList = await (await env.KEYS.get('keys').fetch('https://keys/list', { method: 'POST', body: '{}' })).json();
  assert.equal(keyList.keys[0].orderId, 'ord-1');
  assert.equal(keyList.keys[0].source, 'email');
  assert.equal((await pending(env)).length, 0);
});

test('oversized mail is TOO_LARGE without reading raw', async () => {
  const env = makeEnv(); const calls = stubFetch();
  const m = msg(goodMail(), { rawSize: 1_000_001 });
  m.raw = { get locked() { throw new Error('raw must not be read'); }, getReader() { throw new Error('raw must not be read'); } };
  assert.equal(await handleInboundEmail(m, env, { parse: parseOk }), 'unparsed');
  const items = await pending(env);
  assert.equal(items.length, 1);
  assert.equal(items[0].reason, 'TOO_LARGE');
  assert.equal(calls.length, 1);
});

test('issueAndDeliver failure -> failed, ISSUE_FAILED pending and notification', async () => {
  const env = makeEnv(); const calls = stubFetch();
  const real = env.KEYS.get;
  env.KEYS.get = (id) => { const s = real(id); return { fetch: (u, i) => String(u).endsWith('/issue') ? Promise.resolve(new Response('x', { status: 500 })) : s.fetch(u, i) }; };
  assert.equal(await handleInboundEmail(msg(goodMail()), env, { parse: parseOk }), 'failed');
  const items = await pending(env);
  assert.equal(items.length, 1);
  assert.equal(items[0].reason, 'ISSUE_FAILED');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body.to, [OWNER]);
});

test('unset PUBLIC_ORIGIN fails closed: no key mail, pending + notify', async () => {
  for (const origin of [undefined, 'set-before-deploy']) {
    const env = makeEnv({ PUBLIC_ORIGIN: origin }); const calls = stubFetch();
    assert.equal(await handleInboundEmail(msg(goodMail()), env, { parse: parseOk }), 'failed');
    assert.equal((await pending(env))[0].reason, 'ISSUE_FAILED');
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].body.to, [OWNER]);
  }
});

test('throwing parse returns failed with INBOUND_ERROR and never throws or rejects', async () => {
  const env = makeEnv(); const calls = stubFetch();
  const m = msg(goodMail());
  m.setReject = () => { throw new Error('no setReject'); };
  const r = await handleInboundEmail(m, env, { parse: () => { throw new Error('boom secret@example.test'); } });
  assert.equal(r, 'failed');
  const items = await pending(env);
  assert.equal(items[0].reason, 'INBOUND_ERROR');
  assert.doesNotMatch(items[0].detail, /secret@example/);
  assert.equal(calls.length, 1);
});

test('no key or console output of addresses in pending, notifications or logs', async () => {
  const logs = []; console.error = (...a) => logs.push(a.join(' '));
  const env = makeEnv(); const calls = stubFetch();
  await handleInboundEmail(msg(goodMail(), { from: 'evil@example.test' }), env, { parse: parseOk });
  await handleInboundEmail(msg(goodMail()), env, { parse: parseOk });
  const notices = calls.filter((c) => c.body.to[0] === OWNER);
  for (const n of notices) assert.doesNotMatch(n.body.text, /aur_/);
  assert.doesNotMatch(JSON.stringify(await pending(env)), /aur_/);
  assert.doesNotMatch(logs.join('\n'), /example\.test|aur_/);
});

const fromCase = async (rawHeaders, bodyHeaders = {}) => {
  const env = makeEnv(); stubFetch();
  const raw = enc(rawHeaders + '\r\nSubject: s\r\n\r\nbody');
  return handleInboundEmail(msg(raw), env, { parse: parseOk });
};
test('From spoofing variants are rejected-sender', async () => {
  const q = `From: "<${SENDER}>" <evil@example.test>`;
  assert.equal(await fromCase(q), 'rejected-sender');
  const word = '=?UTF-8?Q?=3C' + SENDER + '=3E?= <evil@example.test>';
  assert.equal(await fromCase('From: ' + word), 'rejected-sender');
  assert.equal(await fromCase(`From: evil@example.test (${SENDER})`), 'rejected-sender');
  assert.equal(await fromCase(`From: Portaly <${SENDER}>, evil@example.test`), 'rejected-sender');
  assert.equal(await fromCase(`From: Portaly <${SENDER}>
From: evil@example.test`), 'rejected-sender');
  assert.equal(await fromCase(`From: evil@example.test
From: Portaly <${SENDER}>`), 'rejected-sender');
});
test('legitimate From forms are still accepted', async () => {
  assert.equal(await fromCase(`From: "Portaly" <${SENDER}>`), 'issued');
  assert.equal(await fromCase(`From: ${SENDER}`), 'issued');
  assert.equal(await fromCase(`From: Portaly (shop) <${SENDER.toUpperCase()}>`), 'issued');
});
test('delivery failure -> issued-undelivered, one owner notice without key or buyer email', async () => {
  const env = makeEnv(); const calls = [];
  globalThis.fetch = async (url, init) => { const body = JSON.parse(init.body); calls.push({ body }); return new Response('x', { status: body.to[0] === OWNER ? 200 : 500 }); };
  assert.equal(await handleInboundEmail(msg(goodMail()), env, { parse: parseOk }), 'issued-undelivered');
  const notices = calls.filter((c) => c.body.to[0] === OWNER);
  assert.equal(notices.length, 1);
  assert.match(notices[0].body.text, /ord-1/);
  assert.doesNotMatch(notices[0].body.text + notices[0].body.subject, /aur_|buyer@example/);
  const items = await pending(env);
  assert.equal(items.length, 1);
  assert.equal(items[0].reason, 'DELIVERY_FAILED');
});
