// Shared plumbing for cloud render jobs plus the buyer-only guzheng host.
// The host builds every internal request itself: no client header, path or
// body field can choose a caller, a job object or a storage scope.
import { renderPlan } from '../../src/creation/render.js';
import { buyerPlayback, resolvePlayback, spreadChords, buyerVoiceBudget } from '../../src/creation/guzheng/performance/buyer-score.js';
import { BUYER_DAILY_JOBS, BUYER_DAILY_REQUESTS } from '../licensing/key-store.mjs';
import { extractKey, hashKey } from '../licensing/keys.mjs';
import { configured } from '../licensing/config.mjs';
import { guzhengDenied, sha256, usesGuzheng } from './samples.mjs';

// Body aggregation plus SHA-256 must fit the Worker memory budget.
export const CLOUD_BYTES = 32000000;
// Rendering holds about 8 bytes of float audio per frame for a solo piece and 16 for a mix in one 128 MB isolate,
// which other render jobs may share. DEFAULT_FRAMES (60 s at 48 kHz) keeps one render well below that
// and is what applies unless GUZHENG_MAX_RENDER_FRAMES is a whole number of frames from 1 to CLOUD_FRAMES.
// CLOUD_FRAMES (112 s at 48 kHz) is the largest size exercised locally and can never be exceeded.
// A missing or unusable setting therefore gives the cautious limit, never the ceiling.
export const CLOUD_FRAMES = 5400000, DEFAULT_FRAMES = 2880000;
export const frameLimit = env => {
  const raw = env?.GUZHENG_MAX_RENDER_FRAMES;
  const wanted = typeof raw === 'number' ? raw : typeof raw === 'string' && /^[1-9]\d*$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  return Number.isInteger(wanted) && wanted >= 1 && wanted <= CLOUD_FRAMES ? wanted : DEFAULT_FRAMES;
};
const RATES = [16000, 24000, 44100, 48000];
// Longest render (music plus tail) each sample rate allows under the frame limit, in whole seconds.
export const renderLimits = env => {
  const frames = frameLimit(env);
  return { frames, outputBytes: CLOUD_BYTES, maxSeconds: Object.fromEntries(RATES.map(rate => [rate, Math.min(180, Math.floor(frames / rate))])) };
};
export const PRIVATE_OWNER = 'x-aurora-private-owner';
const PRIVATE_WORK = 'x-aurora-private-work';
const PRIVATE_ORIGIN = 'x-aurora-private-origin';
const PRIVATE_OBJECT = 'x-aurora-private-object';
const internalHeaders = [PRIVATE_OWNER, PRIVATE_WORK, PRIVATE_ORIGIN, PRIVATE_OBJECT];
const workId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const objectId = /^[a-f0-9]{64}$/;
const audioPath = /^\/jobs\/([a-f0-9-]{36})\/audio(?:\/k\/([A-Za-z0-9_-]{1,256})\/?)?$/;
// The download with the key in a header is the one address a page of any origin may fetch. Pages opened from a file
// or in a sandbox have the origin "null". The form with the key in the address stays closed to them: a page that can
// fetch can send the header, and addresses are kept in histories and logs.
export const openToPages = path => { const match = audioPath.exec(path); return !!match && match[2] === undefined; };
const mcpPath = /^\/mcp(?:\/k\/[A-Za-z0-9_-]+\/?)?$/;
export const privateRoutes = Object.freeze({
  // One object rendering and storing, as the previous release's host asks for. Remove it with the release after this.
  create: '/guzheng-private/create',
  compute: '/guzheng-private/compute',
  store: '/guzheng-private/store',
  status: '/guzheng-private/status',
  audio: '/guzheng-private/audio',
});
// Render failures a paying caller can act on. Everything else stays an access denial.
export const RENDER_FAILURES = Object.freeze(['GUZHENG_TECHNIQUE_UNAVAILABLE', 'GUZHENG_RENDER_LIMIT', 'RESOURCE_LIMIT', 'NONFINITE_AUDIO']);

const json = (data, status) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } });
const denied = () => json({ error: 'GUZHENG_ACCESS_DENIED' }, 403);
const unavailable = () => json({ error: 'PRIVATE_HOST_UNAVAILABLE' }, 503);
const coded = (code, message) => Object.assign(new Error(message), { code });

// Answers such a download for a page. A browser first asks whether it may send the key: that answer is fixed, so
// nothing is looked up or counted for it. Refusals are readable too, or the page could not say why it has no audio.
// Cookies are never allowed.
export async function answerPage(request, download) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { 'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET', 'access-control-allow-headers': 'authorization', 'access-control-max-age': '600', 'cache-control': 'no-store' } });
  const answer = await download(), response = new Response(answer.body, answer);
  response.headers.set('access-control-allow-origin', '*');
  response.headers.set('access-control-expose-headers', 'content-length, content-disposition');
  return response;
}

export async function boundedBody(request, maximum) {
  const announced = Number(request.headers.get('content-length')); if (announced > maximum) throw new Error('Request exceeds byte budget');
  const reader = request.body?.getReader(); if (!reader) return new Uint8Array();
  const parts = []; let size = 0, timer;
  const timeout = new Promise((_,reject)=>{timer=setTimeout(()=>{reader.cancel().catch(()=>{});reject(new Error('UPLOAD_TIMEOUT: body exceeded 30 seconds'));},30000);});
  try { for (;;) { const { value, done } = await Promise.race([reader.read(),timeout]); if (done) break; size += value.length; if (size > maximum) { await reader.cancel(); throw new Error('Request exceeds byte budget'); } parts.push(value); } } finally { clearTimeout(timer); }
  const bytes = new Uint8Array(size); let offset = 0; for (const part of parts) { bytes.set(part, offset); offset += part.length; } return bytes;
}

export async function budget(env, bytes) {
  const response = await env.BUDGET.get(env.BUDGET.idFromName('daily')).fetch('https://budget/allow', { method:'POST', body:JSON.stringify(bytes === undefined ? {} : {bytes}) });
  return response.ok;
}

const creditCall = (env, body) => env.BUDGET.get(env.BUDGET.idFromName('daily')).fetch('https://budget/guzheng-credit', { method: 'POST', body: JSON.stringify(body) });

// For `wrangler tail`: why a render stopped. The text comes from the platform, so anything shaped like a key,
// hash, job or work ID, address or email is removed, and no score, order or buyer detail is ever added.
export function reportRenderFailure(failure, details) {
  const reason = String(failure?.message ?? failure).replace(/https?:\/\/\S+|\S+@\S+|aur_[\w-]+|[a-f0-9]{8}-[a-f0-9-]{27}|[\w-]{32,}/gi, '[removed]').slice(0, 300);
  const flags = Object.fromEntries(['retryable', 'overloaded', 'remote', 'durableObjectReset'].filter(flag => typeof failure?.[flag] === 'boolean').map(flag => [flag, failure[flag]]));
  console.error('guzheng render stopped ' + JSON.stringify({ ...details, name: String(failure?.name ?? 'unknown').slice(0, 40), reason, ...flags }));
}

export function cloudPlan(project, options) { const plan = renderPlan(project, options); if (plan.bytes > CLOUD_BYTES) throw new Error('CLOUD_OUTPUT_LIMIT: choose 24000 Hz, 16-bit or a shorter project; cloud upload limit is 32 MB'); return plan; }

const keyStore = (env) => env.KEYS.get(env.KEYS.idFromName('keys'));
export const keyCall = (env, route, hash) => keyStore(env).fetch('https://keys' + route, { method: 'POST', body: JSON.stringify({ hash }) });

// With an order ID the key must also be the current buyer key of exactly that order.
export async function revalidateGuzheng(env, hash, orderId) {
  const response = await keyStore(env).fetch('https://keys/revalidate-guzheng', {
    method: 'POST', body: JSON.stringify(orderId === undefined ? { hash } : { hash, orderId }),
  });
  return response.ok && (await response.json())?.ok === true;
}

// Works belong to the paid order, so a re-sent key keeps them and another order never sees them.
export async function buyerCallerId(orderId) {
  if (typeof orderId !== 'string' || !orderId.trim()) return null;
  return sha256(new TextEncoder().encode(JSON.stringify(['guzheng-buyer-caller-v1', orderId])));
}

// The deployed origin comes from a service-side variable only.
function hostScope(env) {
  const origin = env?.GUZHENG_PRIVATE_ORIGIN;
  if (typeof origin !== 'string') return null;
  try {
    const url = new URL(origin);
    const dnsName = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(url.hostname) && /[a-z]/.test(url.hostname);
    if (url.protocol !== 'https:' || origin !== url.origin || !dnsName || url.hostname.endsWith('.localhost')) return null;
    return { origin };
  } catch {
    return null;
  }
}

export function samePrivateScope(left, right) {
  return !!left && !!right && typeof left.origin === 'string' && left.origin === right.origin &&
    typeof left.objectId === 'string' && left.objectId === right.objectId;
}

export function privateObjectScope(env, id, physicalId) {
  const scope = hostScope(env);
  if (!scope || typeof id !== 'string' || !workId.test(id) ||
      typeof physicalId !== 'string' || !objectId.test(physicalId) ||
      env.JOBS.idFromName(id).toString() !== physicalId) return null;
  return { ...scope, objectId: physicalId };
}

export function readPrivateJobRequest(request, env, stateId) {
  if (new URL(request.url).origin !== 'https://job') return null;
  const id = request.headers.get(PRIVATE_WORK);
  const ownerHash = request.headers.get(PRIVATE_OWNER);
  const scope = privateObjectScope(env, id, stateId.toString());
  if (!objectId.test(ownerHash ?? '') || !samePrivateScope(scope, {
    origin: request.headers.get(PRIVATE_ORIGIN),
    objectId: request.headers.get(PRIVATE_OBJECT),
  })) return null;
  return { id, ownerHash, scope };
}

export function privateJobCall(env, scope, id, ownerHash, route, body, signal) {
  const object = env.JOBS.idFromName(id), physicalId = object.toString();
  if (!objectId.test(physicalId)) throw guzhengDenied();
  return env.JOBS.get(object).fetch('https://job' + route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { [PRIVATE_OWNER]: ownerHash, [PRIVATE_WORK]: id, [PRIVATE_ORIGIN]: scope.origin, [PRIVATE_OBJECT]: physicalId },
    body, signal, duplex: 'half',
  });
}

function matchesIngress(request, url, scope) {
  const origin = request.headers.get('origin');
  return url.origin === scope.origin && !url.search && !url.hash &&
    (origin === null || origin === scope.origin || openToPages(url.pathname)) && !internalHeaders.some(name => request.headers.has(name));
}

async function admitted(env, request) {
  return (await env.LIMITER.limit({ key: request.headers.get('cf-connecting-ip') || 'unknown' })).success === true;
}

function requestAdapters(env, scope, ownerHash) {
  const delivery = id => ({
    downloadUrl: scope.origin + '/jobs/' + id + '/audio',
    download: 'GET downloadUrl with the same Authorization header; a web page of any origin can fetch it this way too. Only when a header cannot be sent: open downloadUrl + "/k/<your key>" in a browser; that address contains the key, so never share or publish it. Only the key that rendered this job can fetch it before expiresAt.',
  });
  const limits = renderLimits(env);
  const lengths = Object.entries(limits.maxSeconds).map(([rate, seconds]) => `${seconds} s at ${rate} Hz`).join(', ');
  const full = coded.bind(null, 'DAILY_RENDER_BUDGET', 'DAILY_RENDER_BUDGET: daily render quota reached; retry tomorrow UTC');
  function checkedPlan(project, options) {
    const plan = cloudPlan(project, options);
    if (plan.frames > limits.frames) throw coded('RESOURCE_LIMIT', `RESOURCE_LIMIT: ${plan.seconds.toFixed(1)} s at ${plan.sampleRate} Hz is too long to render here. Longest render including tail: ${lengths}. Lower sampleRate or shorten the piece`);
    return plan;
  }
  const jobStatus = id => privateJobCall(env, scope, id, ownerHash, privateRoutes.status);
  // A new object computes the audio and has the object named by the job ID store it.
  // Refusals are thrown with their code. An error without one means no audio was stored.
  async function renderJob(id, project, options) {
    const response = await privateJobCall(env, scope, crypto.randomUUID(), ownerHash, privateRoutes.compute, JSON.stringify({ id, project, options }));
    if (response.status === 500) throw new Error('the computing object reported a platform failure');
    // An object still running the previous release does not know the route.
    if (response.status === 404) throw new Error('the computing object does not know this request');
    if (response.status === 422) {
      const failure = await response.json().catch(() => null);
      if (RENDER_FAILURES.includes(failure?.error)) throw coded(failure.error, String(failure.message || failure.error).slice(0, 300));
    }
    if (!response.ok) throw guzhengDenied();
    return response.json();
  }
  // True or false as the key store answers, undefined when it gave no answer twice.
  async function stillAllowed() {
    for (let look = 1; look <= 2; look++) {
      const response = await keyCall(env, '/revalidate-guzheng', ownerHash).catch(() => null);
      if (response?.ok || response?.status === 401) return response.ok;
    }
  }
  return {
    buyerLimits: { dailyRenders: BUYER_DAILY_JOBS, dailyRequests: BUYER_DAILY_REQUESTS, retentionSeconds: 3600 },
    validateGuzheng(project, options, groups) {
      const plan = checkedPlan(project, options);
      const { playback, conflicts } = resolvePlayback(spreadChords(project, groups));
      if (conflicts.length) return { plan, conflicts };
      const voiceBudget = buyerVoiceBudget(playback, plan);
      return { plan, conflicts, voiceBudget, ...(voiceBudget.fits ? {} : {
        status: 'render-limit', code: voiceBudget.code, message: voiceBudget.message, renderable: false,
      }) };
    },
    renderMode: `guzheng-cloud: rendered on the server; download the WAV with the same key. Longest render including tail: ${lengths}`,
    renderLimits: limits,
    async renderGuzheng(project, options = {}, ctx, groups) {
      // Refused before any quota is spent.
      const plan = checkedPlan(project, options);
      project = buyerPlayback(project, groups);
      if (!usesGuzheng(project)) throw guzhengDenied();
      const voiceBudget = buyerVoiceBudget(project, plan);
      if (!voiceBudget.fits) throw coded(voiceBudget.code, voiceBudget.message);
      if (!await revalidateGuzheng(env, ownerHash).catch(() => false)) throw guzhengDenied();
      // The shared daily budget is looked at first, so a full site does not cost this key one of its renders.
      // When an interrupted render left this key a place today, the same look uses it and reserves the site budget.
      // peek keeps a budget object of the previous release from reserving anything while a deployment rolls out.
      const day = new Date().toISOString().slice(0, 10);
      const look = await creditCall(env, { ownerHash, bytes: plan.bytes, peek: true });
      if (!look.ok) throw full();
      if ((await look.json()).status !== 'credit-used') {
        const reserved = await keyCall(env, '/reserve-job', ownerHash);
        if (reserved.status === 429) throw coded('KEY_DAILY_JOBS', 'KEY_DAILY_JOBS: daily render quota for this key reached; retry tomorrow UTC');
        if (!reserved.ok) throw guzhengDenied();
        // Only another render taking the last place between the look and this reservation can fail here.
        if (!await budget(env, plan.bytes)) throw full();
      }
      const finished = info => ({ ...info, ...delivery(info.id), resultTool: 'get_render_result' });
      const id = crypto.randomUUID();
      for (let attempt = 1; attempt <= 2; attempt++) {
        // The same key is checked again before a second computation. Both attempts use one reservation.
        // When the key store cannot say, nothing more is computed and the buyer is not told the key is refused.
        const allowed = attempt === 1 || await stillAllowed();
        if (allowed === false) throw guzhengDenied();
        if (!allowed) break;
        const started = Date.now();
        try {
          return finished(await renderJob(id, project, options));
        } catch (failure) {
          if (failure?.code === 'GUZHENG_ACCESS_DENIED' || RENDER_FAILURES.includes(failure?.code)) throw failure;
          // The computing object stopped before answering, or could not get the audio stored. Access was already granted.
          reportRenderFailure(failure, { stage: 'host', attempt, waitedMs: Date.now() - started,
            sampleRate: plan.sampleRate, bitDepth: plan.bitDepth, frames: plan.frames, voicing: plan.voicing });
        }
        // Only the answer may have been lost: audio that is already stored is handed over instead of made again.
        const stored = await jobStatus(id).catch(() => null);
        if (stored?.ok) return finished(await stored.json());
      }
      // No audio and no job ID reached the buyer. Say it is free only when that was recorded.
      const credit = await creditCall(env, { ownerHash, grant: true, day }).then(response => response.json()).catch(failure => {
        reportRenderFailure(failure, { stage: 'credit' });
      });
      const cost = credit?.status === 'credited' ? 'It does not count toward your daily renders: your next render before 00:00 UTC is free' : 'It used one daily render';
      throw coded('GUZHENG_RENDER_INTERRUPTED', `GUZHENG_RENDER_INTERRUPTED: the server stopped twice before this render finished, and no audio was made. ${cost}. Try again later, or use a lower sampleRate or a shorter piece (longest render including tail: ${lengths})`);
    },
    async result(id) {
      if (typeof id !== 'string' || !workId.test(id)) throw coded('INVALID_ARGUMENT', 'Invalid job ID');
      const response = await jobStatus(id);
      if (response.status === 404) throw coded('JOB_EXPIRED_OR_MISSING', 'JOB_EXPIRED_OR_MISSING');
      if (!response.ok) throw guzhengDenied();
      return { ...await response.json(), ...delivery(id) };
    },
  };
}

// A Worker announces the length of a body only when the stream itself knows it. The one from the storing object does
// not, so its content-length would be dropped and nobody could show the size or the progress of a download.
function sizedBody({ body, headers }) {
  const bytes = Number(headers.get('content-length'));
  if (!body || !Number.isSafeInteger(bytes) || bytes < 1 || typeof FixedLengthStream !== 'function') return body;
  const { readable, writable } = new FixedLengthStream(bytes);
  // A source that fails also fails what the buyer reads.
  body.pipeTo(writable).catch(() => {});
  return readable;
}

// Used only by the dedicated buyer ingress. Only a currently active key that this
// store issued for a paid order is admitted; every other key is rejected.
export function createPrivateGuzhengHost(env, { productName = 'Guzheng MCP' } = {}) {
  const scope = hostScope(env);
  const ready = scope && env.KEYS && env.JOBS && env.BUDGET && env.LIMITER;
  const keyRejected = error => json({
    error, message: `A purchased ${productName} key is required. Send Authorization: Bearer <key> or use /mcp/k/<key>.`,
    ...(configured(env.PURCHASE_URL) ? { purchaseUrl: env.PURCHASE_URL } : {}),
  }, 401);
  return Object.freeze({
    async authorize(request) {
      try {
        if (!ready) return unavailable();
        const url = new URL(request.url);
        if (!mcpPath.test(url.pathname) || !matchesIngress(request, url, scope)) return denied();
        if (!await admitted(env, request)) return json({ error: 'RATE_LIMIT' }, 429);
        const { key, mcpUrl } = extractKey(request);
        if (!key) return keyRejected('KEY_REQUIRED');
        const ownerHash = await hashKey(key);
        const verified = await keyCall(env, '/verify', ownerHash);
        if (verified.status === 401) return keyRejected('KEY_INVALID');
        if (verified.status === 429) return json({ error: 'KEY_DAILY_REQUESTS', message: 'Daily request quota for this key reached; retry tomorrow UTC.' }, 429);
        if (!verified.ok) return json({ error: 'KEY_VERIFY_FAILED' }, 503);
        const identity = await verified.json();
        const callerId = identity?.kind === 'buyer' ? await buyerCallerId(identity.orderId) : null;
        if (!callerId) return keyRejected('KEY_INVALID');
        if (!await budget(env)) return json({ error: 'DAILY_REQUEST_BUDGET', message: 'Daily request quota reached; retry tomorrow UTC.' }, 429);
        return { callerId, ownerHash, orderId: identity.orderId, mcpUrl, adapters: requestAdapters(env, scope, ownerHash) };
      } catch {
        return unavailable();
      }
    },
    async getAudio(request) {
      try {
        if (!ready) return unavailable();
        const url = new URL(request.url);
        const [, id, pathKey] = audioPath.exec(url.pathname) ?? [];
        if (request.method !== 'GET' || !workId.test(id ?? '') || !matchesIngress(request, url, scope)) return denied();
        if (!await admitted(env, request)) return json({ error: 'RATE_LIMIT' }, 429);
        // Header forms match the MCP route; the path form lets a browser fetch the WAV.
        const key = extractKey(new Request(scope.origin + '/mcp', { headers: request.headers })).key ?? pathKey;
        if (!key) return keyRejected('KEY_REQUIRED');
        const response = await privateJobCall(env, scope, id, await hashKey(key), privateRoutes.audio);
        // One answer for a wrong key, another caller's job and a missing or expired job.
        if (!response.ok) return denied();
        // Without a name, a file saved from the address with the key would be named after the key.
        const named = new Response(sizedBody(response), response);
        named.headers.set('content-disposition', `inline; filename="guzheng-${id}.wav"`);
        return named;
      } catch {
        return denied();
      }
    },
  });
}
