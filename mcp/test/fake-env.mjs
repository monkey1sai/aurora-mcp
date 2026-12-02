// Fake Durable Object namespace around a real class, shared by licensing tests.
import { Storage } from './fake-storage.mjs';

export const ns = (Cls) => {
  const instances = new Map();
  const instanceFor = (id) => {
    if (!instances.has(id)) { const state = { storage: new Storage() }; instances.set(id, { state, obj: new Cls(state) }); }
    return instances.get(id);
  };
  return { idFromName: (n) => n, get: (id) => ({ fetch: (input, init) => instanceFor(id).obj.fetch(new Request(input, init)) }), instanceFor };
};
