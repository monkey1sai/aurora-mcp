// Portaly order CSV parsing only: no I/O, no key handling.
import { normalizeEmail } from './keys.mjs';

// RFC 4180 records with their 1-based physical start line. Handles quotes, escaped quotes, CRLF/LF, embedded newlines.
function records(text) {
  const out = [];
  let row = [], field = '', quoted = false, line = 1, start = 1, touched = false;
  const endField = () => { row.push(field); field = ''; };
  const endRow = () => { endField(); if (!(row.length === 1 && row[0].trim() === '')) out.push({ line: start, cells: row }); row = []; touched = false; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false; }
      else { if (c === '\n') line++; field += c; }
    } else if (c === '"' && field === '') { quoted = true; touched = true; }
    else if (c === ',') { endField(); touched = true; }
    else if (c === '\r' || c === '\n') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      endRow(); line++; start = line;
    } else { field += c; touched = true; }
  }
  if (touched || field !== '' || row.length) endRow();
  return out;
}

// `lines[i]` is the physical CSV line of `rows[i]`.
const STATUS_NOT_EFFECTIVE = /退款|失敗|取消|refund|failed|cancel/i;

// options.productId: when set, only rows of that 商品ID are kept (filter runs before orderId dedup).
export function parseOrderCsv(text, { productId } = {}) {
  const all = records(String(text).replace(/^\uFEFF/, ''));
  if (!all.length) return { rows: [], rejected: [], lines: [] };
  const header = all[0].cells.map((h) => h.trim().toLowerCase());
  const idCol = header.findIndex((h) => h.includes('訂單編號'));
  const emailCol = header.findIndex((h) => h.includes('email'));
  if (idCol < 0) return { rows: [], lines: [], rejected: all.slice(1).map(({ line }) => ({ line, reason: 'ORDER_ID_COLUMN_MISSING' })).concat(all.length === 1 ? [{ line: 1, reason: 'ORDER_ID_COLUMN_MISSING' }] : []) };
  const productCol = header.findIndex((h) => h.includes('商品id'));
  const statusCol = header.findIndex((h) => h.includes('狀態'));
  const wantedProduct = typeof productId === 'string' ? productId.trim() : '';
  const rows = [], lines = [], rejected = [], seen = new Set();
  for (const { line, cells } of all.slice(1)) {
    if (wantedProduct) {
      if (productCol < 0) { rejected.push({ line, reason: 'PRODUCT_COLUMN_MISSING' }); continue; }
      if ((cells[productCol] || '').trim() !== wantedProduct) { rejected.push({ line, reason: 'OTHER_PRODUCT' }); continue; }
    }
    if (statusCol >= 0 && STATUS_NOT_EFFECTIVE.test(cells[statusCol] || '')) { rejected.push({ line, reason: 'STATUS_NOT_EFFECTIVE' }); continue; }
    const orderId = (cells[idCol] || '').trim();
    if (!orderId) { rejected.push({ line, reason: 'ORDER_ID_EMPTY' }); continue; }
    const email = emailCol < 0 ? '' : normalizeEmail(cells[emailCol] || '');
    if (!email.includes('@')) { rejected.push({ line, reason: 'EMAIL_INVALID' }); continue; }
    if (seen.has(orderId)) continue;
    seen.add(orderId);
    rows.push({ orderId, email }); lines.push(line);
  }
  return { rows, rejected, lines };
}
