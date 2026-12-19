// What a buyer gets, and is charged, when the render job object stops before it answers.
// Most cases drive the real buyer Worker with a scripted job object. The ones that need a finished
// recording use the real RenderJob and skip without the private PCM bank; the last one needs the packed Worker.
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
      site: async () => (await storageOf(env.BUDGET, 'daily').get('counter'))?.jobs ?? 0 });
  } finally { globalThis.fetch = realFetch; }
};

// A scripted job object. Each entry of `script` answers one create; the last entry repeats.
const stop = () => { throw new Error(RESET); };
const ready = id => Response.json({ id, status: 'artifact-ready', bytes: 1, sha256: 'f'.repeat(64) }, { status: 201 });
function scripted(env, script, { status = () => Response.json({ error: 'JOB_EXPIRED_OR_MISSING' }, { status: 404 }) } = {}) {
  const created = [];
  env.JOBS = { idFromName: env.JOBS.idFromName, get: () => ({ fetch: async (url, init) => {
    const id = init.headers['x-aurora-private-work'];
    if (url.endsWith('/status')) return status(id, created);
    created.push(id);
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

test('a stopped render is made again once in a new job and costs one daily render', scenario(async ({ env, log, buy, site }) => {
  const buyer = await buy('order-retry'), created = scripted(env, [stop, ready]);
  const answer = await buyer.render();
  assert.equal(answer.status, 'artifact-ready');
  assert.equal(created.length, 2); assert.notEqual(created[0], created[1]);
  assert.equal(answer.data.id, created[1]); assert.equal(answer.data.downloadUrl, `${ORIGIN}/jobs/${created[1]}/audio`);
  assert.equal(await buyer.used(), 1); assert.equal(await site(), 1);
  // The platform's reason is in the log, without anything that identifies the buyer or the job.
  const [line, ...rest] = log.filter(entry => entry.includes('guzheng render'));
  assert.equal(rest.length, 0); assert.ok(line.includes(RESET)); assert.match(line, /"attempt":1/);
  for (const secret of [buyer.bearer, buyer.hash, buyer.workId, 'order-retry', ...created]) assert.ok(!log.join('\n').includes(secret));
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
    [422, { error: 'GUZHENG_RENDER_LIMIT', message: 'GUZHENG_RENDER_LIMIT: too many' }, 'GUZHENG_RENDER_LIMIT'], [404, {}, 'GUZHENG_ACCESS_DENIED']]) {
    const created = scripted(env, [() => Response.json(body, { status })]);
    assert.equal((await buyer.render()).data.code, code); assert.equal(created.length, 1); assert.equal(await buyer.used(), ++count);
  }
  assert.equal(await storageOf(env.BUDGET, 'daily').get('guzheng-credits'), undefined);
}));

test('audio that was stored before the connection broke is delivered, not made again', scenario(async ({ env, buy }) => {
  const buyer = await buy('order-stored');
  const first = scripted(env, [stop], { status: id => ready(id) });
  const answer = await buyer.render();
  assert.equal(answer.status, 'artifact-ready'); assert.deepEqual(first, [answer.data.id]); assert.equal(await buyer.used(), 1);
  // The same when only a later look finds the first job's audio.
  const late = scripted(env, [stop], { status: (id, created) => created.length === 2 && id === created[0] ? ready(id) : stop() });
  const second = await buyer.render();
  assert.equal(second.status, 'artifact-ready'); assert.equal(second.data.id, late[0]); assert.equal(late.length, 2);
  assert.equal(await storageOf(env.BUDGET, 'daily').get('guzheng-credits'), undefined);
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

// The reported incident: the real job object renders, then is reset part way through writing the audio.
// 'caught' is the same failure seen inside the object only; 'answer' loses the reply after everything was stored.
function resetWhileWriting(env, deaths, stage = 'write') {
  const jobs = env.JOBS, started = [];
  env.JOBS = { idFromName: jobs.idFromName, get: id => ({ fetch: (url, init) => {
    const stub = jobs.get(id);
    if (!url.endsWith('/create') || started.push(id.toString()) > deaths) return stub.fetch(url, init);
    const { storage } = jobs.instances.get(id.toString()).state, put = storage.put.bind(storage);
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
  return started;
}
const download = async (env, buyer, answer) => {
  const response = await worker.fetch(new Request(answer.data.downloadUrl, { headers: { authorization: 'Bearer ' + buyer.bearer } }), env);
  assert.equal(response.status, 200);
  const wav = new Uint8Array(await response.arrayBuffer());
  assert.equal(response.headers.get('content-length'), String(wav.length));
  assert.equal(wav.length, answer.data.bytes); assert.equal(digest(wav), answer.data.sha256);
  return answer.data.sha256;
};

test('a job reset while writing its audio is replaced by one that delivers the same file', needsBank, scenario(async ({ env, buy }) => {
  const buyer = await buy('order-real'), plain = env.JOBS;
  const expected = await download(env, buyer, await buyer.render());
  for (const stage of ['write', 'caught']) {
    env.JOBS = plain;
    const used = await buyer.used(), started = resetWhileWriting(env, 1, stage);
    const answer = await buyer.render();
    assert.equal(answer.status, 'artifact-ready', stage); assert.equal(started.length, 2);
    assert.equal(await download(env, buyer, answer), expected); assert.equal(await buyer.used(), used + 1);
    // Nothing of the stopped job stays behind.
    assert.equal(plain.instances.get(started[0]).state.storage.values.size, 0);
  }
  env.JOBS = plain;
  const started = resetWhileWriting(env, 2);
  assert.match(interrupted(await buyer.render()), FREE); assert.equal(started.length, 2);
  env.JOBS = plain;
  const used = await buyer.used();
  assert.equal(await download(env, buyer, await buyer.render()), expected); assert.equal(await buyer.used(), used);
  // Written in full, and only the answer was lost.
  const lost = resetWhileWriting(env, 1, 'answer');
  assert.equal(await download(env, buyer, await buyer.render()), expected); assert.equal(lost.length, 1);
}));

test('chunks and digests are exactly those of the whole encoded file', async () => {
  const CHUNK = 65536;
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

// The packed Worker in local workerd. The wrapper aborts a job object for real while it is writing its audio,
// as many times as the test asks for through /test/abort/<n>.
const WRAPPER = `
import worker, * as packed from './${bundle ? path.basename(bundle) : ''}';
let aborts = 0;
export const { AdmissionBudget, GuzhengWorks, KeyStore } = packed;
export class RenderJob extends packed.RenderJob {
  constructor(state, env) {
    const real = state.storage, storage = {};
    for (const name of ['get', 'put', 'list', 'delete', 'deleteAll', 'setAlarm']) storage[name] = (...args) => real[name](...args);
    storage.transaction = run => real.transaction(tx => run({
      get: name => tx.get(name), list: options => tx.list(options), setAlarm: time => tx.setAlarm(time),
      put: (name, value) => {
        if (name === 'a1' && aborts > 0) { aborts--; state.abort('synthetic platform reset'); }
        return tx.put(name, value);
      },
    }));
    super({ id: state.id, storage }, env);
  }
}
export default { fetch(request, env, ctx) {
  const asked = new URL(request.url).pathname.match(/^\\/test\\/abort\\/(\\d)$/);
  if (asked) { aborts = Number(asked[1]); return new Response('ok'); }
  return worker.fetch(request, env, ctx);
} };`;

test('in real workerd an aborted job is replaced, and each free place is used once', { skip: !(bundle && miniflareDir && bank) && 'requires the packed Worker, Miniflare and the private PCM bank', timeout: 300000 }, async t => {
  const { Miniflare, convertV4MiniflareOptions } = await import(pathToFileURL(path.join(miniflareDir, 'dist/src/index.js')).href);
  const mails = [];
  const mf = new Miniflare(convertV4MiniflareOptions({
    modulesRoot: path.dirname(bundle),
    modules: [{ type: 'ESModule', path: path.join(path.dirname(bundle), 'interrupt-test.mjs'), contents: WRAPPER }, { type: 'ESModule', path: bundle }],
    compatibilityDate: config.compatibility_date, compatibilityFlags: config.compatibility_flags,
    durableObjects: Object.fromEntries(config.durable_objects.bindings.map(b => [b.name, { className: b.class_name, useSQLite: true }])),
    r2Buckets: Object.fromEntries(config.r2_buckets.map(b => [b.binding, b.bucket_name])),
    ratelimits: Object.fromEntries(config.ratelimits.map(r => [r.name, { namespace_id: r.namespace_id, simple: r.simple }])),
    bindings: { ...config.vars, PORTALY_WEBHOOK_SECRET: SECRET, RESEND_API_KEY: 'synthetic', ADMIN_TOKEN: 'synthetic-admin', OWNER_EMAIL: 'owner@example.test' },
    outboundService: async request => { mails.push(await request.json()); return Response.json({ id: 'mail' }); },
  }));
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
  const render = async aborts => { await send('/test/abort/' + aborts); return tool('render_audio', { workId, project, options: QUICK }); };
  const audio = async answer => {
    assert.equal(answer.status, 'artifact-ready');
    const { status, bytes } = await send('/jobs/' + answer.data.id + '/audio', { headers: auth });
    assert.equal(status, 200); assert.equal(bytes.length, answer.data.bytes); assert.equal(digest(bytes), answer.data.sha256);
    return answer.data.sha256;
  };
  const expected = await audio(await render(0));
  assert.equal(await used(), 1);
  assert.equal(await audio(await render(1)), expected); assert.equal(await used(), 2);
  assert.match(interrupted(await render(2)), FREE); assert.equal(await used(), 3);
  assert.equal(await audio(await render(0)), expected); assert.equal(await used(), 3);
  assert.equal(await audio(await render(0)), expected); assert.equal(await used(), 4);

  const budget = await mf.getDurableObjectNamespace('BUDGET'), object = budget.get(budget.idFromName('daily'));
  const ask = async body => (await (await object.fetch('https://budget/guzheng-credit', { method: 'POST', body: JSON.stringify(body) })).json()).status;
  const ownerHash = 'b'.repeat(64), tally = list => Object.fromEntries([...new Set(list)].sort().map(value => [value, list.filter(item => item === value).length]));
  const many = (length, body) => Promise.all(Array.from({ length }, () => ask(body)));
  assert.deepEqual(tally(await many(15, { ownerHash, grant: true, day: today() })), { credited: 10, 'not-credited': 5 });
  assert.deepEqual(tally(await many(25, { ownerHash, bytes: 5000 })), { available: 15, 'credit-used': 10 });
});
