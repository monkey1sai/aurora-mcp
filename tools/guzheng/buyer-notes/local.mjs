// Loopback only. Real buyer Worker and four DO classes. Simulated namespace,
// storage, limiter, R2 and pre-issued test identities. No payment or mail calls.
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import worker, { AdmissionBudget, GuzhengWorks, KeyStore, RenderJob } from '../../../mcp/guzheng-commerce/buyer-worker.mjs';
import { generateKey, hashKey } from '../../../mcp/licensing/keys.mjs';
import { Storage } from '../../../mcp/test/fake-storage.mjs';

const origin = 'https://buyer.example.test';
function namespace(Type, env) {
  const objects = new Map();
  const storage = name => {
    if (!objects.has(name)) {
      const id = { name, toString: () => createHash('sha256').update(name).digest('hex'),
        equals: other => other?.toString() === id.toString() };
      const store = new Storage();
      objects.set(name, { id, store, instance: new Type({ id, storage: store }, env) });
    }
    return objects.get(name);
  };
  return {
    idFromName: name => storage(name).id,
    get: id => ({ fetch: (url, init) => objects.get(id.name).instance.fetch(new Request(url, init)) }),
    store: name => storage(name).store,
    objects,
  };
}

export async function localBuyer(bank) {
  const env = { PUBLIC_ORIGIN: origin, GUZHENG_PRIVATE_ORIGIN: origin,
    LIMITER: { limit: async () => ({ success: true }) },
    GUZHENG_PRIVATE_SAMPLES: { get: async name => {
      if (!/^[0-9]+-v[0-9]+-rr[0-9]+\.s16le$/.test(name)) throw new Error('Unexpected sample');
      const bytes = await readFile(path.join(bank, name));
      return { size: bytes.length, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) };
    } },
  };
  for (const [name, Type] of Object.entries({ KEYS: KeyStore, BUDGET: AdmissionBudget, JOBS: RenderJob, WORKS: GuzhengWorks })) {
    env[name] = namespace(Type, env);
  }
  const keys = env.KEYS.store('keys');
  const identities = [];
  for (let i = 0; i < 2; i++) {
    const key = generateKey(), hash = await hashKey(key), orderId = randomUUID();
    await keys.put('key:' + hash, { kind: 'buyer', orderId, status: 'active' });
    await keys.put('order:' + orderId, hash);
    identities.push({ key, hash });
  }
  let writes = 0;
  const get = env.WORKS.get;
  const monitored = new Set();
  env.WORKS.get = id => {
    if (!monitored.has(id.name)) {
      monitored.add(id.name);
      const store = env.WORKS.store(id.name), put = store.put.bind(store);
      store.put = async (...args) => { writes++; return put(...args); };
    }
    return get(id);
  };
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const response = await worker.fetch(new Request(origin + req.url, {
        method: req.method, headers: req.headers, body: chunks.length ? Buffer.concat(chunks) : undefined,
      }), env);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch { res.writeHead(500); res.end(); }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  let id = 0;
  const send = (route, who, options = {}) => fetch(base + route, { ...options, redirect: 'error',
    headers: { ...options.headers, authorization: 'Bearer ' + identities[who].key } });
  async function rpc(method, params, who = 0) {
    const response = await send('/mcp', who, { method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
    const text = await response.text();
    if (!response.ok) throw new Error('MCP HTTP ' + response.status);
    const message = JSON.parse(text.split('\n').find(line => line.startsWith('data:'))?.slice(5) ?? text);
    if (message.error) throw new Error(message.error.message);
    return message.result;
  }
  return {
    rpc, writes: () => writes,
    usage: async () => await keys.get('usage:' + identities[0].hash),
    async download(url, who = 0) {
      if (new URL(url).origin !== origin) throw new Error('Unexpected download origin');
      return send(new URL(url).pathname, who);
    },
    close: () => new Promise(resolve => server.close(resolve)),
  };
}
