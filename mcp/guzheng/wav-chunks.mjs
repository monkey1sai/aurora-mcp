// A finished guzheng render read as the fixed-size pieces of its WAV file. Each piece is encoded when it is
// asked for, so a job never holds the whole file next to its float channels. Every full piece is written into one
// shared buffer, because garbage of the size of the file also counts until it is collected: finish with a piece
// before asking for the next one.
// The bytes are those of encodePcmWav; mcp/test/guzheng-render-interrupt.test.mjs compares the two.
import { encodePcmWav } from '../../src/creation/render.js';
import { sha256 } from './samples.mjs';

const HEADER = 44;

export function wavChunks({ L, R }, sampleRate, bitDepth, size) {
  // The header comes from the shared encoder; only its two length fields depend on the audio.
  const header = encodePcmWav(new Float32Array(0), new Float32Array(0), sampleRate, bitDepth), fields = new DataView(header.buffer);
  const width = bitDepth / 8, scale = bitDepth === 24 ? 8388607 : 32767, data = L.length * 2 * width, bytes = HEADER + data;
  if (L.length !== R.length) throw Object.assign(new Error('Channel lengths differ'), { code: 'INVALID_AUDIO' });
  fields.setUint32(4, bytes - 8, true); fields.setUint32(40, data, true);
  const shared = new Uint8Array(size);
  return {
    bytes, count: Math.ceil(bytes / size),
    chunk(index) {
      // The last piece gets its own buffer: storing a view would store the whole buffer behind it.
      const start = index * size, piece = bytes - start < size ? new Uint8Array(bytes - start) : shared;
      if (start < HEADER) piece.set(header.subarray(start, start + piece.length));
      // Samples are numbered left, right, left, right. One that crosses the edge of this piece is encoded for
      // both pieces: a typed array ignores the bytes written outside it.
      const first = Math.max(0, Math.floor((start - HEADER) / width)), end = Math.min(L.length * 2, Math.ceil((start + piece.length - HEADER) / width));
      for (let sample = first, at = HEADER + first * width - start; sample < end; sample++, at += width) {
        const value = (sample & 1 ? R : L)[sample >> 1];
        if (!Number.isFinite(value)) throw Object.assign(new Error('Cannot encode nonfinite audio'), { code: 'NONFINITE_AUDIO' });
        const n = Math.round(Math.max(-1, Math.min(1, value)) * scale);
        piece[at] = n; piece[at + 1] = n >> 8;
        if (width === 3) piece[at + 2] = n >> 16;
      }
      return piece;
    },
  };
}

// SHA-256 of the whole file, and of each piece one after another in a single array.
export async function digestChunks({ bytes, count, chunk }) {
  const each = new Uint8Array(count * 32);
  // Workers hash a stream of pieces with this. node:crypto would need nodejs_compat, which Aurora does not enable.
  const whole = typeof crypto.DigestStream === 'function' ? new crypto.DigestStream('SHA-256') : null;
  const writer = whole?.getWriter(), joined = whole ? null : new Uint8Array(bytes);
  for (let index = 0, at = 0; index < count; index++) {
    const piece = chunk(index);
    each.set(new Uint8Array(await crypto.subtle.digest('SHA-256', piece)), index * 32);
    if (writer) await writer.write(piece); else joined.set(piece, at);
    at += piece.length;
  }
  if (!writer) return { sha256: await sha256(joined), each };
  await writer.close();
  return { sha256: Array.from(new Uint8Array(await whole.digest), value => value.toString(16).padStart(2, '0')).join(''), each };
}
