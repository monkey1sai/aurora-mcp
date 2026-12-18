// Buyer works: one Durable Object per paid order. The work UUID only selects a record;
// the order behind the calling key decides which object is reached and who may read it.
import { createGuzhengWorkService } from '../guzheng-performance/index.mjs';
import { buyerCallerId, revalidateGuzheng } from '../guzheng/private-host.mjs';

const OPERATIONS = Object.freeze(['create', 'compose', 'arrange', 'resize', 'current', 'readScore', 'restoreScore', 'writeNotes']);
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const HASH = /^[a-f0-9]{64}$/;
const reply = (body, status) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

function worksObjectId(env, callerId) {
  if (typeof callerId !== 'string' || !HASH.test(callerId) || typeof env.WORKS?.idFromName !== 'function') return null;
  return env.WORKS.idFromName(JSON.stringify(['guzheng-buyer-works-v1', callerId]));
}

// The Worker has just verified this key and learnt its order from the key store.
export function buyerWorks(env, { callerId, ownerHash, orderId }) {
  const id = worksObjectId(env, callerId);
  if (!id || !HASH.test(ownerHash ?? '') || typeof orderId !== 'string' || !orderId.trim()) return null;
  const stub = env.WORKS.get(id);
  return Object.freeze(Object.fromEntries(OPERATIONS.map(operation => [operation, async input => {
    const response = await stub.fetch('https://guzheng-works/' + operation, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ orderId, hash: ownerHash, input }),
    });
    const body = await response.json();
    if (response.ok) return body.value;
    const code = CODE.test(body?.error ?? '') ? body.error : 'GUZHENG_WORK_UNAVAILABLE';
    throw Object.assign(new Error(typeof body?.message === 'string' ? body.message : code), { code });
  }])));
}

export class GuzhengWorks {
  constructor(state, env) { this.state = state; this.env = env; }

  async fetch(request) {
    const url = new URL(request.url), operation = url.pathname.slice(1);
    if (request.method !== 'POST' || url.href !== 'https://guzheng-works/' + operation || !OPERATIONS.includes(operation)) {
      return reply({ error: 'NOT_FOUND' }, 404);
    }
    try {
      const { orderId, hash, input } = await request.json();
      // This object serves one order only, and only while the presented key is that order's active key.
      const callerId = await buyerCallerId(orderId);
      const id = worksObjectId(this.env, callerId);
      if (!id || !this.state.id.equals(id) || typeof hash !== 'string' || !HASH.test(hash)) {
        return reply({ error: 'GUZHENG_WORK_REJECTED' }, 403);
      }
      const work = createGuzhengWorkService({
        storage: this.state.storage,
        resolveCaller: async () => (await revalidateGuzheng(this.env, hash, orderId) ? callerId : null),
      });
      return reply({ value: await work[operation](input) }, 200);
    } catch (failure) {
      const known = typeof failure?.code === 'string' && CODE.test(failure.code);
      return reply(known ? { error: failure.code, message: String(failure.message).slice(0, 300) }
        : { error: 'GUZHENG_WORK_UNAVAILABLE' }, 409);
    }
  }
}
