const KEY_PREFIX = 'aur_';
const PATH_KEY = /^\/mcp\/k\/([A-Za-z0-9_-]+)\/?$/;
const encoder = new TextEncoder();

const toBase64Url = (bytes) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const sha256 = async (text) => new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)));

export function generateKey() {
  return KEY_PREFIX + toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function hashKey(key) {
  return [...await sha256(key)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function extractKey(request) {
  const url = new URL(request.url);
  const pathMatch = PATH_KEY.exec(url.pathname);
  if (pathMatch) url.pathname = '/mcp';
  const mcpUrl = url.toString();
  // Buyers paste "Authorization: Bearer <key>" or the bare key into a value field, sometimes one that adds "Bearer" itself.
  const header = /^(?:(?:authorization:\s*|bearer\s+){1,4}(\S+)|(aur_\S+))$/i.exec((request.headers.get('authorization') || '').trim());
  if (header) return { key: header[1] || header[2], source: 'header', mcpUrl };
  if (pathMatch) return { key: pathMatch[1], source: 'path', mcpUrl };
  return { key: null, source: null, mcpUrl };
}

export function normalizeEmail(s) {
  return String(s).trim().toLowerCase();
}

export async function safeEqual(a, b) {
  const [x, y] = await Promise.all([sha256(a), sha256(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}
