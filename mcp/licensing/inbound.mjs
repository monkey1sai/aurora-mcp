// Inbound order-notification email pipeline (format-independent). The handler never throws and
// never rejects: every mail ends as issued/duplicate or a pending item plus an owner notification.
import { issueAndDeliver } from './deliver.mjs';
import { notifyOwner } from './mailer.mjs';
import { normalizeEmail } from './keys.mjs';

const MAX_RAW = 1_000_000;
const PLACEHOLDER = 'set-before-deploy';
const configured = (v) => typeof v === 'string' && v.trim() !== '' && v.trim() !== PLACEHOLDER;

// ---- MIME decoding ----------------------------------------------------------------------------
const toBinary = (bytes) => { let s = ''; for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192)); return s; };
const toBytes = (bin) => Uint8Array.from(bin, (c) => c.charCodeAt(0) & 255);
const decodeCharset = (bytes, charset) => {
  try { return new TextDecoder((charset || 'utf-8').toLowerCase()).decode(bytes); } catch { return new TextDecoder('utf-8').decode(bytes); }
};
const fromBinary = (bin, charset) => decodeCharset(toBytes(bin), charset);

function splitMessage(bin) {
  const m = bin.match(/\r?\n\r?\n/);
  const head = m ? bin.slice(0, m.index) : bin;
  const body = m ? bin.slice(m.index + m[0].length) : '';
  const headers = {}, counts = {};
  for (const line of head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) { const k = line.slice(0, i).trim().toLowerCase(); counts[k] = (counts[k] || 0) + 1; if (!(k in headers)) headers[k] = line.slice(i + 1).trim(); }
  }
  return { headers, body, counts };
}

function decodeWords(value) {
  const joined = value.replace(/(\?=)\s+(=\?)/g, '$1$2');
  return joined.replace(/=\?([^?\s]+)\?([bBqQ])\?([^?\s]*)\?=/g, (_, charset, enc, data) => {
    try {
      if (enc.toLowerCase() === 'b') return decodeCharset(toBytes(atob(data)), charset.split('*')[0]);
      return decodeCharset(decodeQuoted(data.replace(/_/g, ' ')), charset.split('*')[0]);
    } catch { return data; }
  });
}
const headerText = (v) => decodeWords(fromBinary(v || '', 'utf-8'));

function decodeQuoted(s) {
  const clean = s.replace(/=\r?\n/g, '');
  const out = [];
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i];
    if (c === '=' && /^[0-9a-fA-F]{2}$/.test(clean.slice(i + 1, i + 3))) { out.push(parseInt(clean.slice(i + 1, i + 3), 16)); i += 2; }
    else out.push(clean.charCodeAt(i) & 255);
  }
  return Uint8Array.from(out);
}

const param = (value, name) => {
  const m = String(value || '').match(new RegExp(name + '\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))', 'i'));
  return m ? (m[1] ?? m[2]) : undefined;
};

function partBytes(part) {
  const enc = (part.headers['content-transfer-encoding'] || '').trim().toLowerCase();
  if (enc === 'base64') { try { return toBytes(atob(part.body.replace(/[^A-Za-z0-9+/=]/g, ''))); } catch { return new Uint8Array(); } }
  if (enc === 'quoted-printable') return decodeQuoted(part.body);
  return toBytes(part.body);
}
const partText = (part) => decodeCharset(partBytes(part), param(part.headers['content-type'], 'charset'));
const stripHtml = (html) => html
  .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
  .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, '\n')
  .replace(/<[^>]*>/g, ' ')
  .replace(/&nbsp;/gi, ' ').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;/g, "'").replace(/&amp;/gi, '&')
  .replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

// Collect leaf bodies in document order: {plain, html} first-found of each kind.
function collect(part, found, depth = 0) {
  const type = (part.headers['content-type'] || 'text/plain').split(';')[0].trim().toLowerCase();
  if (type.startsWith('multipart/') && depth < 8) {
    const boundary = param(part.headers['content-type'], 'boundary');
    if (!boundary) return;
    const pieces = part.body.split('--' + boundary);
    for (const piece of pieces.slice(1)) {
      if (piece.startsWith('--')) break;
      collect(splitMessage(piece.replace(/^\r?\n/, '')), found, depth + 1);
    }
  } else if (type === 'text/plain') { if (found.plain === undefined) found.plain = partText(part); }
  else if (type === 'text/html') { if (found.html === undefined) found.html = partText(part); }
}

export function decodeMessage(raw) {
  const root = splitMessage(toBinary(raw));
  const found = {};
  collect(root, found);
  const text = found.plain !== undefined ? found.plain : found.html !== undefined ? stripHtml(found.html) : '';
  return { from: headerText(root.headers.from), fromRaw: root.headers.from || '', fromCount: root.counts.from || 0, subject: headerText(root.headers.subject), text };
}

// ---- Sender policy ----------------------------------------------------------------------------
// Address from the RAW From value (never the encoded-word-decoded one): quoted strings and
// comments are removed first, then exactly one <addr> (or a bare addr-spec) must remain.
const ADDR = /^[^\s@<>(),;:"\\]+@[^\s@<>(),;:"\\]+$/;
export function addressOf(raw) {
  let v = String(raw || '').replace(/"(?:[^"\\]|\\.)*"/g, ' ');
  for (let prev; prev !== v;) { prev = v; v = v.replace(/\([^()]*\)/g, ' '); }
  const groups = v.match(/<[^<>]*>/g) || [];
  let addr;
  if (groups.length === 1) {
    const outside = v.replace(groups[0], ' ');
    if (/[<>@,;]/.test(outside)) return null;
    addr = groups[0].slice(1, -1).trim();
  } else if (groups.length === 0 && !/[<>]/.test(v)) addr = v.trim();
  else return null;
  return ADDR.test(addr) ? normalizeEmail(addr) : null;
}

// Header From must be ORDER_SENDER; the envelope sender must be ORDER_SENDER or the owner's
// forwarding mailbox. Task 8 may tighten this with authentication headers.
export function checkSender(message, decoded, env) {
  if (!configured(env.ORDER_SENDER)) return false;
  const order = normalizeEmail(env.ORDER_SENDER);
  if (decoded.fromCount !== 1 || addressOf(decoded.fromRaw) !== order) return false;
  const envelope = normalizeEmail(message.from || '');
  if (envelope === order) return true;
  return configured(env.OWNER_EMAIL) && envelope === normalizeEmail(env.OWNER_EMAIL);
}

// ---- Pipeline ---------------------------------------------------------------------------------
const addPending = async (env, body) => {
  try {
    const res = await env.KEYS.get(env.KEYS.idFromName('keys')).fetch('https://keys/pending-add', { method: 'POST', body: JSON.stringify(body) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
  } catch (err) {
    console.error('pending-add failed: ' + String((err && err.message) || err).slice(0, 100));
  }
};
const clip = (s, n) => String(s || '').replace(/[\r\n]+/g, ' ').slice(0, n);

async function record(env, reason, message, subject, extra = {}) {
  const sender = clip(message.from, 200);
  const detail = `subject: ${clip(subject, 200)}; sender: ${sender}` + (extra.note ? `; ${clip(extra.note, 100)}` : '');
  await addPending(env, { reason, detail, ...(extra.orderId ? { orderId: extra.orderId } : {}), ...(extra.email ? { email: extra.email } : {}) });
  await notifyOwner(env, {
    subject: 'Aurora：有一封訂單通知信需要人工處理',
    text: `原因：${reason}\n主旨：${clip(subject, 200)}\n寄件者（信封）：${sender}\n請至管理介面的待處理清單查看並手動處理。`,
  });
}

export async function handleInboundEmail(message, env, { parse }) {
  let subject = '';
  try {
    if (message.rawSize > MAX_RAW) {
      subject = clip(message.headers?.get?.('subject'), 200);
      await record(env, 'TOO_LARGE', message, subject);
      return 'unparsed';
    }
    const raw = new Uint8Array(await new Response(message.raw).arrayBuffer());
    const decoded = decodeMessage(raw);
    subject = decoded.subject;
    if (!checkSender(message, decoded, env)) {
      await record(env, 'REJECTED_SENDER', message, subject);
      return 'rejected-sender';
    }
    const parsed = await parse(decoded);
    const orderId = parsed && typeof parsed.orderId === 'string' ? parsed.orderId.trim() : '';
    const email = parsed && typeof parsed.email === 'string' ? normalizeEmail(parsed.email) : '';
    if (!orderId || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      await record(env, 'UNPARSED', message, subject);
      return 'unparsed';
    }
    const origin = env.PUBLIC_ORIGIN;
    if (!configured(origin)) {
      await record(env, 'ISSUE_FAILED', message, subject, { orderId, email, note: 'PUBLIC_ORIGIN not configured' });
      return 'failed';
    }
    let result;
    try {
      result = await issueAndDeliver(env, { orderId, email, source: 'email', origin: origin.replace(/\/+$/, '') });
    } catch (err) {
      await record(env, 'ISSUE_FAILED', message, subject, { orderId, email, note: String((err && err.message) || err).split(':')[0] });
      return 'failed';
    }
    if (!result.created) return 'duplicate';
    if (result.delivery === 'failed') {
      // DELIVERY_FAILED pending is already recorded by deliver(); only tell the creator.
      await notifyOwner(env, {
        subject: 'Aurora：訂單金鑰已建立但寄送失敗',
        text: `訂單編號：${clip(orderId, 100)}
金鑰已建立，但寄給買家的信件失敗。請至管理介面的待處理清單重新寄送。`,
      });
      return 'issued-undelivered';
    }
    return 'issued';
  } catch (err) {
    try { await record(env, 'INBOUND_ERROR', message, subject, { note: String((err && err.name) || 'Error') }); } catch { /* never throw */ }
    return 'failed';
  }
}
