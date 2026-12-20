// What a buyer gets, and is charged, when the platform stops an object that renders or stores the audio.
// One object computes and never touches its storage; another one, named by the job ID, stores the audio.
// Most cases drive the real buyer Worker with a scripted object, or hand synthetic audio to the real RenderJob.
// The ones that need a finished recording skip without the private PCM bank; the last one needs the packed Worker.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import worker, { AdmissionBudget, GuzhengWorks, KeyStore, RenderJob } from '../guzheng-commerce/buyer-worker.mjs';
import { privateGuzhengAccess, bindGuzhengWork } from '../guzheng/samples.mjs';
import { digestChunks, wavChunks } from '../guzheng/wav-chunks.mjs';
import { audioBody, handOver } from '../guzheng/render-store.mjs';
import { privateJobCall, privateRoutes } from '../guzheng/private-host.mjs';
import aurora from '../cloud-worker.mjs';
import { hashKey } from '../licensing/keys.mjs';
import { buyerPlayback } from '../../src/creation/guzheng/performance/buyer-score.js';
import { encodePcmWav, renderPlan, renderProject } from '../../src/creation/render.js';
import { guzhengRenderer } from '../../src/dsp/guzheng/instrument.js';
import { Storage } from './fake-storage.mjs';

const config = JSON.parse(readFileSync(new URL('../../wrangler.guzheng.jsonc', import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, ''));
const ORIGIN = config.vars.PUBLIC_ORIGIN, SECRET = 'synthetic-portaly-secret';
const bank = process.env.AURORA_TEST_GUZHENG_DIRECTORY;
const bundle = process.env.GUZHENG_TEST_BUNDLE, miniflareDir = process.env.GUZHENG_TEST_MINIFLARE;
const needsBank = { skip: !bank && 'requires the isolated CC0 PCM test bank' };
const RESET = 'Durable Object exceeded its memory limit and was reset';
const QUICK = { sampleRate: 16000, bitDepth: 16, tailSeconds: 0.5 };
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const today = () => new Date().toISOString().slice(0, 10);

// Transactions of one object run one after another and roll back when they fail, as on Cloudflare.
class AtomicStorage extends Storage {
  transaction(run) {
    const result = (this.tail ?? Promise.resolve()).then(async () => {
      const before = new Map(this.values);
      try { return await run(this); } catch (failure) { this.values = before; throw failure; }
    });
    this.tail = result.catch(() => {});
    return result;
  }
}
function namespace(Class, env) {
  const instances = new Map();
  const identity = hex => ({ toString: () => hex, equals: other => other?.toString() === hex });
  return {
    instances,
    idFromName: name => identity(createHash('sha256').update(String(name)).digest('hex')),
    get(id) {
      const hex = id.toString();
      if (!instances.has(hex)) instances.set(hex, new Class({ id: identity(hex), storage: new AtomicStorage() }, env));
      return { fetch: (input, init) => instances.get(hex).fetch(new Request(input, init)) };
    },
  };
}
function makeEnv() {
  const env = { ...config.vars, PORTALY_WEBHOOK_SECRET: SECRET, RESEND_API_KEY: 'synthetic', OWNER_EMAIL: 'owner@example.test',
    ADMIN_TOKEN: 'synthetic-admin', LIMITER: { limit: async () => ({ success: true }) } };
  Object.assign(env, { KEYS: namespace(KeyStore, env), BUDGET: namespace(AdmissionBudget, env), JOBS: namespace(RenderJob, env), WORKS: namespace(GuzhengWorks, env) });
  env.GUZHENG_PRIVATE_SAMPLES = { get: async name => {
    const bytes = await readFile(path.join(bank, name));
    return { size: bytes.length, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) };
  } };
  return env;
}
const parse = text => { const line = text.split('\n').find(l => l.startsWith('data:')); return JSON.parse(line ? line.slice(5) : text); };
const call = async (env, bearer, name, args = {}) => {
  const response = await worker.fetch(new Request(ORIGIN + '/mcp', { method: 'POST',
    headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }), env);
  const body = parse(await response.text());
  return response.status === 200 ? body.result.structuredContent : { http: response.status, body };
};
const hook = (env, event, orderId) => {
  const data = { id: orderId, productId: config.vars.PORTALY_PRODUCT_ID, customerData: { email: orderId + '@example.test' } };
  return worker.fetch(new Request(ORIGIN + '/hooks/portaly', { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-portaly-signature': createHmac('sha256', SECRET).update(JSON.stringify(data)).digest('hex') },
    body: JSON.stringify({ event, data }) }), env);
};
const storageOf = (binding, name) => { binding.get(binding.idFromName(name)); return binding.instances.get(binding.idFromName(name).toString()).state.storage; };

// Paid orders with a short score each, the counters, and everything written to the log.
const scenario = run => async t => {
  const realFetch = globalThis.fetch, sent = [], log = [];
  for (const level of ['log', 'info', 'warn', 'error']) t.mock.method(console, level, (...parts) => log.push(parts.join(' ')));
  globalThis.fetch = async (_url, init) => { sent.push(JSON.parse(init.body)); return new Response('{}'); };
  try {
    const env = makeEnv();
    const buy = async orderId => {
      assert.deepEqual(await (await hook(env, 'paid', orderId)).json(), { status: 'issued' });
      const bearer = /aur_[A-Za-z0-9_-]{43}/.exec(sent.at(-1).text)[0];
      const { workId, project: empty } = (await call(env, bearer, 'create_project', { axes: { rhythm: { bpm: 120, bars: 1 } } })).data;
      const { project } = (await call(env, bearer, 'compose_music', { workId, project: empty, scene: '短句' })).data;
      const hash = await hashKey(bearer), usage = 'usage:' + hash;
      return { bearer, hash, workId, project,
        render: (options = QUICK) => call(env, bearer, 'render_audio', { workId, project, options }),
        used: async () => (await storageOf(env.KEYS, 'keys').get(usage))?.jobs ?? 0,
        setUsed: async jobs => { const keys = storageOf(env.KEYS, 'keys'); await keys.put(usage, { ...await keys.get(usage), day: today(), jobs }); },
      };
    };
    await run({ env, log, buy, refund: orderId => hook(env, 'refund', orderId),
      site: async () => (await storageOf(env.BUDGET, 'daily').get('counter'))?.jobs ?? 0 }, t);
  } finally { globalThis.fetch = realFetch; }
};

// A scripted computing object. Each entry of `script` answers one compute call; the last entry repeats.
// The result lists the computing objects, and `jobs` the job ID each was asked to store under.
const stop = () => { throw new Error(RESET); };
const ready = id => Response.json({ id, status: 'artifact-ready', bytes: 1, sha256: 'f'.repeat(64) }, { status: 201 });
function scripted(env, script, { status = () => Response.json({ error: 'JOB_EXPIRED_OR_MISSING' }, { status: 404 }) } = {}) {
  const created = Object.assign([], { jobs: [] });
  env.JOBS = { idFromName: env.JOBS.idFromName, get: () => ({ fetch: async (url, init) => {
    const object = init.headers['x-aurora-private-work'];
    if (url.endsWith('/status')) return status(object, created);
    const { id } = JSON.parse(init.body);
    created.push(object); created.jobs.push(id);
    return (script[created.length - 1] ?? script.at(-1))(id);
  } }) };
  return created;
}
const interrupted = answer => {
  assert.equal(answer.status, 'error'); assert.equal(answer.data.code, 'GUZHENG_RENDER_INTERRUPTED');
  // Nothing about the platform or the attempts reaches the buyer.
  assert.doesNotMatch(answer.data.message, /memory|Durable|isolate|reset|[a-f0-9]{8}-[a-f0-9]{4}/i);
  return answer.data.message;
};
const FREE = /does not count toward your daily renders/, COUNTED = /used one daily render/;

test('a stopped computation is made again once by a new object under the same job ID and costs one daily render', scenario(async ({ env, log, buy, site }) => {
  const buyer = await buy('order-retry'), created = scripted(env, [stop, ready]);
  const answer = await buyer.render();
  assert.equal(answer.status, 'artifact-ready');
  const [id] = created.jobs;
  assert.equal(created.length, 2); assert.equal(new Set([...created, id]).size, 3); assert.equal(created.jobs[1], id);
  assert.equal(answer.data.id, id); assert.equal(answer.data.downloadUrl, `${ORIGIN}/jobs/${id}/audio`);
  assert.equal(await buyer.used(), 1); assert.equal(await site(), 1);
  // The platform's reason is in the log, without anything that identifies the buyer or the job.
  const [line, ...rest] = log.filter(entry => entry.includes('guzheng render'));
  assert.equal(rest.length, 0); assert.ok(line.includes(RESET)); assert.match(line, /"attempt":1/);
  for (const secret of [buyer.bearer, buyer.hash, buyer.workId, 'order-retry', id, ...created]) assert.ok(!log.join('\n').includes(secret));
}));

test('what the platform says is cleaned before it is logged', scenario(async ({ env, log, buy }) => {
  const buyer = await buy('order-log');
  scripted(env, [() => { throw Object.assign(new TypeError(`lost ${buyer.bearer} ${buyer.hash} ${buyer.workId} buyer@example.test ${ORIGIN}/mcp/k/${buyer.bearer} ` + 'x y '.repeat(300)),
    { retryable: true, overloaded: false, remote: true, durableObjectReset: true }); }]);
  interrupted(await buyer.render());
  const lines = log.filter(entry => entry.includes('guzheng render'));
  assert.equal(lines.length, 2);
  for (const line of lines) {
    for (const secret of [buyer.bearer, buyer.hash, buyer.workId, 'buyer@example.test', '/mcp/k/']) assert.ok(!line.includes(secret), secret);
    assert.match(line, /TypeError/); assert.match(line, /"retryable":true/); assert.match(line, /"durableObjectReset":true/); assert.ok(line.length < 700);
  }
}));

test('two stops end the request, and the next render that day uses the place already paid for', scenario(async ({ env, buy, site }) => {
  const buyer = await buy('order-twice'), other = await buy('order-other');
  let created = scripted(env, [stop]);
  assert.match(interrupted(await buyer.render()), FREE);
  assert.equal(created.length, 2); assert.equal(await buyer.used(), 1);
  // Another key gets nothing from it.
  created = scripted(env, [ready]);
  assert.equal((await other.render()).status, 'artifact-ready'); assert.equal(await other.used(), 1);
  // The free place works even when the key has no daily render left, and only once.
  await buyer.setUsed(10);
  assert.equal((await buyer.render()).status, 'artifact-ready'); assert.equal(await buyer.used(), 10);
  assert.equal((await buyer.render()).data.code, 'KEY_DAILY_JOBS');
  assert.equal(created.length, 2); assert.equal(await site(), 3);
}));

test('a free place that is interrupted again is given back, up to a daily limit', scenario(async ({ env, buy }) => {
  const buyer = await buy('order-loop'), created = scripted(env, [stop]);
  for (let round = 1; round <= 10; round++) assert.match(interrupted(await buyer.render()), FREE, String(round));
  assert.equal(await buyer.used(), 1);
  // The eleventh uses the last free place and gets no further one.
  assert.match(interrupted(await buyer.render()), COUNTED); assert.equal(await buyer.used(), 1);
  assert.match(interrupted(await buyer.render()), COUNTED); assert.equal(await buyer.used(), 2);
  assert.equal(created.length, 24);
}));

test('parallel renders share one free place once', scenario(async ({ env, buy }) => {
  const buyer = await buy('order-parallel');
  scripted(env, [stop]);
  interrupted(await buyer.render());
  scripted(env, [ready]);
  const answers = await Promise.all(Array.from({ length: 4 }, () => buyer.render()));
  assert.ok(answers.every(answer => answer.status === 'artifact-ready'));
  assert.equal(await buyer.used(), 4);
}));

test('a free place ends with its UTC day', scenario(async ({ env, buy }) => {
  const buyer = await buy('order-day');
  scripted(env, [stop]); interrupted(await buyer.render());
  const budget = storageOf(env.BUDGET, 'daily'), credits = await budget.get('guzheng-credits');
  assert.equal(credits?.day, today());
  await budget.put('guzheng-credits', { ...credits, day: '2000-01-01' });
  scripted(env, [ready]);
  assert.equal((await buyer.render()).status, 'artifact-ready'); assert.equal(await buyer.used(), 2);
}));

test('a full site keeps the free place, and is checked before it', scenario(async ({ env, buy, site }) => {
  const buyer = await buy('order-full');
  scripted(env, [stop]); interrupted(await buyer.render());
  const budget = storageOf(env.BUDGET, 'daily'), counter = await budget.get('counter');
  const created = scripted(env, [ready]);
  await budget.put('counter', { ...counter, jobs: 200 });
  assert.equal((await buyer.render()).data.code, 'DAILY_RENDER_BUDGET'); assert.equal(await site(), 200);
  await budget.put('counter', { ...counter, jobs: 0, bytes: 2000000000 - 100 });
  assert.equal((await buyer.render()).data.code, 'DAILY_RENDER_BUDGET');
  assert.equal(created.length, 0);
  await budget.put('counter', counter);
  assert.equal((await buyer.render()).status, 'artifact-ready'); assert.equal(await buyer.used(), 1); assert.equal(await site(), 2);
}));

test('a refunded order gets no second attempt and cannot use a free place', scenario(async ({ env, buy, refund }) => {
  const buyer = await buy('order-refund');
  const during = scripted(env, [async () => { await refund('order-refund'); return stop(); }, ready]);
  assert.equal((await buyer.render()).data.code, 'GUZHENG_ACCESS_DENIED');
  assert.equal(during.length, 1);
  assert.equal(await storageOf(env.BUDGET, 'daily').get('guzheng-credits'), undefined);

  const later = await buy('order-later');
  scripted(env, [stop]); interrupted(await later.render());
  // Refunded after the request was admitted: the key is checked again before the free place is looked at.
  const created = scripted(env, [ready]), works = env.WORKS;
  env.WORKS = { idFromName: works.idFromName, get: id => ({ fetch: async (...args) => {
    const response = await works.get(id).fetch(...args); await refund('order-later'); return response;
  } }) };
  assert.equal((await later.render()).data.code, 'GUZHENG_ACCESS_DENIED');
  assert.equal(created.length, 0);
  assert.equal((await later.render()).http, 401);
  assert.equal((await storageOf(env.BUDGET, 'daily').get('guzheng-credits')).keys[later.hash].left, 1);
}));

test('a job that answers is never repeated or credited', scenario(async ({ env, buy }) => {
  const buyer = await buy('order-answers');
  let count = 0;
  for (const [status, body, code] of [[403, { error: 'GUZHENG_ACCESS_DENIED' }, 'GUZHENG_ACCESS_DENIED'],
    [422, { error: 'GUZHENG_RENDER_LIMIT', message: 'GUZHENG_RENDER_LIMIT: too many' }, 'GUZHENG_RENDER_LIMIT']]) {
    const created = scripted(env, [() => Response.json(body, { status })]);
    assert.equal((await buyer.render()).data.code, code); assert.equal(created.length, 1); assert.equal(await buyer.used(), ++count);
  }
  assert.equal(await storageOf(env.BUDGET, 'daily').get('guzheng-credits'), undefined);
}));

test('audio that was stored before the connection broke is delivered, not made again', scenario(async ({ env, buy }) => {
  const buyer = await buy('order-stored');
  const first = scripted(env, [stop], { status: id => ready(id) });
  const answer = await buyer.render();
  assert.equal(answer.status, 'artifact-ready'); assert.equal(first.length, 1); assert.equal(answer.data.id, first.jobs[0]); assert.equal(await buyer.used(), 1);
  // The same when only a later look finds the audio.
  const late = scripted(env, [stop], { status: (id, created) => created.length === 2 ? ready(id) : stop() });
  const second = await buyer.render();
  assert.equal(second.status, 'artifact-ready'); assert.equal(second.data.id, late.jobs[0]); assert.equal(late.length, 2);
  assert.equal(await storageOf(env.BUDGET, 'daily').get('guzheng-credits'), undefined);
}));

test('a key store that cannot answer before the second attempt is asked again, then the render is given back', scenario(async ({ env, buy }) => {
  const buyer = await buy('order-keys-down'), keys = env.KEYS;
  let stopped = false, faults = 0;
  const stopping = () => { stopped = true; return stop(); };
  // Faults start once the first computation has stopped. A 503 is as little of an answer as a lost connection.
  const failing = (times, fault) => { stopped = false; faults = 0; env.KEYS = { idFromName: keys.idFromName, instances: keys.instances, get: id => ({ fetch: async (url, init) =>
    stopped && url.endsWith('/revalidate-guzheng') && faults < times ? (faults++, fault()) : keys.get(id).fetch(url, init) }) }; };
  const lost = () => { throw new Error('Network connection lost.'); }, busy = () => Response.json({ error: 'BUSY' }, { status: 503 });
  for (const fault of [lost, busy]) {
    const used = await buyer.used();
    failing(1, fault);
    const twice = scripted(env, [stopping, ready]);
    assert.equal((await buyer.render()).status, 'artifact-ready'); assert.equal(twice.length, 2); assert.equal(await buyer.used(), used + 1);
    failing(Infinity, fault);
    const once = scripted(env, [stopping, ready]);
    assert.match(interrupted(await buyer.render()), FREE); assert.equal(once.length, 1); assert.equal(faults, 2);
    env.KEYS = keys;
    scripted(env, [ready]);
    assert.equal((await buyer.render()).status, 'artifact-ready'); assert.equal(await buyer.used(), used + 2);
  }
}));

test('objects of the previous release that do not know the new routes never look like a denial', scenario(async ({ env, buy }) => {
  const buyer = await buy('order-rollout');
  // What the previous RenderJob answers on a route it does not know.
  const created = scripted(env, [() => Response.json({ error: 'JOB_EXPIRED_OR_MISSING' }, { status: 404 })]);
  assert.match(interrupted(await buyer.render()), FREE); assert.equal(created.length, 2); assert.equal(await buyer.used(), 1);
}));

test('when the free place cannot be recorded the buyer is told the render counted', scenario(async ({ env, log, buy }) => {
  const buyer = await buy('order-unrecorded'), budget = env.BUDGET;
  scripted(env, [stop]);
  env.BUDGET = { idFromName: budget.idFromName, get: id => ({ fetch: async (url, init) => {
    if (JSON.parse(init.body).grant) throw new Error('storage unavailable');
    return budget.get(id).fetch(url, init);
  } }) };
  assert.match(interrupted(await buyer.render()), COUNTED);
  assert.ok(log.some(line => line.includes('storage unavailable')));
  // A budget object still running the previous release knows no free places and answers as it always did.
  env.BUDGET = { idFromName: budget.idFromName, get: id => ({ fetch: (_url, init) => budget.get(id).fetch('https://budget/allow', init) }) };
  assert.match(interrupted(await buyer.render()), COUNTED); assert.equal(await buyer.used(), 2);
  scripted(env, [ready]);
  assert.equal((await buyer.render()).status, 'artifact-ready'); assert.equal(await buyer.used(), 3);
}));

test('the shared admission route is unchanged and the free-place route accepts only complete requests', async () => {
  const storage = new AtomicStorage(), budget = new AdmissionBudget({ storage });
  const ask = async (route, body) => { const r = await budget.fetch(new Request('https://budget' + route, { method: 'POST', body: JSON.stringify(body) })); return [r.status, await r.json()]; };
  const ownerHash = 'a'.repeat(64), day = today();
  assert.deepEqual(await ask('/allow', {}), [200, { status: 'reserved' }]);
  assert.deepEqual(await ask('/allow', { bytes: 5000, grant: true, ownerHash, day }), [200, { status: 'reserved' }]);
  assert.deepEqual(await ask('/allow', { bytes: 5000, peek: true, ownerHash }), [200, { status: 'available' }]);
  assert.deepEqual(await ask('/allow', { bytes: 43 }), [400, { error: 'INVALID_RESERVATION' }]);
  assert.deepEqual([...storage.values], [['counter', { day, requests: 1, jobs: 1, bytes: 5000 }]]);
  for (const body of [{}, { ownerHash }, { bytes: 5000 }, { ownerHash: 'A'.repeat(64), bytes: 5000 }, { ownerHash: [ownerHash], bytes: 5000 }, { ownerHash, bytes: 43 }, { ownerHash, bytes: '5000' },
    { ownerHash, bytes: 32000001 }, { grant: true, day }, { grant: true, ownerHash: '__proto__', day }]) {
    assert.deepEqual(await ask('/guzheng-credit', body), [400, { error: 'INVALID_CREDIT' }], JSON.stringify(body));
  }
  // A render paid for on another day earns nothing today.
  assert.deepEqual(await ask('/guzheng-credit', { ownerHash, grant: true, day: '2000-01-01' }), [200, { status: 'not-credited' }]);
  assert.deepEqual(await ask('/guzheng-credit', { ownerHash, grant: true }), [200, { status: 'not-credited' }]);
  assert.deepEqual(await ask('/guzheng-credit', { ownerHash, bytes: 5000 }), [200, { status: 'available' }]);
  assert.deepEqual([...storage.values], [['counter', { day, requests: 1, jobs: 1, bytes: 5000 }]]);
  assert.deepEqual(await ask('/guzheng-credit', { ownerHash, grant: true, day }), [200, { status: 'credited' }]);
  assert.deepEqual(await ask('/guzheng-credit', { ownerHash, bytes: 5000 }), [200, { status: 'credit-used' }]);
  assert.deepEqual(await ask('/guzheng-credit', { ownerHash, bytes: 5000 }), [200, { status: 'available' }]);
  assert.deepEqual(await storage.get('counter'), { day, requests: 1, jobs: 2, bytes: 10000 });
});

// The reported incident: an object is replaced while it renders and its first write is refused.
// Here the storing object is stopped part way instead. 'caught' is the same failure seen inside the object only;
// 'answer' loses the reply after everything was stored.
function resetWhileStoring(env, deaths, stage = 'write') {
  const jobs = env.JOBS, seen = { compute: [], store: [] };
  env.JOBS = { idFromName: jobs.idFromName, instances: jobs.instances, get: (id, stub = jobs.get(id)) => ({ fetch: (url, init) => {
    const hex = id.toString(), route = new URL(url).pathname.split('/').at(-1);
    seen[route]?.push(hex);
    if (route !== 'store' || seen.store.length > deaths) return stub.fetch(url, init);
    const { storage } = jobs.instances.get(hex).state, put = storage.put.bind(storage);
    return new Promise((resolve, reject) => {
      storage.put = async (name, value) => {
        if (stage === 'answer' || name !== 'a1') return put(name, value);
        const failure = new Error(RESET);
        if (stage === 'write') reject(failure);
        throw failure;
      };
      stub.fetch(url, init).then(stage === 'answer' ? () => reject(new Error('Network connection lost.')) : resolve, reject).finally(() => { storage.put = put; });
    });
  } }) };
  return seen;
}
const download = async (env, buyer, answer) => {
  const response = await worker.fetch(new Request(answer.data.downloadUrl, { headers: { authorization: 'Bearer ' + buyer.bearer } }), env);
  assert.equal(response.status, 200);
  const wav = new Uint8Array(await response.arrayBuffer());
  assert.equal(response.headers.get('content-length'), String(wav.length));
  assert.equal(wav.length, answer.data.bytes); assert.equal(digest(wav), answer.data.sha256);
  return answer.data.sha256;
};

// Synthetic audio of eight chunks, offered to the real storing object the way a computing object does.
const CHUNK = 65536, JOB = '11111111-2222-3333-4444-555555555555';
async function recording(id, pitch = 0.01) {
  const L = Float32Array.from({ length: 80000 }, (_, i) => Math.sin(i * pitch)), audio = wavChunks({ L, R: L }, 48000, 24, CHUNK);
  const { sha256, each } = await digestChunks(audio);
  const info = { id, status: 'artifact-ready', renderer: 'private-local', expiresAt: Date.now() + 3600000, bytes: audio.bytes, sha256, metrics: { peakDb: -1 } };
  return { audio, each, info, whole: encodePcmWav(L, L, 48000, 24) };
}
async function offer(env, buyer, { id = JOB, pitch } = {}) {
  const made = await recording(id, pitch), { audio, each, info } = made;
  const send = (body, signal) => privateJobCall(env, { origin: ORIGIN }, id, buyer.hash, privateRoutes.store, body, signal);
  return { ...made, send, storage: storageOf(env.JOBS, id), give: () => handOver({ info, digests: each, audio, send }) };
}
const statusOf = (env, buyer, id = JOB) => privateJobCall(env, { origin: ORIGIN }, id, buyer.hash, privateRoutes.status);
const audioOf = async (env, buyer, id = JOB) => {
  const response = await privateJobCall(env, { origin: ORIGIN }, id, buyer.hash, privateRoutes.audio);
  return response.ok ? digest(new Uint8Array(await response.arrayBuffer())) : response.status;
};

test('a store that is interrupted is sent the same audio again under the same job ID', scenario(async ({ env, log, buy }) => {
  const buyer = await buy('order-resend'), jobs = env.JOBS;
  for (const [deaths, stage] of [[1, 'write'], [2, 'write'], [2, 'caught']]) {
    const id = crypto.randomUUID(), seen = resetWhileStoring(env, deaths, stage);
    const { give, info, whole, storage } = await offer(env, buyer, { id });
    assert.deepEqual(await give(), info); assert.equal(seen.store.length, deaths + 1);
    assert.equal(new Set(seen.store).size, 1); assert.equal(await audioOf(env, buyer, id), digest(whole));
    assert.equal(storage.values.size, 8 + 2); assert.equal(storage.alarm, info.expiresAt);
    env.JOBS = jobs;
  }
  // Each stop is in the log, without the job, the key or the order.
  const lines = log.filter(line => line.includes('"stage":"store"'));
  assert.equal(lines.length, 5); assert.match(lines[0], /"attempt":1/); assert.ok(lines[0].includes(RESET));
  for (const secret of [buyer.hash, buyer.bearer, 'order-resend']) assert.ok(!log.join('\n').includes(secret));
}));

test('audio that was stored while only the answer was lost is neither written again nor kept twice', scenario(async ({ env, buy }) => {
  const buyer = await buy('order-answer'), jobs = env.JOBS;
  const seen = resetWhileStoring(env, 1, 'answer'), { give, info, storage, whole } = await offer(env, buyer);
  const put = storage.put, writes = [];
  storage.put = async function (name, value) { writes.push(name); return put.call(this, name, value); };
  assert.deepEqual(await give(), info); assert.equal(seen.store.length, 2);
  assert.equal(writes.filter(name => name === 'a0').length, 1); assert.equal(writes.filter(name => name === 'job').length, 1);
  env.JOBS = jobs;
  // A second computation of the same request gets the stored file too, and cannot replace it.
  const again = await offer(env, buyer, { pitch: 0.02 });
  assert.notEqual(again.info.sha256, info.sha256);
  assert.deepEqual(await again.give(), info); assert.equal(await audioOf(env, buyer), digest(whole));
}));

// The 30 s limits on a store that are still running. A Durable Object stays up until its last timer has ended.
function watchLimits(t, after = 30000) {
  const running = new Set(), set = setTimeout, clear = clearTimeout;
  t.mock.method(globalThis, 'setTimeout', (run, ms, ...rest) => {
    if (ms !== 30000) return set(run, ms, ...rest);
    const timer = set(() => { running.delete(timer); run(...rest); }, after);
    running.add(timer); return timer;
  });
  t.mock.method(globalThis, 'clearTimeout', timer => { running.delete(timer); clear(timer); });
  // This kind cannot be cancelled.
  t.mock.method(AbortSignal, 'timeout', ms => {
    const limit = new AbortController(); setTimeout(() => limit.abort(new DOMException('took too long', 'TimeoutError')), ms);
    return limit.signal;
  });
  return running;
}

test('a storing object that never answers, or stops in its answer, is given up and asked again', scenario(async ({ env, log, buy }, t) => {
  const buyer = await buy('order-silent'), running = watchLimits(t, 30);
  const silent = signal => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  const halfway = signal => new Response(new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode('{')); signal.addEventListener('abort', () => controller.error(signal.reason));
  } }), { status: 201 });
  for (const stuck of [silent, halfway]) {
    const id = crypto.randomUUID(), { info, each, audio, send } = await offer(env, buyer, { id });
    let calls = 0;
    assert.deepEqual(await handOver({ info, digests: each, audio, send: (body, signal) => ++calls === 1 ? stuck(signal) : send(body) }), info);
    assert.equal(calls, 2); assert.equal(running.size, 0);
  }
  assert.equal(log.filter(line => line.includes('TimeoutError')).length, 2);
}));

test('however a store ends, its limit ends with it', scenario(async ({ env, buy, refund }, t) => {
  const buyer = await buy('order-limits'), jobs = env.JOBS, running = watchLimits(t);
  const ended = async (deaths, stage) => {
    env.JOBS = jobs;
    const id = crypto.randomUUID(), seen = resetWhileStoring(env, deaths, stage), { info, each, audio, send } = await offer(env, buyer, { id });
    const answer = await handOver({ info, digests: each, audio, send: (...args) => {
      // One store at a time, each with its own limit, and none while waiting to send again.
      assert.equal(running.size, 1); return send(...args);
    } }).then(stored => stored.status, failure => failure.code ?? 'given up');
    assert.equal(running.size, 0, answer);
    return [answer, seen.store.length];
  };
  assert.deepEqual(await ended(0), ['artifact-ready', 1]);
  assert.deepEqual(await ended(1), ['artifact-ready', 2]);
  assert.deepEqual(await ended(2, 'answer'), ['artifact-ready', 3]);
  assert.deepEqual(await ended(3), ['given up', 3]);
  await refund('order-limits');
  assert.deepEqual(await ended(0), ['GUZHENG_ACCESS_DENIED', 1]);
}));

test('a half-written job cannot be read, and is removed when nobody completes it', scenario(async ({ env, buy }) => {
  const buyer = await buy('order-half'), jobs = env.JOBS;
  resetWhileStoring(env, 3);
  const { give, info, storage } = await offer(env, buyer);
  await assert.rejects(give(), failure => failure.code === undefined);
  env.JOBS = jobs;
  assert.deepEqual([...storage.values.keys()], ['a0']); assert.equal((await statusOf(env, buyer)).status, 404); assert.equal(await audioOf(env, buyer), 404);
  assert.equal(storage.alarm, info.expiresAt);
  await env.JOBS.instances.get(env.JOBS.idFromName(JOB).toString()).alarm();
  assert.equal(storage.values.size, 0);
}));

test('a refund or a disabled key while audio is being stored leaves nothing behind', scenario(async ({ env, buy, refund }) => {
  const jobs = env.JOBS;
  for (const [name, at] of [['order-refund-resend', 'resend'], ['order-refund-commit', 'commit']]) {
    const buyer = await buy(name), id = crypto.randomUUID(), seen = resetWhileStoring(env, at === 'resend' ? 1 : 0), { give, storage } = await offer(env, buyer, { id });
    const put = storage.put;
    storage.put = async function (key, value) { if (at === 'commit' ? key === 'job' : key === 'a0') await refund(name); return put.call(this, key, value); };
    await assert.rejects(give(), { code: 'GUZHENG_ACCESS_DENIED' }); assert.equal(seen.store.length, at === 'resend' ? 2 : 1);
    env.JOBS = jobs;
    assert.equal(storage.values.size, 0, at);
    assert.notEqual((await statusOf(env, buyer, id)).status, 200);
  }
}));

test('audio that is altered, short, long or wrongly described is not accepted', scenario(async ({ env, buy }) => {
  const buyer = await buy('order-altered'), { audio, each, info, send, storage, give } = await offer(env, buyer);
  const bytesOf = async (...parts) => new Uint8Array(await new Response(audioBody(...parts)).arrayBuffer());
  const good = await bytesOf(info, each, audio), flipped = Uint8Array.from(good); flipped[good.length - 1000] ^= 1;
  const cases = { flipped, short: good.subarray(0, -1), long: new Uint8Array([...good, 0]), empty: new Uint8Array(), 'no header': good.subarray(4),
    'one chunk short': good.subarray(0, good.length - (info.bytes % CHUNK)), 'digests short': await bytesOf(info, each.subarray(32), audio) };
  for (const [label, change] of Object.entries({ 'other job': { id: crypto.randomUUID() }, 'wrong size': { bytes: info.bytes - 1 }, 'too large': { bytes: 32000001 },
    expired: { expiresAt: Date.now() - 1 }, 'kept too long': { expiresAt: Date.now() + 3600000 * 2 }, 'no metrics': { metrics: undefined }, 'not finished': { status: 'queued' }, 'bad digest': { sha256: 'x' } })) {
    cases[label] = await bytesOf({ ...info, ...change }, each, audio);
  }
  for (const [label, body] of Object.entries(cases)) {
    const response = await send(body);
    assert.equal(response.status, 500, label); assert.equal(storage.values.has('job'), false, label); assert.equal((await statusOf(env, buyer)).status, 404, label);
  }
  // The same object still takes the right audio afterwards.
  assert.deepEqual(await give(), info); assert.equal(await audioOf(env, buyer), info.sha256);
}));

test('only one of two simultaneous stores for a job is accepted', scenario(async ({ env, buy }) => {
  const buyer = await buy('order-race'), one = await offer(env, buyer), two = await offer(env, buyer, { pitch: 0.02 });
  const answers = await Promise.all([one, two].map(({ send, info, each, audio }) => send(audioBody(info, each, audio))));
  assert.deepEqual(answers.map(answer => answer.status), [201, 409]);
  assert.equal(await audioOf(env, buyer), one.info.sha256); assert.equal(one.storage.values.size, 8 + 2);
}));

test('the computing and storing routes answer only the buyer host', scenario(async ({ env, buy }) => {
  const buyer = await buy('order-outside'), { info, each, audio, storage } = await offer(env, buyer), reached = [];
  const body = () => new Response(audioBody(info, each, audio)).arrayBuffer();
  const jobs = env.JOBS, physical = jobs.idFromName(JOB).toString();
  const headers = { 'x-aurora-private-owner': buyer.hash, 'x-aurora-private-work': JOB, 'x-aurora-private-origin': ORIGIN, 'x-aurora-private-object': physical };
  const object = jobs.instances.get(physical), post = async (target, route, changes = {}, url = 'https://job') =>
    (await target.fetch(new Request(url + route, { method: 'POST', headers: { ...headers, ...changes }, body: await body() }))).status;
  for (const route of [privateRoutes.compute, privateRoutes.store]) {
    for (const name of Object.keys(headers)) assert.equal(await post(object, route, { [name]: 'f'.repeat(64) + '0' }), 403, name);
    assert.equal(await post(object, route, {}, 'https://elsewhere.example'), 403);
    assert.equal((await object.fetch(new Request('https://job' + route, { headers }))).status, 403);
    // Aurora's Worker has the same class but no guzheng origin.
    const { GUZHENG_PRIVATE_ORIGIN, ...auroraEnv } = env;
    assert.equal(await post(new RenderJob({ id: jobs.idFromName(JOB), storage: new AtomicStorage() }, auroraEnv), route), 403);
  }
  const spied = { ...env, ASSETS: { fetch: async () => new Response(null, { status: 404 }) }, JOBS: { idFromName: jobs.idFromName, get: () => ({ fetch: async request => { reached.push(new URL(request.url ?? request).pathname); return new Response(null, { status: 404 }); } }) } };
  for (const target of [worker, aurora]) for (const route of [privateRoutes.compute, privateRoutes.store, `/jobs/${JOB}/store`, `/jobs/${JOB}/compute`, `/jobs/${JOB}${privateRoutes.store}`]) {
    const response = await target.fetch(new Request(ORIGIN + route, { method: 'POST', headers: { ...headers, authorization: 'Bearer ' + buyer.bearer }, body: await body() }), spied);
    assert.ok([401, 403, 404].includes(response.status), route + response.status);
  }
  assert.deepEqual(reached, []); assert.equal(storage.values.size, 0);
}));

test('the computing object never touches its storage, and the audio is complete', needsBank, scenario(async ({ env, buy }) => {
  const buyer = await buy('order-computes'), jobs = env.JOBS, computing = [];
  let touched = 0;
  // From the moment it is asked to compute, any use of its own storage fails, as after being replaced.
  env.JOBS = { idFromName: jobs.idFromName, get: id => ({ fetch: (url, init) => {
    const stub = jobs.get(id);
    if (url.endsWith('/compute')) {
      computing.push(id.toString());
      jobs.instances.get(id.toString()).state.storage = new Proxy({}, { get() { touched++; throw new Error('Durable Object reset because its code was updated.'); } });
    }
    return stub.fetch(url, init);
  } }) };
  const answer = await buyer.render();
  assert.equal(answer.status, 'artifact-ready'); assert.equal(touched, 0); assert.equal(computing.length, 1);
  await download(env, buyer, answer); assert.equal(await buyer.used(), 1);
  assert.notEqual(computing[0], jobs.idFromName(answer.data.id).toString());
  // The record is the one the previous release writes and reads, so either release serves the other's audio.
  const project = buyerPlayback(buyer.project), id = crypto.randomUUID();
  const before = await privateJobCall({ ...env, JOBS: jobs }, { origin: ORIGIN }, id, buyer.hash, privateRoutes.create, JSON.stringify({ id, project, options: QUICK }));
  assert.equal(before.status, 201);
  const [was, is] = [id, answer.data.id].map(job => storageOf(jobs, job));
  const shape = async (storage, job) => JSON.parse(JSON.stringify([...storage.values].sort(([a], [b]) => a < b ? -1 : 1))
    .replaceAll(job, 'JOB').replaceAll(jobs.idFromName(job).toString(), 'OBJECT').replaceAll(String((await storage.get('job')).expiresAt), '0').replace(/"renderMs":[\d.]+/, '"renderMs":0'));
  assert.deepEqual(await shape(is, answer.data.id), await shape(was, id)); assert.equal(is.alarm, (await is.get('job')).expiresAt);
}));

test('a store that keeps failing leads to one more computation, then to a free place', needsBank, scenario(async ({ env, buy }) => {
  const buyer = await buy('order-real'), plain = env.JOBS;
  const expected = await download(env, buyer, await buyer.render());
  for (const [deaths, computed] of [[2, 1], [3, 2], [5, 2]]) {
    env.JOBS = plain;
    const used = await buyer.used(), seen = resetWhileStoring(env, deaths), answer = await buyer.render();
    assert.equal(answer.status, 'artifact-ready'); assert.equal(seen.compute.length, computed); assert.equal(seen.store.length, deaths + 1);
    assert.equal(new Set(seen.store).size, 1); assert.equal(seen.store[0], plain.idFromName(answer.data.id).toString());
    assert.equal(await download(env, buyer, answer), expected); assert.equal(await buyer.used(), used + 1);
  }
  env.JOBS = plain;
  const seen = resetWhileStoring(env, 6);
  assert.match(interrupted(await buyer.render()), FREE); assert.equal(seen.compute.length, 2); assert.equal(seen.store.length, 6);
  env.JOBS = plain;
  const used = await buyer.used();
  assert.equal(await download(env, buyer, await buyer.render()), expected); assert.equal(await buyer.used(), used);
  assert.equal((await storageOf(env.BUDGET, 'daily').get('guzheng-credits')).keys[buyer.hash].granted, 1);
}));

test('chunks and digests are exactly those of the whole encoded file', async () => {
  // One sample either side of where a chunk ends, a short one, an empty one and the longest deployed render.
  const lengths = width => [0, 1, 2, ...[1, 2, 7].flatMap(n => { const edge = Math.floor((n * CHUNK - 44) / (2 * width)); return [edge - 1, edge, edge + 1]; }), 16000];
  for (const sampleRate of [16000, 24000, 44100, 48000]) for (const bitDepth of [16, 24]) {
    const longest = sampleRate === 48000 ? [2880000] : sampleRate === 44100 ? [2866500] : [];
    for (const frames of [...lengths(bitDepth / 8), ...longest]) {
      const label = [sampleRate, bitDepth, frames].join(' '), L = new Float32Array(frames), R = new Float32Array(frames);
      for (let i = 0; i < frames; i++) { L[i] = 1.1 * Math.sin(i * 0.7301); R[i] = i % 5 ? Math.cos(i * 1.913) * 0.8 ** (i % 60) : [-0, 1, -1, 1e-9][i % 4]; }
      const whole = encodePcmWav(L, R, sampleRate, bitDepth), audio = wavChunks({ L, R }, sampleRate, bitDepth, CHUNK);
      assert.equal(audio.bytes, whole.length, label); assert.equal(audio.count, Math.ceil(whole.length / CHUNK), label);
      const { sha256, each } = await digestChunks(audio);
      assert.equal(sha256, digest(whole), label); assert.equal(each.length, audio.count * 32, label);
      for (let index = 0; index < audio.count; index++) {
        const piece = audio.chunk(index), expected = whole.subarray(index * CHUNK, (index + 1) * CHUNK);
        assert.ok(Buffer.from(piece.buffer).equals(expected), label + ' chunk ' + index);
        assert.equal(Buffer.from(each.subarray(index * 32, index * 32 + 32)).toString('hex'), digest(expected), label);
      }
    }
  }
  const broken = { L: new Float32Array([0, NaN]), R: new Float32Array(2) };
  await assert.rejects(digestChunks(wavChunks(broken, 48000, 24, CHUNK)), { code: 'NONFINITE_AUDIO' });
  assert.throws(() => wavChunks({ L: new Float32Array(2), R: new Float32Array(1) }, 48000, 24, CHUNK), { code: 'INVALID_AUDIO' });
});

test('a buyer receives exactly the file the shared renderer and encoder make', { ...needsBank, timeout: 600000 }, scenario(async ({ env, buy }) => {
  const buyer = await buy('order-bytes'), project = buyerPlayback(buyer.project), id = 'a'.repeat(8) + '-aaaa-aaaa-aaaa-' + 'a'.repeat(12);
  for (const sampleRate of [16000, 24000, 44100, 48000]) for (const voicing of ['classic', 'natural']) for (const normalize of [false, true]) {
    const options = { sampleRate, voicing, normalize, tailSeconds: 1 };
    const work = bindGuzhengWork(project, renderPlan(project, options), { id, ownerHash: buyer.hash, expiresAt: Date.now() + 60000 });
    const attacks = await privateGuzhengAccess(work, { revalidate: async () => true, read: async name => new Uint8Array(await readFile(path.join(bank, name))) }).load(id, buyer.hash);
    // Without the host-only option: the path Aurora and the local route take.
    const { L, R, metrics } = renderProject(project, options, { renderGuzhengTrack: guzhengRenderer(attacks) });
    for (const bitDepth of [16, 24]) {
      const label = JSON.stringify({ ...options, bitDepth }), whole = encodePcmWav(L, R, sampleRate, bitDepth);
      await buyer.setUsed(0);
      const answer = await buyer.render({ ...options, bitDepth });
      assert.equal(answer.status, 'artifact-ready', label);
      assert.equal(await download(env, buyer, answer), digest(whole), label); assert.equal(answer.data.bytes, whole.length, label);
      assert.deepEqual({ ...answer.data.metrics, renderMs: 0 }, { ...metrics, renderMs: 0 }, label);
    }
  }
}));

// The packed Worker in local workerd. The wrapper aborts objects for real: a storing one while it writes its audio,
// or a computing one as it starts, as many times as the test asks for through /test/<store|compute>/<n>.
// It also counts the calls, and every use of storage by an object that computes. /test/race sends two bodies to one
// storing object at once, as streams from inside the Worker like the computing object does.
const WRAPPER = `
import worker, * as packed from './${bundle ? path.basename(bundle) : ''}';
let left = { store: 0, compute: 0 }, seen = { store: 0, compute: 0, touched: 0 };
export const { AdmissionBudget, GuzhengWorks, KeyStore } = packed;
export class RenderJob extends packed.RenderJob {
  constructor(state, env) {
    const real = state.storage, storage = {}, role = {};
    for (const name of ['get', 'put', 'list', 'delete', 'deleteAll', 'setAlarm', 'transaction']) storage[name] = (...args) => {
      if (role.computes) seen.touched++;
      if (name === 'put' && args[0] === 'a1' && left.store > 0) { left.store--; state.abort('synthetic platform reset'); }
      return real[name](...args);
    };
    super({ id: state.id, storage }, env);
    this.role = role; this.stop = () => state.abort('synthetic platform reset');
  }
  fetch(request) {
    const route = new URL(request.url).pathname.split('/').at(-1);
    if (route in left) seen[route]++;
    if (route === 'compute') { this.role.computes = true; if (left.compute > 0) { left.compute--; this.stop(); } }
    return super.fetch(request);
  }
}
export default { async fetch(request, env, ctx) {
  if (new URL(request.url).pathname === '/test/race') {
    const headers = JSON.parse(request.headers.get('x-test-headers')), split = Number(request.headers.get('x-test-split')), both = new Uint8Array(await request.arrayBuffer());
    return Response.json(await Promise.all([both.subarray(0, split), both.subarray(split)].map(async bytes => {
      let at = 0;
      const body = new ReadableStream({ pull(controller) { controller.enqueue(bytes.slice(at, at += 65536)); if (at >= bytes.length) controller.close(); } });
      const response = await env.JOBS.get(env.JOBS.idFromName(headers['x-aurora-private-work'])).fetch('https://job/guzheng-private/store', { method: 'POST', headers, body });
      return { status: response.status, sha256: (await response.json()).sha256 };
    })));
  }
  const asked = new URL(request.url).pathname.match(/^\\/test\\/(store|compute)\\/(\\d)$/);
  if (asked) { const before = seen; seen = { store: 0, compute: 0, touched: 0 }; left = { store: 0, compute: 0, [asked[1]]: Number(asked[2]) }; return Response.json(before); }
  return worker.fetch(request, env, ctx);
} };`;

test('in real workerd an aborted store is sent again, and each free place is used once', { skip: !(bundle && miniflareDir && bank) && 'requires the packed Worker, Miniflare and the private PCM bank', timeout: 300000 }, async t => {
  const { Miniflare, convertV4MiniflareOptions } = await import(pathToFileURL(path.join(miniflareDir, 'dist/src/index.js')).href);
  const mails = [], ended = [];
  const mf = new Miniflare(convertV4MiniflareOptions({ workers: [{
    name: 'guzheng', tails: ['tail'], modulesRoot: path.dirname(bundle),
    modules: [{ type: 'ESModule', path: path.join(path.dirname(bundle), 'interrupt-test.mjs'), contents: WRAPPER }, { type: 'ESModule', path: bundle }],
    compatibilityDate: config.compatibility_date, compatibilityFlags: config.compatibility_flags,
    durableObjects: Object.fromEntries(config.durable_objects.bindings.map(b => [b.name, { className: b.class_name, useSQLite: true }])),
    r2Buckets: Object.fromEntries(config.r2_buckets.map(b => [b.binding, b.bucket_name])),
    ratelimits: Object.fromEntries(config.ratelimits.map(r => [r.name, { namespace_id: r.namespace_id, simple: r.simple }])),
    bindings: { ...config.vars, PORTALY_WEBHOOK_SECRET: SECRET, RESEND_API_KEY: 'synthetic', ADMIN_TOKEN: 'synthetic-admin', OWNER_EMAIL: 'owner@example.test' },
    outboundService: async request => { mails.push(await request.json()); return Response.json({ id: 'mail' }); },
  }, {
    // Hears of each request once the object that served it has ended.
    name: 'tail', modules: true, compatibilityDate: config.compatibility_date, serviceBindings: { ENDED: async request => { ended.push(...await request.json()); return new Response(); } },
    script: `export default { fetch: () => new Response(), tail: (events, env) => env.ENDED.fetch('http://test/', { method: 'POST',
      body: JSON.stringify(events.map(({ event, outcome }) => new URL(event.request.url).pathname.split('/').at(-1) + ' ' + outcome)) }) };`,
  }] }));
  t.after(() => mf.dispose());
  const samples = await mf.getR2Bucket('GUZHENG_PRIVATE_SAMPLES');
  for (const name of (await readdir(bank)).filter(file => file.endsWith('.s16le'))) await samples.put(name, await readFile(path.join(bank, name)));
  const send = async (route, init) => { const response = await mf.dispatchFetch(ORIGIN + route, init); return { status: response.status, bytes: new Uint8Array(await response.arrayBuffer()) }; };
  const json = ({ bytes }) => parse(new TextDecoder().decode(bytes));
  const data = { id: 'order-abort', productId: config.vars.PORTALY_PRODUCT_ID, customerData: { email: 'abort@example.test' } };
  await send('/hooks/portaly', { method: 'POST', headers: { 'content-type': 'application/json', 'x-portaly-signature': createHmac('sha256', SECRET).update(JSON.stringify(data)).digest('hex') },
    body: JSON.stringify({ event: 'paid', data }) });
  const bearer = /aur_[A-Za-z0-9_-]{43}/.exec(mails.at(-1).text)[0], auth = { authorization: 'Bearer ' + bearer };
  const tool = async (name, args = {}) => json(await send('/mcp', { method: 'POST', headers: { ...auth, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })).result.structuredContent;
  const used = async () => json(await send('/admin/api/list', { headers: { authorization: 'Bearer synthetic-admin' } })).keys[0].today.jobs;
  const { workId, project: empty } = (await tool('create_project', { axes: { rhythm: { bpm: 120, bars: 1 } } })).data;
  const { project } = (await tool('compose_music', { workId, project: empty, scene: '短句' })).data;
  const render = async (aborts, what = 'store') => { await send(`/test/${what}/${aborts}`); return tool('render_audio', { workId, project, options: QUICK }); };
  const counted = async () => json(await send('/test/store/0'));
  const audio = async answer => {
    assert.equal(answer.status, 'artifact-ready');
    const { status, bytes } = await send('/jobs/' + answer.data.id + '/audio', { headers: auth });
    assert.equal(status, 200); assert.equal(bytes.length, answer.data.bytes); assert.equal(digest(bytes), answer.data.sha256);
    return answer.data.sha256;
  };
  const first = await render(0), answered = Date.now();
  // Nothing keeps the computing object up once the buyer has the answer.
  while (!ended.includes('compute ok') && Date.now() < answered + 5000) await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(ended.includes('compute ok'), 'the computing object was still up 5 s after the answer');
  const expected = await audio(first);
  assert.equal(await used(), 1); assert.deepEqual(await counted(), { store: 1, compute: 1, touched: 0 });
  // Stopped while writing: the audio is sent again and computed once.
  for (const aborts of [1, 2]) { assert.equal(await audio(await render(aborts)), expected); assert.deepEqual(await counted(), { store: aborts + 1, compute: 1, touched: 0 }); }
  assert.equal(await used(), 3);
  // Three failed stores, or a computing object that stops, lead to one more computation.
  assert.equal(await audio(await render(3)), expected); assert.deepEqual(await counted(), { store: 4, compute: 2, touched: 0 });
  assert.equal(await audio(await render(1, 'compute')), expected); assert.deepEqual(await counted(), { store: 1, compute: 2, touched: 0 });
  assert.equal(await used(), 5);
  assert.match(interrupted(await render(6)), FREE); assert.deepEqual(await counted(), { store: 6, compute: 2, touched: 0 }); assert.equal(await used(), 6);
  assert.equal(await audio(await render(0)), expected); assert.equal(await used(), 6);
  assert.match(interrupted(await render(2, 'compute')), FREE); assert.equal(await used(), 7);
  assert.equal(await audio(await render(0)), expected); assert.equal(await used(), 7);

  // Two stores for one job at the same time: one is accepted, and its audio is whole.
  const jobs = await mf.getDurableObjectNamespace('JOBS'), hash = await hashKey(bearer);
  for (let round = 0; round < 5; round++) {
    const id = crypto.randomUUID(), [one, two] = await Promise.all([0.01, 0.02].map(pitch => recording(id, pitch)));
    const bodies = await Promise.all([one, two].map(async ({ info, each, audio }) => new Uint8Array(await new Response(audioBody(info, each, audio)).arrayBuffer())));
    const race = async () => json(await send('/test/race', { method: 'POST', body: Buffer.concat(bodies), headers: { 'x-test-split': String(bodies[0].length), 'x-test-headers': JSON.stringify({
      'x-aurora-private-owner': hash, 'x-aurora-private-work': id, 'x-aurora-private-origin': ORIGIN, 'x-aurora-private-object': jobs.idFromName(id).toString() }) } }));
    const sends = await race(), [{ sha256 }] = sends.filter(({ status }) => status === 201);
    assert.deepEqual(sends.map(({ status }) => status).sort(), [201, 409]);
    const { status, bytes } = await send('/jobs/' + id + '/audio', { headers: auth });
    assert.equal(status, 200); assert.equal(digest(bytes), sha256);
    // Sent again one after the other, both are answered with the stored file.
    for (let again = 0; again < 2; again++) assert.ok((await race()).every(answer => answer.status === 409 || answer.status === 201 && answer.sha256 === sha256));
  }

  const budget = await mf.getDurableObjectNamespace('BUDGET'), object = budget.get(budget.idFromName('daily'));
  const ask = async body => (await (await object.fetch('https://budget/guzheng-credit', { method: 'POST', body: JSON.stringify(body) })).json()).status;
  const ownerHash = 'b'.repeat(64), tally = list => Object.fromEntries([...new Set(list)].sort().map(value => [value, list.filter(item => item === value).length]));
  const many = (length, body) => Promise.all(Array.from({ length }, () => ask(body)));
  assert.deepEqual(tally(await many(15, { ownerHash, grant: true, day: today() })), { credited: 10, 'not-credited': 5 });
  assert.deepEqual(tally(await many(25, { ownerHash, bytes: 5000 })), { available: 15, 'credit-used': 10 });
});
