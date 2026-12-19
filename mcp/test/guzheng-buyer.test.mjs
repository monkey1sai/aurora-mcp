// Always-on checks for the guzheng buyer Worker: deploy config, module graph, key mail wording
// and the purchase -> key -> MCP -> refund flow against in-memory Durable Object stand-ins.
// The same flow runs in real workerd in guzheng-buyer-worker.test.mjs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, createHmac } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import worker, { AdmissionBudget, GuzhengWorks, KeyStore, RenderJob } from '../guzheng-commerce/buyer-worker.mjs';
import { buildKeyEmail, licensingProfile } from '../licensing/mailer.mjs';
import { CLOUD_FRAMES, DEFAULT_FRAMES, frameLimit, renderLimits } from '../guzheng/private-host.mjs';
import { hashKey } from '../licensing/keys.mjs';
import { Storage } from './fake-storage.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const config = JSON.parse(readFileSync(path.join(root, 'wrangler.guzheng.jsonc'), 'utf8').replace(/^\s*\/\/.*$/gm, ''));
const aurora = JSON.parse(readFileSync(path.join(root, 'wrangler.mcp.jsonc'), 'utf8').replace(/^\s*\/\/.*$/gm, ''));
const ORIGIN = 'https://guzheng-mcp.xshiujj.workers.dev', PRODUCT = 'cvZj9DAjdrsyrPYSMOAu', SECRET = 'synthetic-portaly-secret';
const bank = process.env.AURORA_TEST_GUZHENG_DIRECTORY;

test('deploy config is a separate, buyer-only guzheng Worker', () => {
  assert.equal(config.name, 'guzheng-mcp'); assert.equal(config.main, 'mcp/guzheng-commerce/buyer-worker.mjs');
  assert.equal(config.workers_dev, true); assert.equal(config.preview_urls, false); assert.equal(config.keep_vars, true);
  assert.deepEqual(config.durable_objects.bindings, [
    { name: 'KEYS', class_name: 'KeyStore' }, { name: 'BUDGET', class_name: 'AdmissionBudget' },
    { name: 'JOBS', class_name: 'RenderJob' }, { name: 'WORKS', class_name: 'GuzhengWorks' }]);
  assert.deepEqual(config.migrations, [{ tag: 'guzheng-v1', new_sqlite_classes: ['KeyStore', 'AdmissionBudget', 'RenderJob', 'GuzhengWorks'] }]);
  const [limiter] = config.ratelimits;
  assert.equal(config.ratelimits.length, 1); assert.equal(limiter.name, 'LIMITER');
  assert.notEqual(limiter.namespace_id, aurora.ratelimits[0].namespace_id); assert.notEqual(limiter.namespace_id, '1001');
  assert.deepEqual(config.r2_buckets, [{ binding: 'GUZHENG_PRIVATE_SAMPLES', bucket_name: 'guzheng-private-samples' }]);
  assert.equal(config.vars.PUBLIC_ORIGIN, ORIGIN); assert.equal(config.vars.GUZHENG_PRIVATE_ORIGIN, ORIGIN);
  assert.equal(config.vars.PURCHASE_URL, 'https://portaly.cc/monkey1sai/product/' + PRODUCT);
  assert.equal(config.vars.PORTALY_PRODUCT_ID, PRODUCT); assert.notEqual(PRODUCT, aurora.vars.PORTALY_PRODUCT_ID);
  assert.ok(Number.isInteger(config.limits.cpu_ms) && config.limits.cpu_ms > 30000 && config.limits.cpu_ms <= 300000);
  for (const absent of ['workflows', 'env', 'assets', 'build', 'services', 'triggers']) assert.ok(!(absent in config), absent);
  // No secret may live in the config: only names that are safe to publish.
  assert.deepEqual(Object.keys(config.vars).sort(), ['GUZHENG_MAX_RENDER_FRAMES', 'GUZHENG_PRIVATE_ORIGIN', 'KEY_MAIL_RENDER_NOTE', 'MAIL_FROM', 'MCP_INSTALL_NAME',
    'PORTALY_PRODUCT_ID', 'PRODUCT_NAME', 'PRODUCT_TAG', 'PUBLIC_ORIGIN', 'PURCHASE_URL']);
  // Keys can travel in request addresses, so no log of them is kept.
  assert.deepEqual(config.observability, { enabled: false }); assert.equal(config.logpush, false);
  // The deployed render size stays at the conservative value until a larger one is measured on Cloudflare.
  assert.equal(config.vars.GUZHENG_MAX_RENDER_FRAMES, '2880000');
  assert.deepEqual(renderLimits(config.vars), { frames: 2880000, outputBytes: 32000000, maxSeconds: { 16000: 180, 24000: 120, 44100: 65, 48000: 60 } });
  const text = readFileSync(path.join(root, 'wrangler.guzheng.jsonc'), 'utf8');
  for (const word of ['guzheng.test', '-local', 'acceptance', 'bootstrap', 'trial', 'Workflow']) assert.ok(!text.toLowerCase().includes(word.toLowerCase()), word);
});

test('the buyer entry never reaches trial code', () => {
  const seen = new Set(), queue = [path.join(root, 'mcp/guzheng-commerce/buyer-worker.mjs')];
  const specifier = /(?:^|[\s;])(?:import|export)\s+(?:[^'"()]*?\sfrom\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;
  const bare = new Set();
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const code = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const [, from, dynamic] of code.matchAll(specifier)) {
      const target = from ?? dynamic;
      if (!target.startsWith('.')) { bare.add(target); continue; }
      const resolved = path.resolve(path.dirname(file), target);
      assert.ok(existsSync(resolved), target + ' imported by ' + path.relative(root, file));
      queue.push(resolved);
    }
  }
  const files = [...seen].map(file => path.relative(root, file).replaceAll('\\', '/'));
  assert.ok(files.includes('mcp/guzheng-commerce/buyer-works.mjs') && files.includes('mcp/licensing/key-store.mjs') && files.length > 40);
  for (const name of ['service.mjs', 'worker.mjs', 'acceptance.mjs', 'owner-test.mjs']) {
    assert.ok(!files.includes('mcp/guzheng-commerce/' + name), name);
  }
  assert.ok(![...bare].some(name => name.startsWith('cloudflare:')), 'no Workflow entrypoint import');
  for (const file of seen) {
    const source = readFileSync(file, 'utf8');
    for (const word of ['GuzhengAcceptanceAdmin', 'WorkflowEntrypoint', 'activatePrebound', 'GUZHENG_ACCEPTANCE_ADMIN', 'GUZHENG_BOOTSTRAP']) {
      assert.ok(!source.includes(word), word + ' in ' + path.relative(root, file));
    }
  }
});

test('key mail wording follows the store profile and Aurora stays the default', () => {
  const key = 'aur_' + 'k'.repeat(43);
  assert.deepEqual(licensingProfile({}), { brand: 'Aurora MCP', tag: 'Aurora', installName: 'aurora', renderNote: '渲染結果需開啟回傳的 renderUrl 才能取得音檔。' });
  const plain = buildKeyEmail({ key, endpoint: 'https://aurora.example/mcp', purchaseUrl: 'set-before-deploy' });
  assert.deepEqual(buildKeyEmail({ key, endpoint: 'https://aurora.example/mcp', purchaseUrl: 'set-before-deploy', profile: licensingProfile({}) }), plain);
  assert.equal(plain.subject, '你的 Aurora MCP 金鑰');
  assert.ok(plain.text.includes('claude mcp add --transport http aurora https://aurora.example/mcp --header'));
  assert.ok(plain.text.includes('渲染結果需開啟回傳的 renderUrl 才能取得音檔。'));

  const profile = licensingProfile(config.vars);
  assert.deepEqual(profile, { brand: '古箏 MCP', tag: '古箏 MCP', installName: 'guzheng', renderNote: config.vars.KEY_MAIL_RENDER_NOTE });
  for (const replacement of [false, true]) {
    const mail = buildKeyEmail({ key, endpoint: ORIGIN + '/mcp', purchaseUrl: config.vars.PURCHASE_URL, replacement, profile });
    assert.equal(mail.subject, replacement ? '你的 古箏 MCP 新金鑰' : '你的 古箏 MCP 金鑰');
    for (const body of [mail.text, mail.html]) {
      assert.ok(body.includes(`claude mcp add --transport http guzheng ${ORIGIN}/mcp --header`) && body.includes(`${ORIGIN}/mcp/k/${key}`));
      assert.ok(!/aurora/i.test(body) && !body.includes('renderUrl'));
      assert.equal(body.includes('claude mcp remove guzheng'), replacement);
    }
  }
  // The mail states the render lengths of the deployed limit, and offers the header before the address with the key.
  const note = config.vars.KEY_MAIL_RENDER_NOTE, { maxSeconds } = renderLimits(config.vars);
  assert.ok(note.includes(`48000 Hz 約 ${maxSeconds[48000]} 秒`) && note.includes(`24000 Hz 約 ${maxSeconds[24000]} 秒`));
  assert.ok(note.indexOf('Authorization') > 0 && note.indexOf('Authorization') < note.indexOf('/k/') && note.includes('請勿分享'));
  // A name that could break out of the printed shell command is ignored.
  for (const bad of ['guzheng; rm -rf ~', 'Guzheng', '-x', 'a b', 'x'.repeat(33), '']) assert.equal(licensingProfile({ MCP_INSTALL_NAME: bad }).installName, 'aurora', bad);
  assert.equal(licensingProfile({ PRODUCT_NAME: 'line\nbreak' }).brand, 'Aurora MCP');
  assert.equal(licensingProfile({ PRODUCT_NAME: 'set-before-deploy' }).brand, 'Aurora MCP');
});

// Durable Object namespace stand-in with real-looking IDs: the buyer host binds work to them.
function namespace(Class, env) {
  const instances = new Map();
  const identity = hex => ({ toString: () => hex, equals: other => other?.toString() === hex });
  return {
    idFromName: name => identity(createHash('sha256').update(String(name)).digest('hex')),
    get(id) {
      const hex = id.toString();
      if (!instances.has(hex)) instances.set(hex, new Class({ id: identity(hex), storage: new Storage() }, env));
      return { fetch: (input, init) => instances.get(hex).fetch(new Request(input, init)) };
    },
    instances,
  };
}

function makeEnv(extra = {}) {
  const env = { ...config.vars, PORTALY_WEBHOOK_SECRET: SECRET, RESEND_API_KEY: 'synthetic', OWNER_EMAIL: 'owner@example.test', ADMIN_TOKEN: 'synthetic-admin',
    LIMITER: { limit: async () => ({ success: true }) }, ...extra };
  Object.assign(env, { KEYS: namespace(KeyStore, env), BUDGET: namespace(AdmissionBudget, env), JOBS: namespace(RenderJob, env), WORKS: namespace(GuzhengWorks, env) });
  if (bank) env.GUZHENG_PRIVATE_SAMPLES = { get: async name => { const bytes = await readFile(path.join(bank, name)); return { size: bytes.length, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) }; } };
  return env;
}
const withMail = async run => {
  const real = globalThis.fetch, sent = [];
  globalThis.fetch = async (_url, init) => { sent.push(JSON.parse(init.body)); return new Response('{}'); };
  try { return await run(sent); } finally { globalThis.fetch = real; }
};
const hook = (env, event, orderId, { productId = PRODUCT, secret = SECRET, email = orderId + '@example.test' } = {}) => {
  const data = { id: orderId, productId, customerData: { email } };
  return worker.fetch(new Request(ORIGIN + '/hooks/portaly', { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-portaly-signature': createHmac('sha256', secret).update(JSON.stringify(data)).digest('hex') },
    body: JSON.stringify({ event, data }) }), env);
};
const parse = text => { const line = text.split('\n').find(l => l.startsWith('data:')); return JSON.parse(line ? line.slice(5) : text); };
const rpc = async (env, key, method, params = {}, { route = '/mcp', headers = {} } = {}) => {
  const response = await worker.fetch(new Request(ORIGIN + route, { method: 'POST',
    headers: { ...(key ? { authorization: 'Bearer ' + key } : {}), 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }), env);
  return { status: response.status, body: parse(await response.text()) };
};
const call = async (env, key, name, args = {}) => {
  const { status, body } = await rpc(env, key, 'tools/call', { name, arguments: args });
  return status === 200 ? body.result.structuredContent : { http: status, body };
};
const keyIn = mail => /aur_[A-Za-z0-9_-]{43}/.exec(mail.text)[0];
// Storage of one stand-in object, and the counters the admin page and the budget read.
const objectStorage = (binding, name) => { binding.get(binding.idFromName(name)); return binding.instances.get(binding.idFromName(name).toString()).state.storage; };
const rendersToday = async env => (await (await env.KEYS.get(env.KEYS.idFromName('keys')).fetch('https://keys/list', { method: 'POST', body: '{}' })).json()).keys[0].today.jobs;
const siteCounter = async env => objectStorage(env.BUDGET, 'daily').get('counter');
const buy = async (env, sent, orderId) => { assert.deepEqual(await (await hook(env, 'paid', orderId)).json(), { status: 'issued' }); return keyIn(sent.at(-1)); };

test('payment notice issues one key per order; other products and bad signatures do nothing', () => withMail(async sent => {
  const env = makeEnv();
  assert.equal((await hook(env, 'paid', 'order-1', { secret: 'wrong' })).status, 401);
  for (const productId of [aurora.vars.PORTALY_PRODUCT_ID, 'other']) {
    const ignored = await hook(env, 'paid', 'order-1', { productId });
    assert.equal(ignored.status, 200); assert.deepEqual(await ignored.json(), { status: 'ignored' });
  }
  assert.equal(sent.filter(mail => !mail.to.includes('owner@example.test')).length, 0);
  const key = await buy(env, sent, 'order-1');
  const mail = sent.at(-1);
  assert.deepEqual(mail.to, ['order-1@example.test']); assert.equal(mail.subject, '你的 古箏 MCP 金鑰');
  assert.deepEqual(await (await hook(env, 'paid', 'order-1')).json(), { status: 'duplicate' });
  assert.equal(sent.filter(item => item.subject === mail.subject).length, 1);
  assert.equal((await rpc(env, key, 'tools/list')).body.result.tools.length, 7);
  const unconfigured = makeEnv({ PORTALY_WEBHOOK_SECRET: undefined });
  assert.equal((await hook(unconfigured, 'paid', 'order-1')).status, 503);
}));

// The same requests as the smoke checks in docs/mcp/guzheng-listing-and-delivery.md, section 5.
test('smoke checks before and after the secrets are entered', async () => {
  const ask = async (env, route, init) => { const response = await worker.fetch(new Request(ORIGIN + route, init), env); return [response.status, await response.json()]; };
  const empty = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' };
  const bare = makeEnv({ PORTALY_WEBHOOK_SECRET: undefined, RESEND_API_KEY: undefined, ADMIN_TOKEN: undefined, OWNER_EMAIL: undefined });
  assert.deepEqual(await ask(bare, '/health'), [200, { status: 'ok', service: 'guzheng-mcp', mcp: '/mcp' }]);
  const [status, body] = await ask(bare, '/mcp', empty);
  assert.equal(status, 401); assert.equal(body.error, 'KEY_REQUIRED'); assert.equal(body.purchaseUrl, config.vars.PURCHASE_URL);
  assert.deepEqual(await ask(bare, '/hooks/portaly', empty), [503, { error: 'WEBHOOK_NOT_CONFIGURED' }]);
  assert.deepEqual((await ask(bare, '/admin/api/list'))[0], 503);
  assert.equal((await ask(bare, '/admin/api/list'))[1].error, 'ADMIN_NOT_CONFIGURED');
  // A missing binding or a wrong origin setting answers 503 instead of asking for a key.
  for (const broken of [{ ...makeEnv(), JOBS: undefined }, { ...makeEnv(), GUZHENG_PRIVATE_ORIGIN: 'http://guzheng-mcp.xshiujj.workers.dev' }]) {
    assert.deepEqual(await ask(broken, '/mcp', empty), [503, { error: 'PRIVATE_HOST_UNAVAILABLE' }]);
  }

  const set = makeEnv();
  assert.deepEqual(await ask(set, '/hooks/portaly', empty), [401, { error: 'INVALID_SIGNATURE' }]);
  assert.equal((await ask(set, '/admin/api/list'))[1].error, 'ADMIN_UNAUTHORIZED');
  const listed = await ask(set, '/admin/api/list', { headers: { authorization: 'Bearer synthetic-admin' } });
  // An unsigned request leaves nothing behind.
  assert.deepEqual(listed, [200, { keys: [], pending: [] }]);
});

test('only a paid order\'s active key is admitted', () => withMail(async sent => {
  const env = makeEnv(), key = await buy(env, sent, 'order-1');
  const none = await rpc(env, null, 'tools/list');
  assert.equal(none.status, 401); assert.equal(none.body.error, 'KEY_REQUIRED'); assert.equal(none.body.purchaseUrl, config.vars.PURCHASE_URL);
  assert.equal((await rpc(env, 'aur_' + 'z'.repeat(43), 'tools/list')).body.error, 'KEY_INVALID');
  // An owner key cannot be minted through the admin API, and one planted in the store is still refused.
  const minted = await worker.fetch(new Request(ORIGIN + '/admin/api/owner-key', { method: 'POST', headers: { authorization: 'Bearer synthetic-admin' }, body: '{}' }), env);
  assert.equal(minted.status, 403);
  const planted = await (await env.KEYS.get(env.KEYS.idFromName('keys')).fetch('https://keys/owner', { method: 'POST', body: '{}' })).json();
  const owner = await rpc(env, planted.key, 'tools/list');
  assert.equal(owner.status, 401); assert.equal(owner.body.error, 'KEY_INVALID');
  // Wrong origin, a query string and client-supplied internal headers never reach a tool.
  assert.equal((await rpc(env, key, 'tools/list', {}, { headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal((await rpc(env, key, 'tools/list', {}, { route: '/mcp?x=1' })).status, 403);
  assert.equal((await rpc(env, key, 'tools/list', {}, { headers: { 'x-aurora-private-owner': 'a'.repeat(64) } })).status, 403);
  const elsewhere = await worker.fetch(new Request('https://other.example/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + key }, body: '{}' }), env);
  assert.equal(elsewhere.status, 403);
  assert.equal((await rpc(env, key, 'tools/list')).status, 200);
  assert.equal((await rpc(env, null, 'tools/list', {}, { route: '/mcp/k/' + key })).status, 200);
}));

test('buyer notes use the dedicated wire schema and keep the exact stored score across read, edit and rejection', () => withMail(async sent => {
  const env = makeEnv(), key = await buy(env, sent, 'score-test'), other = await buy(env, sent, 'other-test');
  const tools = (await rpc(env, key, 'tools/list')).body.result.tools;
  assert.doesNotMatch(JSON.stringify(tools), /get_parameter_help|see render_audio/i);
  const { writing, buyerLimits } = (await call(env, key, 'get_capabilities')).data;
  assert.deepEqual(buyerLimits, { dailyRenders: 10, dailyRequests: 500, retentionSeconds: 3600 });
  assert.equal(Object.keys(writing.noteSchema.properties.techniques.properties).length, 13);
  const { workId } = (await call(env, key, writing.create.tool, writing.create.arguments)).data;
  const args = { ...writing.write.arguments, workId };
  const written = (await call(env, key, writing.write.tool, args)).data;
  const read = who => call(env, who, writing.read.tool, { ...writing.read.arguments, workId });
  assert.deepEqual((await read(key)).data, written);
  assert.equal((await read(other)).data.code, 'GUZHENG_WORK_UNAVAILABLE');
  assert.equal((await call(env, other, 'compose_music', args)).data.code, 'GUZHENG_WORK_UNAVAILABLE');
  assert.equal((await call(env, key, 'compose_music', args)).data.code, 'REVISION_CONFLICT');
  const edit = techniques => call(env, key, 'compose_music', { workId, expectedRevision: 1, notes: [{ id: 'n1', techniques }] });
  assert.match((await edit({ tremolo: { rateHz: 25 } })).data.message, /n1.*rateHz.*24/);
  assert.match((await edit({ vibrato: { offsetBeats: 0, depthCents: 25, rateHz: 5 } })).data.message, /n1.*unplayable-pitch/);
  assert.deepEqual((await read(key)).data, written);
  const changed = (await edit({ tremolo: null, pluck: 'soft' })).data;
  assert.equal(changed.project.revision, 2);
  assert.deepEqual(changed.project.tracks[0].events[0].guzheng, {
    string: { value: 11, source: 'user', protected: true }, pluck: { value: 'soft', source: 'user', protected: true },
  });
  assert.equal(await rendersToday(env), 0);
}));

test('same-string guidance is executable, and a rejected batch names the actual pair without a put', () => withMail(async sent => {
  const env = makeEnv(), key = await buy(env, sent, 'damp-example');
  const { writing } = (await call(env, key, 'get_capabilities')).data;
  const description = (await rpc(env, key, 'tools/list')).body.result.tools.find(t => t.name === 'compose_music').description;
  const notes = [
    { id: 'first', note: 62, beat: 0, dur: 0.6, vel: 0.7, techniques: { string: 11, damp: { offsetBeats: 0.5, hand: 'left' } } },
    { id: 'next', note: 62, beat: 2, dur: 1, vel: 0.7, techniques: { string: 11, bend: { points: [{ offsetBeats: 0.5, cents: 100 }] } } },
  ];
  for (const text of [writing.sameString, description]) {
    for (const term of ['4.5 s', '0.24 s', '0.065 s', 'bend', 'vibrato', 'non-open', 'techniques.damp', 'offsetBeats', 'left']) {
      assert.ok(text.includes(term), term);
    }
  }
  assert.deepEqual(writing.sameStringExample, notes);
  assert.ok(description.includes(JSON.stringify(notes)));
  const { workId } = (await call(env, key, 'create_project', { axes: { rhythm: { bpm: 60 } } })).data;
  const store = [...env.WORKS.instances.values()][0].state.storage;
  let puts = 0;
  const put = store.put.bind(store);
  store.put = (...args) => { puts++; return put(...args); };
  const write = batch => call(env, key, 'compose_music', { workId, expectedRevision: 0, notes: batch });
  const undamped = structuredClone(notes[0]);
  delete undamped.techniques.damp;
  const middle = { id: 'other', beat: 1, dur: 0.4, note: 66, vel: 0.6, techniques: { string: 9 } };
  const refused = await write([notes[1], middle, undamped]);
  assert.equal(refused.data.code, 'GUZHENG_UNPLAYABLE');
  assert.match(refused.data.message, /^next\.string: string-busy on string 11 with earlier first\..*techniques\.damp.*0\.24 s.*change string/);
  assert.doesNotMatch(refused.data.message, /other|function|\[object Object\]/);
  // String 11 rings from a bend. The sweep starts on 13 but hits 11.
  const sweep = { id: 'sweep', beat: 2, dur: 1, note: 57, vel: 0.7,
    techniques: { string: 13, glissando: { direction: 'ascending', toString: 10 } } };
  const swept = await write([{ ...notes[1], id: 'pressed', beat: 0 }, sweep]);
  assert.match(swept.data.message, /^sweep\.string: string-busy on string 11 with earlier pressed\./);
  // At 60 BPM a 0.5 beat damp plus 0.24 s clearance and 0.065 s
  // prepress puts the earliest pluck at 0.805, not 0.740.
  const early = await write([notes[0], { ...notes[1], note: 64, beat: 0.804 }]);
  assert.match(early.data.message, /string-busy on string 11 with earlier first/);
  assert.equal(puts, 0);
  const accepted = await write(writing.sameStringExample);
  assert.equal(accepted.data.project.revision, 1);
  assert.equal(puts, 1);
  assert.deepEqual((await call(env, key, 'validate_project', accepted.data)).data.conflicts, []);
}));

test('legacy restore retains inferred evidence and readScore checks the snapshot digest', () => withMail(async sent => {
  const env = makeEnv(), key = await buy(env, sent, 'restore-evidence');
  const created = (await call(env, key, 'create_project')).data;
  const work = (await call(env, key, 'compose_music', { ...created, scene: '竹林' })).data;
  const store = [...env.WORKS.instances.values()][0].state.storage;
  const id = 'guzheng-work:' + created.workId;
  const record = await store.get(id);
  assert.ok(record.fields.length > 0);
  delete record.project;
  await store.put(id, record);
  const restored = await call(env, key, 'compose_music', { ...work, expectedRevision: 1, restoreScore: true });
  assert.deepEqual(restored.data, work);
  const saved = await store.get(id);
  assert.deepEqual(saved.fields, record.fields);
  saved.project.title += '!';
  await store.put(id, saved);
  const refused = await call(env, key, 'validate_project', { workId: work.workId, readScore: true });
  assert.equal(refused.data.code, 'GUZHENG_WORK_UNAVAILABLE');
  assert.ok(!refused.data.project);
}));

test('render job receives staggered arpeggio attacks and validation reports actual conflicts', () => withMail(async sent => {
  const env = makeEnv(), key = await buy(env, sent, 'arpeggio-timing');
  const { workId } = (await call(env, key, 'create_project')).data;
  const notes = [62, 64, 66].map((note, order) => ({
    id: 'chord' + order, beat: 0, dur: 1, note, vel: 0.6,
    techniques: { string: 11 - order, arpeggio: { group: 'chord', order } },
  }));
  const work = (await call(env, key, 'compose_music', { workId, expectedRevision: 0, notes })).data;
  let beats;
  env.JOBS = { idFromName: env.JOBS.idFromName, get: () => ({ fetch: async (_, init) => {
    beats = JSON.parse(init.body).project.tracks[0].events.map(event => event.beat);
    return Response.json({ status: 'artifact-ready' });
  } }) };
  await call(env, key, 'render_audio', work);
  assert.deepEqual(beats, [0, 0.15, 0.3]);
  assert.deepEqual(work.project.tracks[0].events.map(e => e.beat), [0, 0, 0]);

  // Simulate a pre-existing unplayable score in this test's in-memory store.
  const store = [...env.WORKS.instances.values()][0].state.storage;
  const id = 'guzheng-work:' + workId, saved = await store.get(id);
  saved.project.tracks[0].events[0].note = 38;
  const canonical = JSON.stringify(saved.project, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
  saved.digest = createHash('sha256').update(canonical).digest('hex');
  await store.put(id, saved);
  const checked = await call(env, key, 'validate_project', { workId, project: saved.project });
  assert.equal(checked.data.conflicts[0].code, 'unplayable-pitch');
  assert.equal(checked.data.conflicts[0].eventId, 'chord0');
}));

test('works follow the order: stale resends are refused, another key sees nothing, refund locks everything', () => withMail(async sent => {
  const env = makeEnv(), keyA = await buy(env, sent, 'order-A'), keyB = await buy(env, sent, 'order-B');
  const created = await call(env, keyA, 'create_project', { title: 'A' });
  const { workId } = created.data, empty = created.data.project;
  const composed = await call(env, keyA, 'compose_music', { workId, project: empty, scene: '山間夜雨' });
  assert.equal(composed.status, 'validated');
  const project = composed.data.project;
  assert.equal(project.revision, 1);
  // The same request again, a stale revision and an edited copy are all refused without changing the work.
  assert.equal((await call(env, keyA, 'compose_music', { workId, project: empty, scene: '山間夜雨' })).data.code, 'REVISION_CONFLICT');
  assert.equal((await call(env, keyA, 'resize_project', { workId, project, lengthBeats: 20, expectedRevision: 0 })).data.code, 'REVISION_CONFLICT');
  const edited = structuredClone(project); edited.tracks[0].events[0].vel = 0.99;
  assert.equal((await call(env, keyA, 'validate_project', { workId, project: edited })).data.code, 'REVISION_CONFLICT');
  assert.deepEqual((await call(env, keyA, 'validate_project', { workId, project })).data.project, project);

  for (const [name, args] of [['validate_project', { workId, project }], ['resize_project', { workId, project, lengthBeats: 20 }],
    ['compose_music', { workId, project, performance: {} }], ['render_audio', { workId, project }]]) {
    assert.equal((await call(env, keyB, name, args)).data.code, 'GUZHENG_WORK_UNAVAILABLE', name);
  }
  // The work object refuses a caller whose key does not belong to its order, even when reached directly.
  const callerA = createHash('sha256').update(JSON.stringify(['guzheng-buyer-caller-v1', 'order-A'])).digest('hex');
  const works = env.WORKS.get(env.WORKS.idFromName(JSON.stringify(['guzheng-buyer-works-v1', callerA])));
  const direct = body => works.fetch('https://guzheng-works/current', { method: 'POST', body: JSON.stringify(body) });
  const input = { workId, project };
  assert.equal((await direct({ orderId: 'order-A', hash: await hashKey(keyA), input })).status, 200);
  assert.equal((await direct({ orderId: 'order-A', hash: await hashKey(keyB), input })).status, 409);
  assert.equal((await direct({ orderId: 'order-B', hash: await hashKey(keyB), input })).status, 403);
  assert.equal((await direct({ orderId: 'order-A', hash: 'f'.repeat(64), input })).status, 409);

  assert.deepEqual(await (await hook(env, 'refund', 'order-A')).json(), { status: 'disabled' });
  assert.equal((await rpc(env, keyA, 'tools/list')).status, 401);
  assert.equal((await direct({ orderId: 'order-A', hash: await hashKey(keyA), input })).status, 409);
  assert.deepEqual(await (await hook(env, 'paid', 'order-A')).json(), { status: 'duplicate' });
  assert.equal((await rpc(env, keyA, 'tools/list')).status, 401);
  assert.equal((await rpc(env, keyB, 'tools/list')).status, 200);
}));

test('a render too long for one isolate is refused before any quota is spent', () => withMail(async sent => {
  assert.equal(CLOUD_FRAMES, 5400000); assert.equal(DEFAULT_FRAMES, 2880000);
  assert.equal(Number(config.vars.GUZHENG_MAX_RENDER_FRAMES), DEFAULT_FRAMES);
  // Not set at all.
  for (const env of [undefined, null, {}, { GUZHENG_MAX_RENDER_FRAMES: undefined }, { GUZHENG_MAX_RENDER_FRAMES: null }]) assert.equal(frameLimit(env), DEFAULT_FRAMES);
  // Anything that is not a whole number of frames from 1 to the ceiling gives the cautious default, never the ceiling.
  for (const value of ['', ' ', 'abc', '2880000 frames', '-1', '-2880000', '0', '1.5', '2880000.0', '4320000.5', '1e6', '0x500000', '05400000', '+4320000',
    '5400001', '54000000', '99999999999999999999', 'Infinity', 'NaN', 'true', -1, 0, 1.5, 5400001, Infinity, NaN, true, [4320000], { frames: 4320000 }]) {
    assert.equal(frameLimit({ GUZHENG_MAX_RENDER_FRAMES: value }), DEFAULT_FRAMES, JSON.stringify(value) ?? String(value));
  }
  // A valid setting may raise the limit up to the ceiling or lower it.
  for (const [value, limit] of [['2880000', 2880000], ['2880001', 2880001], ['4320000', 4320000], ['5400000', CLOUD_FRAMES], [5400000, CLOUD_FRAMES], [' 4320000 ', 4320000],
    ['1920000', 1920000], ['16000', 16000], ['1', 1], [1920000, 1920000]]) {
    assert.equal(frameLimit({ GUZHENG_MAX_RENDER_FRAMES: value }), limit, String(value));
  }
  assert.deepEqual(renderLimits({}), renderLimits(config.vars));
  assert.deepEqual(renderLimits({ GUZHENG_MAX_RENDER_FRAMES: '5400000' }).maxSeconds, { 16000: 180, 24000: 180, 44100: 122, 48000: 112 });
  const piece = async (env, key, lengthBeats) => {
    const created = await call(env, key, 'create_project', { axes: { rhythm: { bpm: 40, bars: 16 } } });
    const resized = await call(env, key, 'resize_project', { workId: created.data.workId, project: created.data.project, lengthBeats });
    const composed = await call(env, key, 'compose_music', { workId: created.data.workId, project: resized.data.project, scene: '長夜' });
    return { workId: created.data.workId, project: composed.data.project };
  };
  const env = makeEnv(), key = await buy(env, sent, 'order-long');
  const capabilities = (await call(env, key, 'get_capabilities')).data;
  assert.deepEqual(capabilities.renderLimits, renderLimits(config.vars));
  assert.match(capabilities.render, /180 s at 16000 Hz, 120 s at 24000 Hz, 65 s at 44100 Hz, 60 s at 48000 Hz/);
  // 75 s of music plus the default 2 s tail: fits 24 kHz, not 44.1 or 48 kHz. 150 s fits only 16 kHz.
  const medium = await piece(env, key, 50), long = await piece(env, key, 100);
  for (const [work, options] of [[medium, { sampleRate: 48000, bitDepth: 16 }], [medium, { sampleRate: 44100 }], [long, { sampleRate: 24000 }], [long, {}]]) {
    const refused = await call(env, key, 'render_audio', { ...work, options });
    assert.deepEqual(await call(env, key, 'validate_project', { ...work, options }), refused);
    assert.equal(refused.status, 'error'); assert.equal(refused.data.code, 'RESOURCE_LIMIT', JSON.stringify(options));
    assert.match(refused.data.message, /60 s at 48000 Hz/); assert.match(refused.data.message, /Lower sampleRate or shorten the piece/);
  }
  assert.equal(await rendersToday(env), 0); assert.equal((await siteCounter(env))?.jobs ?? 0, 0);
  assert.equal((await call(env, key, 'validate_project', { ...long, options: { sampleRate: 16000 } })).status, 'validated');
  const tight = makeEnv({ GUZHENG_MAX_RENDER_FRAMES: '48000' }), tightKey = await buy(tight, sent, 'order-tight');
  const refused = await call(tight, tightKey, 'render_audio', { ...await piece(tight, tightKey, 50), options: { sampleRate: 16000, bitDepth: 16 } });
  assert.equal(refused.data.code, 'RESOURCE_LIMIT'); assert.equal(await rendersToday(tight), 0);
  // A Worker deployed without the setting, or with an unusable one, serves the cautious limit: 77 s at 48 kHz is refused.
  for (const [label, value] of [['unset', undefined], ['empty', ''], ['words', 'abc'], ['negative', '-5400000'], ['fraction', '5399999.5'], ['beyond', '5400001']]) {
    const loose = makeEnv({ GUZHENG_MAX_RENDER_FRAMES: value }), looseKey = await buy(loose, sent, 'order-' + label);
    assert.equal((await call(loose, looseKey, 'get_capabilities')).data.renderLimits.frames, DEFAULT_FRAMES, label);
    const answer = await call(loose, looseKey, 'render_audio', { ...await piece(loose, looseKey, 50), options: { sampleRate: 48000, bitDepth: 16 } });
    assert.equal(answer.data.code, 'RESOURCE_LIMIT', label); assert.match(answer.data.message, /60 s at 48000 Hz/, label);
    assert.equal(await rendersToday(loose), 0, label);
  }
  // Raised within the ceiling, the same 77 s piece gets past the length check (and is refused later for another reason, or rendered).
  const raised = makeEnv({ GUZHENG_MAX_RENDER_FRAMES: '5400000' }), raisedKey = await buy(raised, sent, 'order-raised');
  assert.deepEqual((await call(raised, raisedKey, 'get_capabilities')).data.renderLimits, { frames: 5400000, outputBytes: 32000000, maxSeconds: { 16000: 180, 24000: 180, 44100: 122, 48000: 112 } });
  const allowed = await call(raised, raisedKey, 'render_audio', { ...await piece(raised, raisedKey, 50), options: { sampleRate: 48000, bitDepth: 16 } });
  assert.notEqual(allowed.data?.code, 'RESOURCE_LIMIT');
}));

test('a full site budget does not cost the key a render, and a key at its limit does not use the site budget', () => withMail(async sent => {
  const env = makeEnv(), key = await buy(env, sent, 'order-budget');
  const created = await call(env, key, 'create_project', { axes: { rhythm: { bpm: 120, bars: 1 } } });
  const { workId } = created.data;
  const project = (await call(env, key, 'compose_music', { workId, project: created.data.project, scene: '短句' })).data.project;
  const render = () => call(env, key, 'render_audio', { workId, project, options: { sampleRate: 16000, bitDepth: 16, tailSeconds: 0.5 } });
  const day = new Date().toISOString().slice(0, 10);
  const site = objectStorage(env.BUDGET, 'daily'), keyStore = objectStorage(env.KEYS, 'keys');

  // The site has no render left today.
  const requests = (await siteCounter(env)).requests;
  await site.put('counter', { day, requests, jobs: 200, bytes: 0 });
  const full = await render();
  assert.equal(full.status, 'error'); assert.equal(full.data.code, 'DAILY_RENDER_BUDGET');
  assert.equal(await rendersToday(env), 0);
  assert.equal((await siteCounter(env)).jobs, 200);
  // The site is out of audio bytes for a render of this size.
  await site.put('counter', { day, requests, jobs: 0, bytes: 2000000000 - 100 });
  assert.equal((await render()).data.code, 'DAILY_RENDER_BUDGET'); assert.equal(await rendersToday(env), 0);

  // The key has used its ten renders: the site counters are left alone.
  await site.put('counter', { day, requests, jobs: 7, bytes: 1000 });
  const hash = await hashKey(key), usage = await keyStore.get('usage:' + hash);
  await keyStore.put('usage:' + hash, { ...usage, day, jobs: 10 });
  const spent = await render();
  assert.equal(spent.data.code, 'KEY_DAILY_JOBS');
  const after = await siteCounter(env);
  assert.equal(after.jobs, 7); assert.equal(after.bytes, 1000);

  // Looking never reserves; a reservation without the flag is the unchanged Aurora behaviour.
  const budget = body => env.BUDGET.get(env.BUDGET.idFromName('daily')).fetch('https://budget/allow', { method: 'POST', body: JSON.stringify(body) });
  for (let look = 0; look < 3; look++) assert.deepEqual(await (await budget({ bytes: 5000, peek: true })).json(), { status: 'available' });
  assert.equal((await siteCounter(env)).jobs, 7);
  assert.deepEqual(await (await budget({ bytes: 5000 })).json(), { status: 'reserved' });
  assert.deepEqual([(await siteCounter(env)).jobs, (await siteCounter(env)).bytes], [8, 6000]);
  assert.equal((await budget({ bytes: 5000, peek: 'yes' })).status, 200); assert.equal((await siteCounter(env)).jobs, 9);
}));

test('a render job that keeps stopping is reported as interrupted, not as a denial', () => withMail(async sent => {
  const env = makeEnv(), key = await buy(env, sent, 'order-interrupted');
  const created = await call(env, key, 'create_project', { axes: { rhythm: { bpm: 120, bars: 1 } } });
  const { workId } = created.data;
  const project = (await call(env, key, 'compose_music', { workId, project: created.data.project, scene: '短句' })).data.project;
  const jobs = env.JOBS;
  env.JOBS = { idFromName: jobs.idFromName, get: () => ({ fetch: async () => { throw new Error('Durable Object exceeded its memory limit and was reset'); } }) };
  const interrupted = await call(env, key, 'render_audio', { workId, project, options: { sampleRate: 16000, bitDepth: 16 } });
  assert.equal(interrupted.status, 'error'); assert.equal(interrupted.data.code, 'GUZHENG_RENDER_INTERRUPTED');
  // Charged once for two attempts, and the next render today is free (guzheng-render-interrupt.test.mjs).
  assert.match(interrupted.data.message, /does not count toward your daily renders/); assert.ok(!interrupted.data.message.includes('memory limit'));
  assert.equal(await rendersToday(env), 1);
  // A job object that answers with a refusal is still a denial.
  env.JOBS = { idFromName: jobs.idFromName, get: () => ({ fetch: async () => Response.json({ error: 'GUZHENG_ACCESS_DENIED' }, { status: 403 }) }) };
  assert.equal((await call(env, key, 'render_audio', { workId, project, options: { sampleRate: 16000, bitDepth: 16 } })).data.code, 'GUZHENG_ACCESS_DENIED');
}));

test('audio belongs to the key that rendered it', { skip: !bank && 'requires the isolated CC0 PCM test bank' }, () => withMail(async sent => {
  const env = makeEnv(), keyA = await buy(env, sent, 'order-A'), keyB = await buy(env, sent, 'order-B');
  const created = await call(env, keyA, 'create_project', { axes: { rhythm: { bpm: 120, bars: 1 } } });
  const { workId } = created.data;
  const project = (await call(env, keyA, 'compose_music', { workId, project: created.data.project, scene: '短句' })).data.project;
  const rendered = await call(env, keyA, 'render_audio', { workId, project, options: { sampleRate: 16000, bitDepth: 16, tailSeconds: 0.5 } });
  assert.equal(rendered.status, 'artifact-ready');
  const { id, bytes, sha256, downloadUrl } = rendered.data;
  assert.equal(downloadUrl, ORIGIN + '/jobs/' + id + '/audio');
  const fetchAudio = (key, suffix = '', headers = {}) => worker.fetch(new Request(downloadUrl + suffix, { headers: { ...(key ? { authorization: 'Bearer ' + key } : {}), ...headers } }), env);
  const mine = await fetchAudio(keyA);
  assert.equal(mine.status, 200);
  const wav = new Uint8Array(await mine.arrayBuffer());
  assert.equal(wav.length, bytes); assert.equal(createHash('sha256').update(wav).digest('hex'), sha256);
  assert.equal((await fetchAudio(null, '/k/' + keyA)).status, 200);
  assert.equal((await fetchAudio(keyB)).status, 403);
  assert.equal((await fetchAudio(null)).status, 401);
  assert.equal((await fetchAudio(keyA, '', { 'x-aurora-private-work': id })).status, 403);
  assert.equal((await call(env, keyB, 'get_render_result', { id })).data.code, 'GUZHENG_ACCESS_DENIED');
  assert.equal((await call(env, keyA, 'get_render_result', { id })).data.sha256, sha256);
  // The download is streamed from storage one chunk at a time, and every chunk is checked before it is sent.
  const stored = objectStorage(env.JOBS, id), record = await stored.get('job');
  assert.ok(record.audioChunks > 2); assert.equal(record.chunkDigests.byteLength, record.audioChunks * 32);
  for (const copy of await Promise.all([fetchAudio(keyA), fetchAudio(keyA)])) {
    assert.equal(copy.headers.get('content-length'), String(bytes));
    assert.equal(createHash('sha256').update(new Uint8Array(await copy.arrayBuffer())).digest('hex'), sha256);
  }
  const download = async () => {
    const response = await fetchAudio(keyA);
    return response.status !== 200 ? response.status : response.arrayBuffer().then(() => 'complete', () => 'cut short');
  };
  const middle = await stored.get('a1'), changed = Uint8Array.from(middle);
  changed[7] ^= 1;
  await stored.put('a1', changed); assert.equal(await download(), 'cut short');
  await stored.put('a1', middle.subarray(1)); assert.equal(await download(), 'cut short');
  await stored.delete('a1'); assert.equal(await download(), 'cut short');
  await stored.put('a1', middle); assert.equal(await download(), 'complete');
  const head = await stored.get('a0'), altered = Uint8Array.from(head);
  altered[50] ^= 1;
  await stored.put('a0', altered); assert.equal(await download(), 403);
  await stored.put('a0', head);
  const last = 'a' + (record.audioChunks - 1), tail = await stored.get(last);
  await stored.delete(last); assert.equal(await download(), 403);
  assert.equal((await call(env, keyA, 'get_render_result', { id })).data.code, 'GUZHENG_ACCESS_DENIED');
  await stored.put(last, tail);
  await stored.put('a' + record.audioChunks, new Uint8Array(1)); assert.equal(await download(), 403);
  await stored.delete('a' + record.audioChunks);
  for (const chunkDigests of [undefined, record.chunkDigests.subarray(1), new Uint8Array(record.chunkDigests.length + 32)]) {
    await stored.put('job', { ...record, chunkDigests }); assert.equal(await download(), 403);
  }
  await stored.put('job', { ...record, expiresAt: Date.now() - 1 }); assert.equal(await download(), 403);
  await stored.put('job', record); assert.equal(await download(), 'complete');
  // The public Aurora job routes on the same object never serve a buyer job.
  const job = env.JOBS.get(env.JOBS.idFromName(id));
  for (const route of ['/audio', '/status', '/project']) assert.equal((await job.fetch('https://job' + route)).status, 403, route);
  assert.deepEqual(await (await hook(env, 'refund', 'order-A')).json(), { status: 'disabled' });
  assert.equal((await fetchAudio(keyA)).status, 403);
  assert.equal((await fetchAudio(null, '/k/' + keyA)).status, 403);
}));
