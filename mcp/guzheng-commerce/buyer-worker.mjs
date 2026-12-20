// Guzheng buyer Worker: Portaly payment notice -> one key per paid order -> dedicated guzheng MCP.
// Purchase and key delivery reuse the Aurora licensing code with this Worker's own storage, so
// orders, keys, usage and works are separate from Aurora. Only keys issued for a paid order are admitted.
import { createMcpHandler } from '@modelcontextprotocol/server';
import { createGuzhengServer } from '../server.mjs';
import { LIMITS } from '../../src/creation/project.js';
import { handleAdmin } from '../licensing/admin.mjs';
import { licensingProfile } from '../licensing/mailer.mjs';
import { handleWebhook, WEBHOOK_PATH, MAX_WEBHOOK_BYTES } from '../licensing/webhook.mjs';
import { answerPage, boundedBody, createPrivateGuzhengHost, openToPages } from '../guzheng/private-host.mjs';
import { buyerWorks } from './buyer-works.mjs';

export { KeyStore } from '../licensing/key-store.mjs';
export { AdmissionBudget, RenderJob } from '../cloud-worker.mjs';
export { GuzhengWorks } from './buyer-works.mjs';

const json = (data, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } });

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url), path = url.pathname;
    // Same-origin pages or non-browser MCP clients. A foreign web Origin may only download audio with the key in a header.
    const origin = request.headers.get('origin');
    if (origin && origin !== url.origin && !openToPages(path)) return json({ error: 'ORIGIN_REJECTED' }, 403);
    // This store admits paid orders only, so the shared admin page cannot mint an owner key here.
    if (path === '/admin/api/owner-key') return json({ error: 'OWNER_KEY_DISABLED', message: '這個服務只接受付款訂單的金鑰。' }, 403);
    const admin = await handleAdmin(request, env); if (admin) return admin;
    if (path === '/health') return json({ status: 'ok', service: 'guzheng-mcp', mcp: '/mcp' });
    if (path === WEBHOOK_PATH) {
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
    const isMcp = path === '/mcp' || path.startsWith('/mcp/k/');
    if (!isMcp && !path.startsWith('/jobs/')) return json({ error: 'NOT_FOUND' }, 404);
    const host = () => createPrivateGuzhengHost(env, { productName: licensingProfile(env).brand });
    if (!isMcp) return openToPages(path) ? answerPage(request, () => host().getAudio(request)) : host().getAudio(request);
    const session = await host().authorize(request);
    if (session instanceof Response) return session;
    const guzhengWorks = buyerWorks(env, session);
    if (!guzhengWorks) return json({ error: 'GUZHENG_WORKS_UNAVAILABLE' }, 503);
    const handler = createMcpHandler(() => createGuzhengServer({ ...session.adapters, guzhengWorks }),
      { legacy: 'stateless', maxRequestBodySize: LIMITS.jsonBytes });
    // A render runs inside this request; let it finish and store its WAV if the client hangs up.
    const handled = handler.fetch(new Request(session.mcpUrl, request));
    ctx?.waitUntil(handled.then(() => undefined, () => undefined));
    return handled;
  },
};
