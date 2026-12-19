import { createMcpHandler } from '@modelcontextprotocol/server';
import { createServer } from './server.mjs';
import { validateProject, LIMITS } from '../src/creation/project.js';
import { encodePcmWav, renderProject } from '../src/creation/render.js';
import { extractKey, hashKey } from './licensing/keys.mjs';
import { handleAdmin } from './licensing/admin.mjs';
import { configured } from './licensing/config.mjs';
import { handleInboundEmail } from './licensing/inbound.mjs';
import { handleWebhook, WEBHOOK_PATH, MAX_WEBHOOK_BYTES } from './licensing/webhook.mjs';
import { bindGuzhengWork, guzhengDenied, privateGuzhengAccess, sha256, usesGuzheng } from './guzheng/samples.mjs';
import { guzhengRenderer } from '../src/dsp/guzheng/instrument.js';
import { digestChunks, wavChunks } from './guzheng/wav-chunks.mjs';
import { handOver, readAudio } from './guzheng/render-store.mjs';
import { BUYER_DAILY_JOBS } from './licensing/key-store.mjs';
import { boundedBody, budget, CLOUD_BYTES, cloudPlan, keyCall, PRIVATE_OWNER, privateJobCall, privateObjectScope, privateRoutes,
  readPrivateJobRequest, RENDER_FAILURES, reportRenderFailure, revalidateGuzheng, samePrivateScope } from './guzheng/private-host.mjs';
export { KeyStore } from './licensing/key-store.mjs';
const UUID = /^[a-f0-9-]{36}$/;
const CHUNK = 65536, DIGEST = 32, TTL = 3600000;
const DAILY_REQUESTS = 50000, DAILY_JOBS = 200, DAILY_AUDIO_BYTES = 2000000000;
const json = (data, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } });
const PRIVATE_JOB = 'guzheng-private';
const PRIVATE_HTTPS_JOB = 'guzheng-private-https';
const PRIVATE_CREATOR_BINDING = 'private-creator-binding';
const privateResponse = () => json({ error: 'GUZHENG_ACCESS_DENIED' }, 403);
const loopback = url => ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
const KEY_MESSAGE = 'A purchased Aurora key is required. Send Authorization: Bearer <key> or use /mcp/k/<key>.';
const keyRejected = (env, error) => json({ error, message: KEY_MESSAGE, ...(configured(env.PURCHASE_URL) ? { purchaseUrl: env.PURCHASE_URL } : {}) }, 401);
const stub = (env, id) => env.JOBS.get(env.JOBS.idFromName(id));
export default {
  // Portaly-specific parsing arrives later; until then every order mail lands in pending.
  async email(message, env, ctx) { await handleInboundEmail(message, env, { parse: () => null }); },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // Same-origin website requests or non-browser MCP clients. Never accept a foreign web Origin.
    const origin = request.headers.get('origin');
    if (origin && origin !== url.origin) return json({ error: 'ORIGIN_REJECTED' }, 403);
    const admin = await handleAdmin(request, env); if (admin) return admin;
    if (url.pathname === '/health') return json({ status: 'ok', mcp: '/mcp', render: 'browser-worker', protocol: ['2026-07-28', 'legacy-stateless'] });
    if (url.pathname === '/rooms' || url.pathname.startsWith('/rooms/')) return json({ error: 'BROWSER_CONTROL_LOCAL_ONLY', message: 'Live control uses the loopback Node server. This public endpoint cannot control another visitor.' }, 403);
    if (url.pathname === WEBHOOK_PATH) {
      if (request.method !== 'POST') return json({ error: 'METHOD_NOT_ALLOWED' }, 405);
      if (!env.LIMITER || !env.KEYS) return json({ error: 'LIMITER_AND_KEYS_REQUIRED' }, 503);
      const limit = await env.LIMITER.limit({ key: 'webhook:' + (request.headers.get('cf-connecting-ip') || 'unknown') });
      if (!limit.success) return json({ error: 'RATE_LIMIT' }, 429);
      let bytes;
      try { bytes = await boundedBody(request, MAX_WEBHOOK_BYTES); } catch { return json({ error: 'PAYLOAD_REJECTED' }, 413); }
      // The key mail must still go out if the sender hangs up early.
      const handled = handleWebhook(bytes, request.headers, env);
      ctx?.waitUntil(handled);
      return handled;
    }
    const isMcp = url.pathname === '/mcp' || url.pathname.startsWith('/mcp/k/');
    if (isMcp || url.pathname.startsWith('/jobs/')) {
      if (!env.LIMITER || !env.BUDGET || (isMcp && !env.KEYS)) return json({ error: 'LIMITER_AND_BUDGET_REQUIRED' }, 503);
      const limit = await env.LIMITER.limit({ key: request.headers.get('cf-connecting-ip') || 'unknown' });
      if (!limit.success) return json({ error: 'RATE_LIMIT' }, 429);
    }
    if (isMcp) {
      const { key, mcpUrl } = extractKey(request);
      if (!key) return keyRejected(env, 'KEY_REQUIRED');
      const keyHash = await hashKey(key);
      const verified = await keyCall(env, '/verify', keyHash);
      if (verified.status === 401) return keyRejected(env, 'KEY_INVALID');
      if (verified.status === 429) return json({ error: 'KEY_DAILY_REQUESTS', message: 'Daily request quota for this key reached; retry tomorrow UTC.' }, 429);
      if (!verified.ok) return json({ error: 'KEY_VERIFY_FAILED' }, 503);
      if (!await budget(env)) return json({error:'DAILY_REQUEST_BUDGET',message:'Public daily request quota reached; use local MCP or retry tomorrow UTC.'},429);
      const privateRenderer = loopback(url) && typeof env.GUZHENG_PRIVATE_SAMPLES?.get === 'function';
      const adapter = {
        renderMode: 'browser-worker: user opens renderUrl, renders and uploads public expiring WAV',
        timbreInspection: 'static',
        renderLimits: { ...LIMITS, outputBytes: CLOUD_BYTES, dailyRequests:DAILY_REQUESTS, dailyJobs:DAILY_JOBS, dailyAudioBytes:DAILY_AUDIO_BYTES },
        async render(project, options) {
          validateProject(project); const plan = cloudPlan(project, options), id = crypto.randomUUID();
          const privateJob = usesGuzheng(project);
          if (privateJob && (!privateRenderer || !await revalidateGuzheng(env, keyHash).catch(() => false))) throw guzhengDenied();
          const reserved = await keyCall(env, '/reserve-job', keyHash);
          if (reserved.status === 429) throw new Error('KEY_DAILY_JOBS: daily render quota for this key reached; retry tomorrow UTC');
          if (!reserved.ok) throw new Error('Could not reserve render job for this key');
          if (!await budget(env,plan.bytes)) throw new Error('DAILY_RENDER_BUDGET: public daily render quota reached; use local MCP or retry tomorrow UTC');
          const response = await stub(env, id).fetch('https://job/create', {
            method: 'POST', body: JSON.stringify({ id, project, options, plan, origin: url.origin }),
            ...(privateJob ? { headers: { [PRIVATE_OWNER]: keyHash } } : {}),
          });
          if (privateJob) {
            if (!response.ok) throw guzhengDenied();
            return response.json();
          }
          if (!response.ok) throw new Error('Could not create render job');
          return { id, status: 'queued', renderer: 'user-browser', requiresUserAction: true, renderUrl: url.origin + '/studio.html?job=' + id, resultTool: 'get_render_result', expiresAt: Date.now() + TTL, privacy: 'Unlisted public links; do not upload private material. Job expires after one hour.' };
        },
        async result(id) {
          if (!UUID.test(id)) throw new Error('Invalid job ID');
          const headers = loopback(url) ? { [PRIVATE_OWNER]: keyHash } : undefined;
          const r = await stub(env, id).fetch('https://job/status', { headers });
          const value = await r.json(); if (!r.ok) throw new Error(value.error); return value;
        },
      };
      if (privateRenderer) adapter.renderGuzheng = adapter.render;
      return createMcpHandler(() => createServer(adapter), { legacy: 'stateless', maxRequestBodySize: LIMITS.jsonBytes }).fetch(new Request(mcpUrl, request));
    }
    const m = url.pathname.match(/^\/jobs\/([a-f0-9-]{36})(?:\/(audio|project))?$/);
    if (m) {
      const suffix = m[2] === 'audio' ? '/audio' : m[2] === 'project' ? '/project' : '/project';
      const forwarded = new Request('https://job' + suffix, request);
      forwarded.headers.delete(PRIVATE_OWNER);
      const { key } = extractKey(request);
      if (key && loopback(url)) forwarded.headers.set(PRIVATE_OWNER, await hashKey(key));
      forwarded.headers.delete('authorization');
      return stub(env, m[1]).fetch(forwarded);
    }
    return env.ASSETS.fetch(request);
  },
};
export class RenderJob {
  constructor(state, env) { this.state = state; this.env = env; this.uploading = false; }
  async fetch(request) {
    // Claim before the first await: concurrent PUTs cannot overwrite a completed artifact.
    if (new URL(request.url).pathname === '/audio' && request.method === 'PUT') {
      if (this.uploading) return json({ error: 'UPLOAD_BUSY' }, 409);
      this.uploading = true;
      try { return await this.handle(request); } finally { this.uploading = false; }
    }
    return this.handle(request);
  }
  privateAccess(work, scope) {
    return privateGuzhengAccess(work, {
      revalidate: async hash => {
        if (scope && !samePrivateScope(scope, privateObjectScope(this.env, work.id, this.state.id.toString()))) return false;
        return revalidateGuzheng(this.env, hash);
      },
      read: async (name, length) => {
        const object = await this.env.GUZHENG_PRIVATE_SAMPLES.get(name);
        if (!object || object.size !== length) throw guzhengDenied();
        return new Uint8Array(await object.arrayBuffer());
      },
    });
  }
  ownsPrivateId(id) {
    return typeof id === 'string' && this.env.JOBS.idFromName(id).toString() === this.state.id.toString();
  }
  async renderPrivate(request, { id, project, options, origin, plan }, expiresAt, binding) {
    try {
      const scope = binding?.scope;
      if ((!scope && !loopback(new URL(origin))) || !this.ownsPrivateId(id)) throw guzhengDenied();
      const ownerHash = binding?.ownerHash ?? request.headers.get(PRIVATE_OWNER);
      const kind = scope ? PRIVATE_HTTPS_JOB : PRIVATE_JOB;
      const work = bindGuzhengWork(project, plan, { id, ownerHash, expiresAt });
      const access = this.privateAccess(work, scope);
      let attacks = await access.load(id, ownerHash);
      let result;
      try {
        result = renderProject(project, options, { renderGuzhengTrack: guzhengRenderer(attacks), ...(scope ? { soloInPlace: true } : {}) });
      } catch (failure) {
        // The buyer host has verified this caller, so a score the renderer cannot play is reported as such.
        if (scope && RENDER_FAILURES.includes(failure?.code)) {
          return json({ error: failure.code, message: String(failure.message).slice(0, 300) }, 422);
        }
        throw failure;
      }
      const { metrics } = result;
      // A buyer job encodes one 64 KiB chunk at a time, first to hash it and again to store it, and never holds
      // the whole WAV. Its download is streamed chunk by chunk, so each chunk also gets its own digest.
      // The local route keeps one whole WAV and releases the float channels before it is copied into storage.
      const buyerAudio = scope ? wavChunks(result, result.plan.sampleRate, result.plan.bitDepth, CHUNK) : undefined;
      const wav = scope ? undefined : encodePcmWav(result.L, result.R, result.plan.sampleRate, result.plan.bitDepth);
      result = undefined;
      if (scope) attacks = undefined;
      const digests = scope ? await digestChunks(buyerAudio) : undefined, chunkDigests = digests?.each;
      const info = { id, status: 'artifact-ready', renderer: 'private-local', expiresAt,
        bytes: scope ? buyerAudio.bytes : wav.byteLength, sha256: scope ? digests.sha256 : await sha256(wav), metrics };
      const audioChunks = Math.ceil(info.bytes / CHUNK);
      await access.check(id, ownerHash);
      await this.state.storage.transaction(async tx => {
        if (await tx.get('job') || await tx.get(PRIVATE_CREATOR_BINDING)) throw guzhengDenied();
        for (let index = 0; index < audioChunks; index++) {
          const offset = index * CHUNK;
          // Storage takes its own copy before this put resolves, so the buyer chunk buffer can be used again.
          await tx.put('a' + index, scope ? buyerAudio.chunk(index) : wav.slice(offset, offset + CHUNK));
        }
        const recordedScope = scope ? { scope } : {};
        await tx.put(PRIVATE_CREATOR_BINDING, { id, ownerHash, sha256: info.sha256, ...(scope ? { scope, expiresAt } : {}) });
        await tx.put('job', { kind, ...recordedScope, privateWork: { id, ownerHash, expiresAt, ...recordedScope }, info, expiresAt, audioChunks,
          ...(chunkDigests ? { chunkDigests } : {}) });
        await tx.setAlarm(expiresAt);
      });
      await access.check(id, ownerHash);
      return json(info, 201);
    } catch (failure) {
      // Every refusal here carries a code. Anything else in a buyer job is the platform failing, for example storage.
      if (binding?.scope && typeof failure?.code !== 'string') {
        reportRenderFailure(failure, { stage: 'job' });
        return json({ error: 'GUZHENG_RENDER_INTERRUPTED' }, 500);
      }
      return privateResponse();
    }
  }
  // Buyer audio is computed in one object and stored in another (see guzheng/render-store.mjs).
  // This is the computing one. It must never use this.state.storage, not even to read.
  async computePrivate({ id: jobId, project, options, plan }, { id, ownerHash, scope }) {
    try {
      const expiresAt = Date.now() + TTL;
      let attacks = await this.privateAccess(bindGuzhengWork(project, plan, { id, ownerHash, expiresAt }), scope).load(id, ownerHash);
      let result;
      try {
        result = renderProject(project, options, { renderGuzhengTrack: guzhengRenderer(attacks), soloInPlace: true });
      } catch (failure) {
        // The buyer host has verified this caller, so a score the renderer cannot play is reported as such.
        if (!RENDER_FAILURES.includes(failure?.code)) throw failure;
        return json({ error: failure.code, message: String(failure.message).slice(0, 300) }, 422);
      }
      const { metrics } = result, audio = wavChunks(result, result.plan.sampleRate, result.plan.bitDepth, CHUNK);
      result = attacks = undefined;
      const { sha256, each: digests } = await digestChunks(audio);
      const info = { id: jobId, status: 'artifact-ready', renderer: 'private-local', expiresAt, bytes: audio.bytes, sha256, metrics };
      // The storing object checks the key again before and after it writes.
      return json(await handOver({ info, digests, audio,
        send: (body, signal) => privateJobCall(this.env, scope, jobId, ownerHash, privateRoutes.store, body, signal) }), 201);
    } catch (failure) {
      if (typeof failure?.code === 'string') return privateResponse();
      reportRenderFailure(failure, { stage: 'job' });
      return json({ error: 'GUZHENG_RENDER_INTERRUPTED' }, 500);
    }
  }
  // This is the storing one, named by the job ID. Until its last transaction there is no job record, so a partly
  // written file cannot be read; the same audio sent again overwrites it, or the alarm removes it.
  async storePrivate(body, { id, ownerHash, scope }) {
    if (this.storing) return json({ error: 'STORE_BUSY' }, 409);
    this.storing = true;
    const storage = this.state.storage;
    let recorded = true;
    try {
      const audio = await readAudio(body, CHUNK), { info } = audio, now = Date.now();
      if (info?.id !== id || info.status !== 'artifact-ready' || info.renderer !== 'private-local' ||
          !info.metrics || typeof info.metrics !== 'object' || typeof info.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(info.sha256) ||
          !Number.isSafeInteger(info.bytes) || info.bytes < 44 || info.bytes > CLOUD_BYTES ||
          !Number.isSafeInteger(info.expiresAt) || info.expiresAt <= now || info.expiresAt > now + TTL + 60000) {
        throw new Error('the audio is not described');
      }
      // Audio that is already here was stored by an earlier call whose answer got lost. It stays as it is.
      const job = await storage.get('job'), expiresAt = job ? job.expiresAt : info.expiresAt;
      recorded = !!job;
      const access = this.privateAccess({ id, ownerHash, expiresAt, scope }, scope);
      await access.check(id, ownerHash);
      if (job) {
        await audio.cancel();
        if (job.kind !== PRIVATE_HTTPS_JOB || job.privateWork?.id !== id || job.privateWork.ownerHash !== ownerHash) throw guzhengDenied();
        return json(job.info, 201);
      }
      await storage.setAlarm(expiresAt);
      const chunkDigests = await audio.digests();
      let audioChunks = 0;
      // Storage takes its own copy before this put resolves, so the piece's buffer can be used again.
      for await (const piece of audio.pieces(chunkDigests)) await storage.put('a' + audioChunks++, piece);
      await storage.transaction(async tx => {
        await tx.put(PRIVATE_CREATOR_BINDING, { id, ownerHash, sha256: info.sha256, scope, expiresAt });
        await tx.put('job', { kind: PRIVATE_HTTPS_JOB, scope, privateWork: { id, ownerHash, expiresAt, scope }, info, expiresAt, audioChunks, chunkDigests });
      });
      await access.check(id, ownerHash);
      return json(info, 201);
    } catch (failure) {
      if (typeof failure?.code === 'string') {
        // Refused while this audio was being stored: nothing of it is kept.
        if (!recorded) await storage.deleteAll();
        return privateResponse();
      }
      reportRenderFailure(failure, { stage: 'write' });
      return json({ error: 'GUZHENG_RENDER_INTERRUPTED' }, 500);
    } finally {
      this.storing = false;
    }
  }
  async readPrivate(request, job, route, binding) {
    try {
      if (request.method !== 'GET' || (route !== '/status' && route !== '/audio')) return privateResponse();
      const scope = binding?.scope;
      const kind = scope ? PRIVATE_HTTPS_JOB : PRIVATE_JOB;
      const work = job.privateWork, id = work?.id;
      const ownerHash = binding?.ownerHash ?? request.headers.get(PRIVATE_OWNER);
      if (job.kind !== kind || !this.ownsPrivateId(id) ||
          (scope && (binding.id !== id || !samePrivateScope(job.scope, scope) || !samePrivateScope(work.scope, scope)))) {
        throw guzhengDenied();
      }
      const access = this.privateAccess(work, scope);
      await access.check(id, ownerHash);

      // Take the current record and audio from one storage snapshot after access was checked.
      const { info, bytes, chunkDigests } = await this.state.storage.transaction(async tx => {
        const { kind: currentKind, scope: currentScope, privateWork, expiresAt, info, audioChunks, chunkDigests } = await tx.get('job') ?? {};
        const original = await tx.get(PRIVATE_CREATOR_BINDING);
        if (currentKind !== kind || privateWork?.id !== id || privateWork.ownerHash !== ownerHash ||
            (scope && (!samePrivateScope(currentScope, scope) || !samePrivateScope(privateWork.scope, scope) ||
              !samePrivateScope(original?.scope, scope) || original.expiresAt !== expiresAt)) ||
            !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() ||
            privateWork.expiresAt !== expiresAt || work.expiresAt !== expiresAt ||
            info?.id !== id || info.expiresAt !== expiresAt || info.status !== 'artifact-ready' ||
            info.renderer !== 'private-local' || !info.metrics || typeof info.metrics !== 'object' ||
            !Number.isSafeInteger(info.bytes) || info.bytes < 44 || info.bytes > CLOUD_BYTES ||
            typeof info.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(info.sha256) ||
            original?.id !== id || original.ownerHash !== ownerHash || original.sha256 !== info.sha256 ||
            audioChunks !== Math.ceil(info.bytes / CHUNK)) {
          throw guzhengDenied();
        }
        if (scope) {
          // Buyer job: the audio stays in storage. Only the records and the stored chunk count are checked here.
          if (!(chunkDigests instanceof Uint8Array) || chunkDigests.byteLength !== audioChunks * DIGEST ||
              !((await tx.get('a' + (audioChunks - 1))) instanceof Uint8Array) || await tx.get('a' + audioChunks) !== undefined) {
            throw guzhengDenied();
          }
          return { info, chunkDigests };
        }
        const chunks = await tx.list({ prefix: 'a', limit: audioChunks + 1 });
        if (chunks.size !== audioChunks) throw guzhengDenied();
        const bytes = new Uint8Array(info.bytes);
        for (let index = 0; index < audioChunks; index++) {
          const offset = index * CHUNK;
          const chunk = chunks.get('a' + index);
          if (!(chunk instanceof Uint8Array) || chunk.byteLength !== Math.min(CHUNK, bytes.length - offset)) {
            throw guzhengDenied();
          }
          bytes.set(chunk, offset);
        }
        return { info, bytes };
      });
      if (!scope && await sha256(bytes) !== info.sha256) throw guzhengDenied();
      await access.check(id, ownerHash);
      if (route === '/status') {
        const { status, renderer, expiresAt, sha256: digest, metrics } = info;
        return json({ id, status, renderer, expiresAt, bytes: info.bytes, sha256: digest, metrics });
      }
      const headers = { 'content-type': 'audio/wav', 'cache-control': 'no-store',
        'x-content-type-options': 'nosniff', 'content-length': String(info.bytes) };
      if (!scope) return new Response(bytes, { headers });
      // One chunk is in memory at a time, and each is checked against its digest before it is sent.
      // A chunk that is missing, altered or past the expiry ends the download short of content-length.
      const storage = this.state.storage, total = Math.ceil(info.bytes / CHUNK);
      const verified = async index => {
        const chunk = await storage.get('a' + index);
        if (Date.now() >= info.expiresAt || !(chunk instanceof Uint8Array) ||
            chunk.byteLength !== Math.min(CHUNK, info.bytes - index * CHUNK)) throw guzhengDenied();
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', chunk));
        if (!digest.every((byte, at) => byte === chunkDigests[index * DIGEST + at])) throw guzhengDenied();
        return chunk;
      };
      const first = await verified(0);
      let next = 1;
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(first); if (total === 1) controller.close(); },
        async pull(controller) {
          try {
            controller.enqueue(await verified(next++));
            if (next >= total) controller.close();
          } catch {
            controller.error(new Error('GUZHENG_ACCESS_DENIED'));
          }
        },
      }), { headers });
    } catch {
      return privateResponse();
    }
  }
  // Reached only through the buyer host's own JOBS binding. The request must name this
  // exact object and the deployed origin, and the key must still be an active buyer key.
  async handlePrivateHost(request, route) {
    try {
      const binding = readPrivateJobRequest(request, this.env, this.state.id);
      if (!binding) return privateResponse();
      if (route === privateRoutes.store && request.method === 'POST') return await this.storePrivate(request.body, binding);
      if ((route === privateRoutes.create || route === privateRoutes.compute) && request.method === 'POST') {
        const body = await boundedBody(request, LIMITS.jsonBytes + 2000);
        const { id, project, options = {} } = JSON.parse(new TextDecoder().decode(body));
        if ((id === binding.id) !== (route === privateRoutes.create) || !usesGuzheng(project) || typeof this.env.GUZHENG_PRIVATE_SAMPLES?.get !== 'function') {
          return privateResponse();
        }
        const plan = cloudPlan(project, options);
        if (route === privateRoutes.compute) return await this.computePrivate({ id, project, options, plan }, binding);
        return this.renderPrivate(request, { id, project, options, plan }, Date.now() + TTL, binding);
      }
      if (request.method !== 'GET' || (route !== privateRoutes.status && route !== privateRoutes.audio)) return privateResponse();
      const job = await this.state.storage.get('job');
      if (!job) return json({ error: 'JOB_EXPIRED_OR_MISSING' }, 404);
      return this.readPrivate(request, job, route === privateRoutes.status ? '/status' : '/audio', binding);
    } catch {
      return privateResponse();
    }
  }
  async handle(request) {
    const storage = this.state.storage, url = new URL(request.url);
    if (Object.values(privateRoutes).includes(url.pathname)) return this.handlePrivateHost(request, url.pathname);
    try {
      if (url.pathname === '/create' && request.method === 'POST') {
        if (await storage.get('job')) return json({ error: 'ALREADY_CREATED' }, 409);
        const raw = await boundedBody(request, LIMITS.jsonBytes + 2000), value = JSON.parse(new TextDecoder().decode(raw));
        // The AI cannot measure a browser render beforehand, so quiet output is raised unless it opts out.
        value.options = { normalize: true, ...value.options };
        validateProject(value.project); value.plan = cloudPlan(value.project, value.options); value.expiresAt = Date.now() + TTL; value.status = 'queued';
        if (usesGuzheng(value.project)) return this.renderPrivate(request, value, value.expiresAt);
        // A single SQLite storage value is bounded; split larger project JSON.
        const encoded = new TextEncoder().encode(JSON.stringify(value.project));
        const chunks = Math.ceil(encoded.length / CHUNK);
        for (let i = 0; i < chunks; i++) await storage.put('p' + i, encoded.slice(i * CHUNK, (i + 1) * CHUNK));
        delete value.project; value.projectChunks = chunks; value.projectBytes = encoded.length;
        await storage.put('job', value); await storage.setAlarm(value.expiresAt); return json({ status: 'queued' }, 201);
      }
      const job = await storage.get('job');
      if (job && (job.kind === PRIVATE_JOB || job.kind === PRIVATE_HTTPS_JOB || Object.hasOwn(job, 'scope') ||
          Object.hasOwn(job, 'privateWork') || Object.hasOwn(job, 'info'))) {
        return this.readPrivate(request, job, url.pathname);
      }
      if (!job || job.expiresAt < Date.now() || !Number.isSafeInteger(job.projectChunks) || job.projectChunks < 1) {
        return json({ error: 'JOB_EXPIRED_OR_MISSING' }, 404);
      }
      if (url.pathname === '/status') return json({ status: job.status, expiresAt: job.expiresAt, renderer: 'user-browser', ...(job.status === 'artifact-ready' ? { downloadUrl: job.origin + '/jobs/' + job.id + '/audio', metrics: job.metrics, sha256: job.sha256, bytes: job.audioBytes } : { requiresUserAction: true }) });
      if (url.pathname === '/project') {
        const encoded = new Uint8Array(job.projectBytes); for (let i = 0; i < job.projectChunks; i++) encoded.set(await storage.get('p' + i), i * CHUNK);
        return json({ project: JSON.parse(new TextDecoder().decode(encoded)), options: job.options, status: job.status, expiresAt: job.expiresAt });
      }
      if (url.pathname === '/audio' && request.method === 'PUT') {
        if (job.status === 'artifact-ready') return json({ error: 'ALREADY_RENDERED' }, 409);
        const bytes = await boundedBody(request, CLOUD_BYTES);
        const v = new DataView(bytes.buffer); const tag = (o, s) => s.split('').every((c, i) => bytes[o + i] === c.charCodeAt(0));
        if (bytes.length !== job.plan.bytes || !tag(0,'RIFF') || !tag(8,'WAVE') || !tag(12,'fmt ') || !tag(36,'data') || v.getUint16(20,true)!==1 || v.getUint16(22,true)!==2 || v.getUint32(24,true)!==job.plan.sampleRate || v.getUint16(34,true)!==job.plan.bitDepth || v.getUint32(40,true)!==bytes.length-44) return json({ error: 'INVALID_WAV' }, 400);
        const metadata = request.headers.get('x-aurora-metrics') || ''; if (metadata.length > 5000) return json({ error:'INVALID_METRICS' },400);
        const metrics = metadata ? JSON.parse(atob(metadata)) : {};
        const sha256 = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(x=>x.toString(16).padStart(2,'0')).join('');
        if(job.expiresAt<=Date.now())return json({error:'JOB_EXPIRED_OR_MISSING'},404);
        const chunks = Math.ceil(bytes.length / CHUNK);
        await storage.transaction(async tx=>{
          const current=await tx.get('job');if(!current||current.expiresAt<=Date.now())throw new Error('JOB_EXPIRED_OR_MISSING');
          if(current.status==='artifact-ready')throw new Error('ALREADY_RENDERED');
          for (let i=0;i<chunks;i++) await tx.put('a'+i,bytes.slice(i*CHUNK,(i+1)*CHUNK));
          await tx.put('job',{...job,status:'artifact-ready',audioBytes:bytes.length,audioChunks:chunks,sha256,metrics:{...metrics,source:'user-browser; metadata is client-reported',verifiedWav:{sampleRate:job.plan.sampleRate,bitDepth:job.plan.bitDepth,frames:job.plan.frames}}});
          await tx.setAlarm(job.expiresAt);
        });
        return json({status:'artifact-ready',sha256});
      }
      if (url.pathname === '/audio' && request.method === 'GET') {
        if (job.status !== 'artifact-ready') return json({ error:'AUDIO_NOT_READY' },409);
        let i=0; const stream=new ReadableStream({async pull(controller){if(i>=job.audioChunks){controller.close();return;}controller.enqueue(await storage.get('a'+i++));}});
        return new Response(stream,{headers:{'content-type':'audio/wav','content-disposition':'attachment; filename="aurora.wav"','cache-control':'no-store','x-content-type-options':'nosniff','content-length':String(job.audioBytes)}});
      }
      return json({error:'METHOD_NOT_ALLOWED'},405);
    } catch(e) { return json({error:e.message==='JOB_EXPIRED_OR_MISSING'?'JOB_EXPIRED_OR_MISSING':'INVALID_ARGUMENT',message:e.message},e.message==='JOB_EXPIRED_OR_MISSING'?404:400); }
  }
  async alarm() { await this.state.storage.deleteAll(); }
}
// Serialized reservations bound anonymous writes. Failed jobs retain their
// reservation until the next UTC day, preventing retry-based quota bypass.
export class AdmissionBudget {
  constructor(state) { this.state=state; }
  async fetch(request) {
    const input=await request.json(), day=new Date().toISOString().slice(0,10);
    // Called by the guzheng buyer host only; Aurora always asks for /allow.
    if(new URL(request.url).pathname==='/guzheng-credit')return this.guzhengCredit(input,day);
    if(input.bytes!==undefined && (!Number.isSafeInteger(input.bytes)||input.bytes<44||input.bytes>CLOUD_BYTES))return json({error:'INVALID_RESERVATION'},400);
    return this.state.storage.transaction(async tx=>{
      let counter=await tx.get('counter');if(counter?.day!==day)counter={day,requests:0,jobs:0,bytes:0};
      if(input.bytes===undefined){if(counter.requests>=DAILY_REQUESTS)return json({error:'REQUEST_BUDGET'},429);counter.requests++;}
      else{if(counter.jobs>=DAILY_JOBS||counter.bytes+input.bytes>DAILY_AUDIO_BYTES)return json({error:'RENDER_BUDGET'},429);
        // peek: answer whether a render of this size would fit, without reserving it.
        if(input.peek===true)return json({status:'available'});
        counter.jobs++;counter.bytes+=input.bytes;}
      await tx.put('counter',counter);return json({status:'reserved'});
    });
  }
  // A buyer render that stopped twice without audio was already counted by the key store, which cannot take it back.
  // The place it paid for is kept here instead, until it is used or the UTC day ends.
  // grant records one, at most BUYER_DAILY_JOBS a day for each key. Otherwise this looks at the site budget like peek
  // and, when the key has a place, uses it and reserves the site budget in the same transaction.
  async guzhengCredit({ ownerHash, bytes, grant, day: paidOn }, day) {
    if (typeof ownerHash !== 'string' || !/^[a-f0-9]{64}$/.test(ownerHash) ||
        (grant !== true && (!Number.isSafeInteger(bytes) || bytes < 44 || bytes > CLOUD_BYTES))) return json({ error: 'INVALID_CREDIT' }, 400);
    return this.state.storage.transaction(async tx => {
      let credits = await tx.get('guzheng-credits');
      if (credits?.day !== day) credits = { day, keys: {} };
      const { left, granted } = credits.keys[ownerHash] ?? { left: 0, granted: 0 };
      if (grant === true) {
        if (paidOn !== day || granted >= BUYER_DAILY_JOBS) return json({ status: 'not-credited' });
        credits.keys[ownerHash] = { left: left + 1, granted: granted + 1 };
        await tx.put('guzheng-credits', credits);
        return json({ status: 'credited' });
      }
      let counter = await tx.get('counter');
      if (counter?.day !== day) counter = { day, requests: 0, jobs: 0, bytes: 0 };
      if (counter.jobs >= DAILY_JOBS || counter.bytes + bytes > DAILY_AUDIO_BYTES) return json({ error: 'RENDER_BUDGET' }, 429);
      if (left < 1) return json({ status: 'available' });
      credits.keys[ownerHash] = { left: left - 1, granted };
      await tx.put('guzheng-credits', credits);
      await tx.put('counter', { ...counter, jobs: counter.jobs + 1, bytes: counter.bytes + bytes });
      return json({ status: 'credit-used' });
    });
  }
}
