import { createMcpHandler } from '@modelcontextprotocol/server';
import { createServer } from './server.mjs';
import { validateProject, LIMITS } from '../src/creation/project.js';
import { encodePcmWav, renderPlan, renderProject } from '../src/creation/render.js';
import { extractKey, hashKey } from './licensing/keys.mjs';
import { handleAdmin } from './licensing/admin.mjs';
import { configured } from './licensing/config.mjs';
import { handleInboundEmail } from './licensing/inbound.mjs';
import { handleWebhook, WEBHOOK_PATH, MAX_WEBHOOK_BYTES } from './licensing/webhook.mjs';
import { bindGuzhengWork, guzhengDenied, privateGuzhengAccess, sha256, usesGuzheng } from './guzheng/samples.mjs';
import { guzhengRenderer } from '../src/dsp/guzheng/instrument.js';
export { KeyStore } from './licensing/key-store.mjs';
const UUID = /^[a-f0-9-]{36}$/;
const CHUNK = 65536, TTL = 3600000;
// Body aggregation plus SHA-256 must fit the Worker memory budget.
const CLOUD_BYTES = 32000000;
const DAILY_REQUESTS = 50000, DAILY_JOBS = 200, DAILY_AUDIO_BYTES = 2000000000;
async function budget(env, bytes) {
  const response = await env.BUDGET.get(env.BUDGET.idFromName('daily')).fetch('https://budget/allow', { method:'POST', body:JSON.stringify(bytes === undefined ? {} : {bytes}) });
  return response.ok;
}
function cloudPlan(project, options) { const plan = renderPlan(project, options); if (plan.bytes > CLOUD_BYTES) throw new Error('CLOUD_OUTPUT_LIMIT: choose 24000 Hz, 16-bit or a shorter project; cloud upload limit is 32 MB'); return plan; }
const json = (data, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } });
const keyStore = (env) => env.KEYS.get(env.KEYS.idFromName('keys'));
const keyCall = (env, route, hash) => keyStore(env).fetch('https://keys' + route, { method: 'POST', body: JSON.stringify({ hash }) });
const PRIVATE_OWNER = 'x-aurora-private-owner';
const PRIVATE_JOB = 'guzheng-private';
const PRIVATE_CREATOR_BINDING = 'private-creator-binding';
const privateResponse = () => json({ error: 'GUZHENG_ACCESS_DENIED' }, 403);
const loopback = url => ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
async function revalidateGuzheng(env, hash) {
  const response = await keyCall(env, '/revalidate-guzheng', hash);
  return response.ok && (await response.json())?.ok === true;
}
const KEY_MESSAGE = 'A purchased Aurora key is required. Send Authorization: Bearer <key> or use /mcp/k/<key>.';
const keyRejected = (env, error) => json({ error, message: KEY_MESSAGE, ...(configured(env.PURCHASE_URL) ? { purchaseUrl: env.PURCHASE_URL } : {}) }, 401);
const stub = (env, id) => env.JOBS.get(env.JOBS.idFromName(id));
async function boundedBody(request, maximum) {
  const announced = Number(request.headers.get('content-length')); if (announced > maximum) throw new Error('Request exceeds byte budget');
  const reader = request.body?.getReader(); if (!reader) return new Uint8Array();
  const parts = []; let size = 0, timer;
  const timeout = new Promise((_,reject)=>{timer=setTimeout(()=>{reader.cancel().catch(()=>{});reject(new Error('UPLOAD_TIMEOUT: body exceeded 30 seconds'));},30000);});
  try { for (;;) { const { value, done } = await Promise.race([reader.read(),timeout]); if (done) break; size += value.length; if (size > maximum) { await reader.cancel(); throw new Error('Request exceeds byte budget'); } parts.push(value); } } finally { clearTimeout(timer); }
  const bytes = new Uint8Array(size); let offset = 0; for (const part of parts) { bytes.set(part, offset); offset += part.length; } return bytes;
}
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
  privateAccess(work) {
    return privateGuzhengAccess(work, {
      revalidate: hash => revalidateGuzheng(this.env, hash),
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
  async renderPrivate(request, { id, project, options, origin, plan }, expiresAt) {
    try {
      if (!loopback(new URL(origin)) || !this.ownsPrivateId(id)) throw guzhengDenied();
      const ownerHash = request.headers.get(PRIVATE_OWNER);
      const work = bindGuzhengWork(project, plan, { id, ownerHash, expiresAt });
      const access = this.privateAccess(work);
      const attacks = await access.load(id, ownerHash);
      const result = renderProject(project, options, { renderGuzhengTrack: guzhengRenderer(attacks) });
      const wav = encodePcmWav(result.L, result.R, result.plan.sampleRate, result.plan.bitDepth);
      const info = { id, status: 'artifact-ready', renderer: 'private-local', expiresAt,
        bytes: wav.byteLength, sha256: await sha256(wav), metrics: result.metrics };
      const audioChunks = Math.ceil(wav.byteLength / CHUNK);
      await access.check(id, ownerHash);
      await this.state.storage.transaction(async tx => {
        if (await tx.get('job') || await tx.get(PRIVATE_CREATOR_BINDING)) throw guzhengDenied();
        for (let index = 0; index < audioChunks; index++) {
          const offset = index * CHUNK;
          await tx.put('a' + index, wav.slice(offset, offset + CHUNK));
        }
        await tx.put(PRIVATE_CREATOR_BINDING, { id, ownerHash, sha256: info.sha256 });
        await tx.put('job', { kind: PRIVATE_JOB, privateWork: { id, ownerHash, expiresAt }, info, expiresAt, audioChunks });
        await tx.setAlarm(expiresAt);
      });
      await access.check(id, ownerHash);
      return json(info, 201);
    } catch {
      return privateResponse();
    }
  }
  async readPrivate(request, job, route) {
    try {
      if (request.method !== 'GET' || (route !== '/status' && route !== '/audio')) return privateResponse();
      const work = job.privateWork, id = work?.id, ownerHash = request.headers.get(PRIVATE_OWNER);
      if (!this.ownsPrivateId(id)) throw guzhengDenied();
      const access = this.privateAccess(work);
      await access.check(id, ownerHash);

      // Take the current record and audio from one storage snapshot after access was checked.
      const { info, bytes } = await this.state.storage.transaction(async tx => {
        const { kind, privateWork, expiresAt, info, audioChunks } = await tx.get('job') ?? {};
        const original = await tx.get(PRIVATE_CREATOR_BINDING);
        if (kind !== PRIVATE_JOB || privateWork?.id !== id || privateWork.ownerHash !== ownerHash ||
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
      if (await sha256(bytes) !== info.sha256) throw guzhengDenied();
      await access.check(id, ownerHash);
      if (route === '/status') {
        const { status, renderer, expiresAt, sha256: digest, metrics } = info;
        return json({ id, status, renderer, expiresAt, bytes: bytes.byteLength, sha256: digest, metrics });
      }
      return new Response(bytes, { headers: { 'content-type': 'audio/wav', 'cache-control': 'no-store',
        'x-content-type-options': 'nosniff', 'content-length': String(bytes.byteLength) } });
    } catch {
      return privateResponse();
    }
  }
  async handle(request) {
    const storage = this.state.storage, url = new URL(request.url);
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
      if (job && (job.kind === PRIVATE_JOB || Object.hasOwn(job, 'privateWork') || Object.hasOwn(job, 'info'))) {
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
    if(input.bytes!==undefined && (!Number.isSafeInteger(input.bytes)||input.bytes<44||input.bytes>CLOUD_BYTES))return json({error:'INVALID_RESERVATION'},400);
    return this.state.storage.transaction(async tx=>{
      let counter=await tx.get('counter');if(counter?.day!==day)counter={day,requests:0,jobs:0,bytes:0};
      if(input.bytes===undefined){if(counter.requests>=DAILY_REQUESTS)return json({error:'REQUEST_BUDGET'},429);counter.requests++;}
      else{if(counter.jobs>=DAILY_JOBS||counter.bytes+input.bytes>DAILY_AUDIO_BYTES)return json({error:'RENDER_BUDGET'},429);counter.jobs++;counter.bytes+=input.bytes;}
      await tx.put('counter',counter);return json({status:'reserved'});
    });
  }
}
