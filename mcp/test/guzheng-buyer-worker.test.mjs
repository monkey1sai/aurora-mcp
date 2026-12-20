// End-to-end run of the guzheng buyer Worker bundle in local workerd (Miniflare).
//
// Needs three things that are not project dependencies, so the suite skips without them:
//   GUZHENG_TEST_BUNDLE     buyer-worker.js written by `node tools/guzheng/pack.mjs`
//   GUZHENG_TEST_MINIFLARE  the miniflare package that ships with wrangler 4.133.0
//   AURORA_TEST_GUZHENG_DIRECTORY  the private CC0 PCM bank (never part of the repo)
// Signing secret, mail key and admin token are synthetic values created here. Mail is intercepted.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, createHmac } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const bundle = process.env.GUZHENG_TEST_BUNDLE, miniflareDir = process.env.GUZHENG_TEST_MINIFLARE;
const bank = process.env.AURORA_TEST_GUZHENG_DIRECTORY;
const skip = !(bundle && miniflareDir && bank) && 'requires the packed Worker, Miniflare and the private PCM bank';

const GUZHENG_PRODUCT = 'cvZj9DAjdrsyrPYSMOAu', AURORA_PRODUCT = 'M0A4c1Oa2ilfcvgS1h0u';
const SECRET = 'synthetic-portaly-secret', ADMIN = 'synthetic-admin-token';
const config = JSON.parse((await readFile(new URL('../../wrangler.guzheng.jsonc', import.meta.url), 'utf8')).replace(/^\s*\/\/.*$/gm, ''));
const ORIGIN = config.vars.PUBLIC_ORIGIN, ENDPOINT = ORIGIN + '/mcp';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const parse = text => { const line = text.split('\n').find(l => l.startsWith('data:')); return JSON.parse(line ? line.slice(5) : text); };
const keyIn = mail => /aur_[A-Za-z0-9_-]{43}/.exec(mail.text)[0];

async function startWorker(extraBindings, mails = []) {
  const { Miniflare, convertV4MiniflareOptions } = await import(pathToFileURL(path.join(miniflareDir, 'dist/src/index.js')).href);
  // Bindings mirror wrangler.guzheng.jsonc. Only the three secrets and OWNER_EMAIL are added.
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: [{ type: 'ESModule', path: bundle }],
    compatibilityDate: config.compatibility_date, compatibilityFlags: config.compatibility_flags,
    durableObjects: Object.fromEntries(config.durable_objects.bindings.map(b => [b.name, { className: b.class_name, useSQLite: true }])),
    r2Buckets: Object.fromEntries(config.r2_buckets.map(b => [b.binding, b.bucket_name])),
    ratelimits: Object.fromEntries(config.ratelimits.map(r => [r.name, { namespace_id: r.namespace_id, simple: r.simple }])),
    bindings: { ...config.vars, ...extraBindings },
    outboundService: async request => {
      mails.push({ url: request.url, authorization: request.headers.get('authorization'), ...await request.json() });
      return Response.json({ id: 'mail-' + mails.length });
    },
  }));
  let caller = 0;
  // Each request comes from a new address unless a test pins one, so the per-address limiter stays out of the way.
  // Every body is read to its end here: an unread one would keep the runtime from shutting down.
  const send = async (route, init = {}) => {
    const response = await mf.dispatchFetch(ORIGIN + route, {
      ...init, headers: { 'cf-connecting-ip': `198.51.${Math.floor(caller / 250) % 250}.${caller++ % 250 + 1}`, ...init.headers },
    });
    const body = new Uint8Array(await response.arrayBuffer());
    return new Response(body.length ? body : null, { status: response.status, headers: [...response.headers] });
  };
  return { mf, mails, send };
}

function client({ send }) {
  let id = 0;
  const hook = (event, data, { secret = SECRET, signature } = {}) => send('/hooks/portaly', {
    method: 'POST',
    headers: { 'content-type': 'application/json',
      ...(signature === null ? {} : { 'x-portaly-signature': signature ?? createHmac('sha256', secret).update(JSON.stringify(data)).digest('hex') }) },
    body: JSON.stringify({ event, data, timestamp: '2026-12-18T00:00:00.000Z' }),
  });
  const order = (orderId, email, productId = GUZHENG_PRODUCT) => ({
    amount: 490, createdAt: '2026-12-18T00:00:00.000Z', currency: 'TWD',
    customerData: { customFields: [], email, name: 'Test Buyer', phone: '' }, id: orderId, productId,
  });
  const rpc = async (key, method, params = {}, headers = {}) => {
    const response = await send('/mcp', {
      method: 'POST',
      headers: { ...(key ? { authorization: 'Bearer ' + key } : {}), 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    });
    const text = await response.text();
    return { status: response.status, body: text ? parse(text) : null };
  };
  // Returns { status, data } from the tool, or { http, body } when the request never reached a tool.
  const call = async (key, name, args = {}) => {
    const { status, body } = await rpc(key, 'tools/call', { name, arguments: args });
    return status === 200 && body.result?.structuredContent ? body.result.structuredContent : { http: status, body };
  };
  const admin = async (route, body) => {
    const response = await send('/admin/api/' + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + ADMIN, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  };
  const audio = (jobId, { key, suffix = '' } = {}) =>
    send('/jobs/' + jobId + '/audio' + suffix, key ? { headers: { authorization: 'Bearer ' + key } } : {});
  return { hook, order, rpc, call, admin, audio };
}

function wavHeader(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), tag = at => new TextDecoder().decode(bytes.subarray(at, at + 4));
  return { riff: tag(0), wave: tag(8), fmt: tag(12), data: tag(36), format: view.getUint16(20, true), channels: view.getUint16(22, true),
    sampleRate: view.getUint32(24, true), bitDepth: view.getUint16(34, true), dataBytes: view.getUint32(40, true), riffBytes: view.getUint32(4, true) };
}

test('guzheng buyer Worker in local workerd', { skip, timeout: 900000 }, async t => {
  const worker = await startWorker({ PORTALY_WEBHOOK_SECRET: SECRET, RESEND_API_KEY: 'synthetic-mail-key', ADMIN_TOKEN: ADMIN, OWNER_EMAIL: 'owner@example.test' });
  t.after(() => worker.mf.dispose());
  const { mails, send } = worker, { hook, order, rpc, call, admin, audio } = client(worker);
  const samples = await worker.mf.getR2Bucket('GUZHENG_PRIVATE_SAMPLES');
  const pcm = (await readdir(bank)).filter(name => name.endsWith('.s16le'));
  assert.equal(pcm.length, 10);
  for (const name of pcm) await samples.put(name, await readFile(path.join(bank, name)));
  const buyerMails = () => mails.filter(mail => !mail.to.includes('owner@example.test'));
  const keys = async () => (await admin('list')).body;
  const full = { sampleRate: 48000, bitDepth: 24, tailSeconds: 3 }, options = full;
  const state = {};

  await t.test('health, unknown routes and the disabled owner key', async () => {
    assert.deepEqual(await (await send('/health')).json(), { status: 'ok', service: 'guzheng-mcp', mcp: '/mcp' });
    for (const route of ['/', '/studio.html', '/rooms', '/jobs', '/buy/guzheng']) assert.ok([403, 404].includes((await send(route)).status), route);
    const owner = await admin('owner-key', {});
    assert.equal(owner.status, 403); assert.equal(owner.body.error, 'OWNER_KEY_DISABLED');
    assert.equal((await send('/admin/api/list')).status, 401);
    const page = await (await send('/admin')).text();
    assert.ok(page.includes('古箏 MCP 金鑰管理') && !page.includes('Aurora 金鑰管理'));
    assert.equal((await send('/health', { headers: { origin: 'https://evil.example' } })).status, 403);
  });

  await t.test('payment notices: wrong signature 401, other products ignored with no side effects', async () => {
    const forged = await hook('paid', order('order-forged', 'forged@example.test'), { secret: 'another-secret' });
    assert.equal(forged.status, 401); assert.equal((await forged.json()).error, 'INVALID_SIGNATURE');
    assert.equal((await hook('paid', order('order-unsigned', 'u@example.test'), { signature: null })).status, 401);
    // A rejected signature is reported to the owner once; no key exists and no buyer was mailed.
    assert.equal((await keys()).keys.length, 0); assert.equal(buyerMails().length, 0);
    assert.deepEqual(mails.map(mail => mail.subject), ['古箏 MCP：有一筆訂單的金鑰需要人工處理']);
    const reports = mails.length;
    for (const [event, product] of [['paid', AURORA_PRODUCT], ['refund', AURORA_PRODUCT], ['paid', 'someOtherProduct123'], ['paid', '']]) {
      const ignored = await hook(event, order('order-other', 'other@example.test', product));
      assert.equal(ignored.status, 200); assert.deepEqual(await ignored.json(), { status: 'ignored' });
    }
    const after = await keys();
    assert.equal(after.keys.length, 0);
    assert.deepEqual(after.pending.map(item => item.reason), ['WEBHOOK_SIGNATURE_REJECTED']);
    assert.equal(mails.length, reports);
    assert.equal((await send('/hooks/portaly')).status, 405);
  });

  await t.test('a signed paid order issues exactly one key and mails it with guzheng wording', async () => {
    const before = mails.length;
    const paid = await hook('paid', order('order-A', 'Buyer.A@Example.test'));
    assert.equal(paid.status, 200); assert.deepEqual(await paid.json(), { status: 'issued' });
    const [mail, ...rest] = mails.slice(before);
    assert.equal(rest.length, 0);
    assert.equal(mail.url, 'https://api.resend.com/emails'); assert.equal(mail.authorization, 'Bearer synthetic-mail-key');
    assert.deepEqual(mail.to, ['buyer.a@example.test']); assert.equal(mail.from, config.vars.MAIL_FROM);
    assert.equal(mail.subject, '你的 古箏 MCP 金鑰');
    const key = state.keyA = keyIn(mail);
    for (const body of [mail.text, mail.html]) {
      assert.ok(body.includes('感謝你購買 古箏 MCP'));
      assert.ok(body.includes(ENDPOINT + '/k/' + key));
      assert.ok(body.includes(`claude mcp add --transport http guzheng ${ENDPOINT} --header`));
      assert.ok(body.includes(config.vars.PURCHASE_URL));
      assert.ok(body.includes('downloadUrl'));
      assert.ok(!/aurora/i.test(body) && !body.includes('renderUrl'), 'no Aurora wording');
    }
    // Portaly retries: the same order never produces a second key or mail.
    for (let i = 0; i < 2; i++) assert.deepEqual(await (await hook('paid', order('order-A', 'Buyer.A@Example.test'))).json(), { status: 'duplicate' });
    assert.equal(mails.length, before + 1);
    const list = await keys();
    assert.deepEqual(list.keys.map(({ orderId, kind, status, source, delivery }) => ({ orderId, kind, status, source, delivery })),
      [{ orderId: 'order-A', kind: 'buyer', status: 'active', source: 'webhook', delivery: 'sent' }]);
    const second = await hook('paid', order('order-B', 'buyer.b@example.test'));
    assert.deepEqual(await second.json(), { status: 'issued' });
    state.keyB = keyIn(mails.at(-1));
    assert.notEqual(state.keyA, state.keyB);
  });

  await t.test('no key 401, foreign key 401', async () => {
    const none = await rpc(null, 'tools/list');
    assert.equal(none.status, 401); assert.equal(none.body.error, 'KEY_REQUIRED');
    assert.equal(none.body.message, 'A purchased 古箏 MCP key is required. Send Authorization: Bearer <key> or use /mcp/k/<key>.');
    assert.equal(none.body.purchaseUrl, config.vars.PURCHASE_URL);
    // Well-formed keys this store never issued, including one shaped like a real Aurora key.
    for (const foreign of ['aur_' + 'A'.repeat(43), state.keyA.slice(0, -1) + (state.keyA.endsWith('A') ? 'B' : 'A'), 'not-a-key']) {
      const denied = await rpc(foreign, 'tools/list');
      assert.equal(denied.status, 401); assert.equal(denied.body.error, 'KEY_INVALID');
    }
    assert.equal((await send('/mcp/k/' + 'aur_' + 'B'.repeat(43), { method: 'POST', body: '{}' })).status, 401);
    assert.equal((await audio('00000000-0000-4000-8000-000000000000')).status, 401);
  });

  await t.test('a valid key initializes MCP and lists the seven guzheng tools', async () => {
    const init = await rpc(state.keyA, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
    assert.equal(init.status, 200); assert.equal(init.body.result.serverInfo.name, 'guzheng-mcp');
    const tools = await rpc(state.keyA, 'tools/list');
    assert.deepEqual(tools.body.result.tools.map(tool => tool.name).sort(),
      ['compose_music', 'create_project', 'get_capabilities', 'get_render_result', 'render_audio', 'resize_project', 'validate_project']);
    // The path form from the key mail reaches the same server.
    const viaPath = await send('/mcp/k/' + state.keyA, { method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    assert.equal(viaPath.status, 200); assert.equal(parse(await viaPath.text()).result.tools.length, 7);
    const capabilities = await call(state.keyA, 'get_capabilities');
    assert.equal(capabilities.data.guzheng.render, true);
    assert.deepEqual(capabilities.data.guzheng.works, { create: true, compose: true, arrange: true, resize: true, current: true });
  });

  await t.test('create, compose, edit a section, resize and read back; a stale resend is refused', async () => {
    const created = await call(state.keyA, 'create_project', { title: 'Short piece' });
    assert.equal(created.status, 'validated');
    const { workId } = created.data; let { project } = created.data;
    assert.match(workId, /^[0-9a-f-]{36}$/); assert.equal(project.revision, 0);
    assert.equal(project.tracks[0].instrument.id, 'guzheng-21');
    const empty = project;
    const composed = await call(state.keyA, 'compose_music', { workId, project, scene: '山間夜雨，請加入搖指', expectedRevision: 0 });
    assert.equal(composed.status, 'validated'); project = composed.data.project;
    assert.equal(project.revision, 1);
    const notes = project.tracks[0].events.filter(event => event.type === 'on');
    assert.ok(notes.length > 4 && notes.some(note => note.guzheng?.tremolo));

    // Resending the request that was already applied must not append the scene twice.
    const resent = await call(state.keyA, 'compose_music', { workId, project: empty, scene: '山間夜雨，請加入搖指', expectedRevision: 0 });
    assert.equal(resent.status, 'error'); assert.equal(resent.data.code, 'REVISION_CONFLICT');
    const tampered = structuredClone(project); tampered.tracks[0].events[0].note += 1;
    assert.equal((await call(state.keyA, 'validate_project', { workId, project: tampered })).data.code, 'REVISION_CONFLICT');
    const still = await call(state.keyA, 'validate_project', { workId, project });
    assert.equal(still.status, 'validated'); assert.deepEqual(still.data.project, project);

    const end = Math.min(8, project.lengthBeats);
    const edited = await call(state.keyA, 'compose_music', { workId, project,
      performance: { scope: { kind: 'section', startBeat: 0, endBeat: end }, intent: { kind: 'tremolo-pluck', pluck: 'soft' } } });
    assert.equal(edited.status, 'applied'); assert.equal(edited.data.project.revision, 2);
    const beforeEdit = project; project = edited.data.project;
    const changed = project.tracks[0].events.filter((event, index) => !isDeepStrictEqual(event, beforeEdit.tracks[0].events[index]));
    assert.ok(changed.length > 0 && changed.every(event => event.beat < end && event.guzheng.pluck.value === 'soft'), 'only the section changed');
    assert.equal((await call(state.keyA, 'compose_music', { workId, project: beforeEdit,
      performance: { scope: { kind: 'section', startBeat: 0, endBeat: end }, intent: { kind: 'tremolo-pluck', pluck: 'soft' } } })).data.code, 'REVISION_CONFLICT');

    const longer = project.lengthBeats + 4;
    const resized = await call(state.keyA, 'resize_project', { workId, project, lengthBeats: longer });
    assert.equal(resized.status, 'validated'); assert.equal(resized.data.project.lengthBeats, longer); assert.equal(resized.data.project.revision, 3);
    const stale = project; project = resized.data.project;
    assert.equal((await call(state.keyA, 'resize_project', { workId, project: stale, lengthBeats: longer + 4 })).data.code, 'REVISION_CONFLICT');
    assert.equal((await call(state.keyA, 'resize_project', { workId, project, lengthBeats: longer + 4, expectedRevision: 2 })).data.code, 'REVISION_CONFLICT');

    const current = await call(state.keyA, 'validate_project', { workId, project, options });
    assert.equal(current.status, 'validated'); assert.deepEqual(current.data.project, project);
    assert.equal(current.data.project.revision, 3, 'refused resends changed nothing');
    assert.equal(current.data.plan.sampleRate, 48000);
    Object.assign(state, { workId, project, plan: current.data.plan });
  });

  const renderAndFetch = async (label, workId, project, options = full) => {
    const planned = (await call(state.keyA, 'validate_project', { workId, project, options })).data.plan;
    const started = Date.now();
    const rendered = await call(state.keyA, 'render_audio', { workId, project, options });
    const wallMs = Date.now() - started;
    assert.equal(rendered.status, 'artifact-ready', JSON.stringify(rendered).slice(0, 300));
    const job = rendered.data;
    assert.equal(job.downloadUrl, ORIGIN + '/jobs/' + job.id + '/audio'); assert.equal(job.bytes, planned.bytes);
    // Poll the way a client would until the job reports its artifact.
    let polled;
    for (let attempt = 0; attempt < 20; attempt++) {
      polled = await call(state.keyA, 'get_render_result', { id: job.id });
      if (polled.status === 'artifact-ready') break;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    assert.equal(polled.status, 'artifact-ready'); assert.equal(polled.data.sha256, job.sha256);
    const response = await audio(job.id, { key: state.keyA });
    assert.equal(response.status, 200); assert.equal(response.headers.get('content-type'), 'audio/wav');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const bytes = new Uint8Array(await response.arrayBuffer());
    assert.equal(bytes.length, planned.bytes); assert.equal(sha256(bytes), job.sha256);
    assert.deepEqual(wavHeader(bytes), { riff: 'RIFF', wave: 'WAVE', fmt: 'fmt ', data: 'data', format: 1, channels: 2,
      sampleRate: options.sampleRate, bitDepth: 24, dataBytes: planned.frames * 6, riffBytes: bytes.length - 8 });
    let peak = 0;
    for (let at = 44; at + 2 < bytes.length; at += 3) peak = Math.max(peak, Math.abs((bytes[at + 2] << 24 >> 8) | (bytes[at + 1] << 8) | bytes[at]));
    assert.ok(peak > 8388607 * 0.01, 'audible audio');
    t.diagnostic(JSON.stringify({ render: label, seconds: planned.seconds, frames: planned.frames, bytes: planned.bytes,
      notes: project.tracks[0].events.filter(event => event.type === 'on').length,
      requestWallMs: wallMs, dspMs: Math.round(job.metrics.renderMs), peakDbFS: +job.metrics.peakDbFS.toFixed(2) }));
    return { job, bytes };
  };

  await t.test('render a short piece, poll, and download the WAV with the same key', async () => {
    const { job } = await renderAndFetch('short', state.workId, state.project);
    state.job = job;
    // The browser form from the key mail works, and only with the right key.
    assert.equal((await audio(job.id, { suffix: '/k/' + state.keyA })).status, 200);
    assert.equal((await audio(job.id, { suffix: '/k/' + state.keyB })).status, 403);
  });

  await t.test('a web page of any origin downloads that WAV with the key in a header, and can read a refusal', async () => {
    const { job } = state, route = '/jobs/' + job.id + '/audio', ask = { 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization' };
    const counted = async () => (await keys()).keys.map(({ orderId, today }) => [orderId, today]);
    const before = await counted();
    for (const origin of ['null', 'https://tool.example']) {
      // More than the 60 a minute one address may send: asking for permission does not use them up.
      for (let time = 0; time < 70; time++) {
        const asked = await send(route, { method: 'OPTIONS', headers: { origin, ...ask, 'cf-connecting-ip': '203.0.113.77' } });
        assert.equal(asked.status, 204); assert.equal(asked.headers.get('access-control-allow-origin'), '*');
        assert.equal(asked.headers.get('access-control-allow-methods'), 'GET'); assert.equal(asked.headers.get('access-control-allow-headers'), 'authorization');
      }
      const response = await send(route, { headers: { origin, authorization: 'Bearer ' + state.keyA, 'cf-connecting-ip': '203.0.113.77' } });
      assert.equal(response.status, 200); assert.equal(response.headers.get('access-control-allow-origin'), '*');
      assert.equal(response.headers.get('access-control-expose-headers'), 'content-length, content-disposition');
      assert.equal(response.headers.get('content-length'), String(job.bytes)); assert.equal(response.headers.get('content-disposition'), `inline; filename="guzheng-${job.id}.wav"`);
      assert.equal(sha256(new Uint8Array(await response.arrayBuffer())), job.sha256);
      for (const [key, status, error] of [[state.keyB, 403, 'GUZHENG_ACCESS_DENIED'], [null, 401, 'KEY_REQUIRED']]) {
        const refused = await send(route, { headers: { origin, ...(key ? { authorization: 'Bearer ' + key } : {}) } });
        assert.equal(refused.status, status); assert.equal(refused.headers.get('access-control-allow-origin'), '*'); assert.equal((await refused.json()).error, error);
      }
      for (const [closed, init] of [['/mcp', { method: 'POST' }], ['/mcp', { method: 'OPTIONS' }], ['/mcp/k/' + state.keyA, { method: 'POST' }], ['/admin'], ['/admin/api/list'], ['/hooks/portaly', { method: 'POST' }], ['/health'], [route + '/k/' + state.keyA]]) {
        const rejected = await send(closed, { ...init, headers: { origin, ...ask } });
        assert.equal(rejected.status, 403); assert.deepEqual(await rejected.json(), { error: 'ORIGIN_REJECTED' }); assert.equal(rejected.headers.get('access-control-allow-origin'), null);
      }
    }
    assert.deepEqual(await counted(), before);
  });

  const piece = async (title, bpm, lengthBeats, scene) => {
    const created = await call(state.keyA, 'create_project', { title, axes: { rhythm: { bpm, bars: 16 } } });
    const { workId } = created.data;
    let project = (await call(state.keyA, 'resize_project', { workId, project: created.data.project, lengthBeats })).data.project;
    project = (await call(state.keyA, 'compose_music', { workId, project, scene })).data.project;
    return { workId, project };
  };
  const rendersOfA = async () => (await keys()).keys.find(entry => entry.orderId === 'order-A').today.jobs;

  await t.test('the deployed render limit: 60 s at 48 kHz, 120 s at 24 kHz, longer is refused without using quota', async () => {
    assert.equal(config.vars.GUZHENG_MAX_RENDER_FRAMES, '2880000');
    const capabilities = (await call(state.keyA, 'get_capabilities')).data;
    assert.deepEqual(capabilities.renderLimits, { frames: 2880000, outputBytes: 32000000, maxSeconds: { 16000: 180, 24000: 120, 44100: 65, 48000: 60 } });
    assert.match(capabilities.render, /60 s at 48000 Hz/);

    // 100.5 s of music plus a 3 s tail.
    const long = await piece('Long piece', 40, 67, '江上清風，緩緩流動');
    const before = await rendersOfA();
    const refused = await call(state.keyA, 'render_audio', { ...long, options: full });
    assert.equal(refused.status, 'error'); assert.equal(refused.data.code, 'RESOURCE_LIMIT');
    assert.match(refused.data.message, /103\.5 s at 48000 Hz.*60 s at 48000 Hz/);
    assert.equal(await rendersOfA(), before);
    const half = { ...full, sampleRate: 24000 };
    const { bytes } = await renderAndFetch('long-24k', long.workId, long.project, half);
    assert.ok(Math.abs((bytes.length - 44) / 6 / 24000 - 103.5) < 0.01);

    // Exactly at the limit: 57 s of music plus a 3 s tail at 48 kHz.
    const edge = await piece('Limit piece', 40, 38, '月下獨坐');
    const atLimit = await renderAndFetch('limit-48k', edge.workId, edge.project);
    assert.equal((atLimit.bytes.length - 44) / 6, 2880000);
    const over = await call(state.keyA, 'render_audio', { ...edge, options: { ...full, tailSeconds: 3.01 } });
    assert.equal(over.data.code, 'RESOURCE_LIMIT');
    Object.assign(state, { long, edge, half });
  });

  await t.test('two long renders at once and two downloads of one file at once', async () => {
    const { long, edge, half, keyA } = state;
    const [first, second] = await Promise.all([
      call(keyA, 'render_audio', { ...long, options: half }), call(keyA, 'render_audio', { ...edge, options: full })]);
    assert.equal(first.status, 'artifact-ready'); assert.equal(second.status, 'artifact-ready');
    assert.notEqual(first.data.id, second.data.id);
    for (const job of [first.data, second.data]) {
      const copies = await Promise.all([audio(job.id, { key: keyA }), audio(job.id, { key: keyA })]);
      for (const copy of copies) {
        assert.equal(copy.status, 200);
        const bytes = new Uint8Array(await copy.arrayBuffer());
        assert.equal(bytes.length, job.bytes); assert.equal(sha256(bytes), job.sha256);
      }
    }
  });

  await t.test('another valid key cannot read the first key\'s work, job status or audio', async () => {
    const { workId, project, job } = state;
    for (const [name, args] of [['validate_project', { workId, project }], ['resize_project', { workId, project, lengthBeats: 8 }],
      ['compose_music', { workId, project, performance: {} }], ['render_audio', { workId, project }]]) {
      const denied = await call(state.keyB, name, args);
      assert.equal(denied.status, 'error', name); assert.equal(denied.data.code, 'GUZHENG_WORK_UNAVAILABLE', name);
    }
    const status = await call(state.keyB, 'get_render_result', { id: job.id });
    assert.equal(status.status, 'error'); assert.equal(status.data.code, 'GUZHENG_ACCESS_DENIED');
    const denied = await audio(job.id, { key: state.keyB });
    assert.equal(denied.status, 403); assert.deepEqual(await denied.json(), { error: 'GUZHENG_ACCESS_DENIED' });
    assert.equal((await audio(job.id)).status, 401);
    // Internal routing headers supplied by a client are refused outright.
    assert.equal((await send('/jobs/' + job.id + '/audio', { headers: { authorization: 'Bearer ' + state.keyB, 'x-aurora-private-owner': 'a'.repeat(64) } })).status, 403);
    // The first key still works, and its work is untouched.
    assert.equal((await call(state.keyA, 'validate_project', { workId, project })).status, 'validated');
    // The second key owns its own works.
    const own = await call(state.keyB, 'create_project', {});
    assert.equal(own.status, 'validated');
    assert.equal((await call(state.keyA, 'validate_project', { workId: own.data.workId, project: own.data.project })).data.code, 'GUZHENG_WORK_UNAVAILABLE');
  });

  await t.test('a re-sent key replaces the old one and keeps the order\'s works', async () => {
    const before = mails.length;
    const resent = await admin('resend', { orderId: 'order-B' });
    assert.equal(resent.status, 200); assert.deepEqual(resent.body, { delivery: 'sent' });
    const mail = mails.at(-1);
    assert.equal(mails.length, before + 1); assert.equal(mail.subject, '你的 古箏 MCP 新金鑰');
    assert.ok(mail.text.includes('claude mcp remove guzheng') && mail.text.includes(ENDPOINT) && !/aurora/i.test(mail.text));
    const replacement = keyIn(mail);
    assert.equal((await rpc(state.keyB, 'tools/list')).status, 401);
    assert.equal((await rpc(replacement, 'tools/list')).status, 200);
    state.keyB = replacement;
  });

  await t.test('daily render and request quotas are counted separately per key', async () => {
    await hook('paid', order('order-Q', 'quota@example.test'));
    const key = keyIn(mails.at(-1));
    const created = await call(key, 'create_project', { title: 'Quota', axes: { rhythm: { bpm: 120, bars: 1 } } });
    const { workId } = created.data;
    const project = (await call(key, 'compose_music', { workId, project: created.data.project, scene: '短句' })).data.project;
    const small = { sampleRate: 16000, bitDepth: 16, tailSeconds: 0.5 };
    for (let job = 1; job <= 10; job++) assert.equal((await call(key, 'render_audio', { workId, project, options: small })).status, 'artifact-ready', 'render ' + job);
    const over = await call(key, 'render_audio', { workId, project, options: small });
    assert.equal(over.status, 'error'); assert.equal(over.data.code, 'KEY_DAILY_JOBS');
    const usage = async () => (await keys()).keys.find(entry => entry.orderId === 'order-Q').today;
    let today = await usage();
    assert.equal(today.jobs, 10); assert.equal(today.requests, 13);
    // Other keys are unaffected by this key's render quota.
    assert.equal((await keys()).keys.find(entry => entry.orderId === 'order-A').today.jobs, 5);
    for (let request = today.requests; request < 500; request++) assert.equal((await rpc(key, 'tools/list')).status, 200, 'request ' + request);
    const limited = await rpc(key, 'tools/list');
    assert.equal(limited.status, 429); assert.equal(limited.body.error, 'KEY_DAILY_REQUESTS');
    today = await usage();
    assert.equal(today.requests, 500); assert.equal(today.jobs, 10);
    assert.equal((await rpc(state.keyA, 'tools/list')).status, 200);
  });

  await t.test('one address is limited to 60 requests a minute', async () => {
    const burst = async address => {
      const statuses = [];
      for (let request = 0; request < 62; request++) statuses.push((await send('/mcp', { method: 'POST', headers: { 'cf-connecting-ip': address }, body: '{}' })).status);
      return statuses;
    };
    // The limiter counts in one-minute windows aligned to the clock. A burst that straddles a window
    // edge starts a new count part-way, so it is repeated once from another address.
    let statuses = await burst('203.0.113.9');
    if (statuses.slice(60).some(status => status !== 429)) statuses = await burst('203.0.113.10');
    assert.ok(statuses.slice(0, 60).every(status => status === 401));
    assert.deepEqual(statuses.slice(60), [429, 429]);
  });

  await t.test('refund disables the key at once, withholds audio, and a replayed payment cannot revive it', async () => {
    const { workId, project, job } = state;
    assert.equal((await audio(job.id, { key: state.keyA })).status, 200);
    const before = buyerMails().length;
    const refunded = await hook('refund', order('order-A', 'Buyer.A@Example.test'));
    assert.equal(refunded.status, 200); assert.deepEqual(await refunded.json(), { status: 'disabled' });
    const denied = await rpc(state.keyA, 'tools/list');
    assert.equal(denied.status, 401); assert.equal(denied.body.error, 'KEY_INVALID');
    assert.equal((await call(state.keyA, 'validate_project', { workId, project })).http, 401);
    for (const attempt of [{ key: state.keyA }, { suffix: '/k/' + state.keyA }]) {
      const withheld = await audio(job.id, attempt);
      assert.equal(withheld.status, 403); assert.deepEqual(await withheld.json(), { error: 'GUZHENG_ACCESS_DENIED' });
    }
    // Portaly redelivers the old payment notice after the refund.
    for (let i = 0; i < 2; i++) assert.deepEqual(await (await hook('paid', order('order-A', 'Buyer.A@Example.test'))).json(), { status: 'duplicate' });
    assert.equal((await rpc(state.keyA, 'tools/list')).status, 401);
    assert.equal((await audio(job.id, { key: state.keyA })).status, 403);
    assert.equal(buyerMails().length, before, 'no new key mail');
    assert.equal((await keys()).keys.find(entry => entry.orderId === 'order-A').status, 'disabled');
    // A refund that arrives before its payment notice blocks that order too.
    assert.deepEqual(await (await hook('refund', order('order-early', 'early@example.test'))).json(), { status: 'disabled' });
    assert.deepEqual(await (await hook('paid', order('order-early', 'early@example.test'))).json(), { status: 'duplicate' });
    assert.equal(buyerMails().length, before);
    // Other buyers keep working.
    assert.equal((await rpc(state.keyB, 'tools/list')).status, 200);
  });
});

// What the owner would set after measuring on Cloudflare: the built-in ceiling. Kept as the local
// capacity reference for about 100 seconds at 48 kHz 24-bit.
test('with the limit raised to the ceiling, about 100 seconds at 48 kHz 24-bit renders', { skip, timeout: 600000 }, async t => {
  const worker = await startWorker({ PORTALY_WEBHOOK_SECRET: SECRET, RESEND_API_KEY: 'synthetic-mail-key', ADMIN_TOKEN: ADMIN, OWNER_EMAIL: 'owner@example.test',
    GUZHENG_MAX_RENDER_FRAMES: '5400000' });
  t.after(() => worker.mf.dispose());
  const { mails } = worker, { hook, order, call, audio } = client(worker);
  const samples = await worker.mf.getR2Bucket('GUZHENG_PRIVATE_SAMPLES');
  for (const name of (await readdir(bank)).filter(name => name.endsWith('.s16le'))) await samples.put(name, await readFile(path.join(bank, name)));
  assert.equal((await hook('paid', order('order-capacity', 'capacity@example.test'))).status, 200);
  const key = keyIn(mails.at(-1)), options = { sampleRate: 48000, bitDepth: 24, tailSeconds: 3 };
  assert.equal((await call(key, 'get_capabilities')).data.renderLimits.frames, 5400000);
  for (const [label, bpm, lengthBeats, scene] of [['long', 40, 67, '江上清風，緩緩流動'], ['long-dense', 240, 400, '急雨，請加入搖指']]) {
    const created = await call(key, 'create_project', { title: label, axes: { rhythm: { bpm, bars: 16 } } });
    const { workId } = created.data;
    let project = (await call(key, 'resize_project', { workId, project: created.data.project, lengthBeats })).data.project;
    project = (await call(key, 'compose_music', { workId, project, scene })).data.project;
    const started = Date.now();
    const rendered = await call(key, 'render_audio', { workId, project, options });
    const wallMs = Date.now() - started;
    assert.equal(rendered.status, 'artifact-ready', JSON.stringify(rendered).slice(0, 300));
    const job = rendered.data, response = await audio(job.id, { key });
    assert.equal(response.status, 200);
    const bytes = new Uint8Array(await response.arrayBuffer());
    assert.equal(bytes.length, job.bytes); assert.equal(sha256(bytes), job.sha256);
    assert.ok(Math.abs((bytes.length - 44) / 6 / 48000 - (label === 'long' ? 103.5 : 103)) < 0.01);
    t.diagnostic(JSON.stringify({ render: label, frames: (bytes.length - 44) / 6, bytes: bytes.length,
      notes: project.tracks[0].events.filter(event => event.type === 'on').length, requestWallMs: wallMs, dspMs: Math.round(job.metrics.renderMs) }));
  }
});

// The bundle's own default is the cautious limit: a setting it cannot use never widens it to the ceiling.
test('an unusable limit setting leaves the deployed Worker at 60 s of 48 kHz', { skip, timeout: 300000 }, async t => {
  for (const [label, value] of [['empty', ''], ['words', 'abc'], ['fraction', '5399999.5'], ['negative', '-5400000'], ['beyond', '5400001']]) {
    const worker = await startWorker({ PORTALY_WEBHOOK_SECRET: SECRET, RESEND_API_KEY: 'synthetic-mail-key', ADMIN_TOKEN: ADMIN, OWNER_EMAIL: 'owner@example.test',
      GUZHENG_MAX_RENDER_FRAMES: value });
    try {
      const { mails } = worker, { hook, order, call } = client(worker);
      assert.equal((await hook('paid', order('order-' + label, label + '@example.test'))).status, 200);
      const key = keyIn(mails.at(-1));
      const limits = (await call(key, 'get_capabilities')).data.renderLimits;
      assert.deepEqual(limits, { frames: 2880000, outputBytes: 32000000, maxSeconds: { 16000: 180, 24000: 120, 44100: 65, 48000: 60 } }, label);
      const created = await call(key, 'create_project', { title: label, axes: { rhythm: { bpm: 40, bars: 16 } } });
      const { workId } = created.data;
      let project = (await call(key, 'resize_project', { workId, project: created.data.project, lengthBeats: 50 })).data.project;
      project = (await call(key, 'compose_music', { workId, project, scene: '長夜' })).data.project;
      // 75 s of music plus the 2 s tail at 48 kHz: over the default, under the ceiling.
      const refused = await call(key, 'render_audio', { workId, project, options: { sampleRate: 48000, bitDepth: 24 } });
      assert.equal(refused.status, 'error', label); assert.equal(refused.data.code, 'RESOURCE_LIMIT', label);
      assert.match(refused.data.message, /60 s at 48000 Hz/, label);
    } finally { await worker.mf.dispose(); }
  }
});

test('payment notices answer 503 until the Worker is configured', { skip, timeout: 120000 }, async t => {
  const worker = await startWorker({});
  t.after(() => worker.mf.dispose());
  const { hook, order, rpc } = client(worker);
  const response = await hook('paid', order('order-early', 'buyer@example.test'));
  assert.equal(response.status, 503); assert.deepEqual(await response.json(), { error: 'WEBHOOK_NOT_CONFIGURED' });
  assert.equal(worker.mails.length, 0);
  assert.equal((await worker.send('/admin/api/list', { headers: { authorization: 'Bearer anything' } })).status, 503);
  assert.equal((await rpc(null, 'tools/list')).status, 401);
});
