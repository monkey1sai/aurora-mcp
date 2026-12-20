// How finished buyer audio gets from the object that computed it to the object that stores it.
// Rendering takes many seconds in which the platform may replace the object that does it. It may then finish its
// request, but its first use of its own storage fails and takes the request with it. So the computing object never
// uses storage: it keeps the float channels and sends the WAV, as often as needed, to the object named by the job ID.
// The body is a four byte length, that many bytes of JSON (the job's info), one SHA-256 for each piece, the pieces.
import { reportRenderFailure } from './private-host.mjs';
import { guzhengDenied } from './samples.mjs';

const PAUSES = [500, 2000], TIMEOUT = 30000, DIGEST = 32, MAX_INFO = 65536;

export function audioBody(info, digests, audio) {
  const text = new TextEncoder().encode(JSON.stringify(info)), head = new Uint8Array(4 + text.length + digests.length);
  new DataView(head.buffer).setUint32(0, text.length);
  head.set(text, 4); head.set(digests, 4 + text.length);
  let next = -1;
  return new ReadableStream({
    pull(controller) {
      // Full pieces share one buffer, so the stream gets a copy.
      controller.enqueue(next < 0 ? head : audio.chunk(next).slice());
      if (++next === audio.count) controller.close();
    },
  });
}

// One store, given up after TIMEOUT. A Durable Object stays up until its last timer has ended, so this one is cancelled
// as soon as the store has ended, which AbortSignal.timeout does not allow.
// On Cloudflare the clock stands still while an object computes, so the first limit counts from before the computation.
// One that has run out by then costs one more send.
async function store({ info, digests, audio, send }) {
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(new DOMException('the storing object took too long', 'TimeoutError')), TIMEOUT);
  try {
    const response = await send(audioBody(info, digests, audio), limit.signal);
    if (response.ok) return await response.json();
    if (response.status === 403) throw guzhengDenied();
    throw new Error('the storing object answered ' + response.status);
  } finally {
    clearTimeout(timer);
  }
}

// Gives back what the storing object recorded. A refusal is thrown with its code and is not repeated; an error
// without a code means the audio could not be stored.
export async function handOver(recording) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await store(recording);
    } catch (failure) {
      if (failure?.code === 'GUZHENG_ACCESS_DENIED') throw failure;
      reportRenderFailure(failure, { stage: 'store', attempt });
      if (attempt > PAUSES.length) throw new Error('the audio could not be stored');
      await new Promise(resolve => setTimeout(resolve, PAUSES[attempt - 1]));
    }
  }
}

// Reads such a body. `pieces` yields every piece after checking it, full ones in one shared buffer, and fails
// unless the body ends exactly there.
export async function readAudio(body, size) {
  const reader = body.getReader();
  let rest = new Uint8Array();
  const fill = async target => {
    for (let at = 0; at < target.length;) {
      if (!rest.length) {
        const { value, done } = await reader.read();
        if (done) throw new Error('the audio ended early');
        rest = value;
      }
      const part = rest.subarray(0, target.length - at);
      target.set(part, at); at += part.length; rest = rest.subarray(part.length);
    }
    return target;
  };
  const length = new DataView((await fill(new Uint8Array(4))).buffer).getUint32(0);
  if (length > MAX_INFO) throw new Error('the audio is not described');
  const info = JSON.parse(new TextDecoder().decode(await fill(new Uint8Array(length))));
  return {
    info,
    cancel: () => reader.cancel().catch(() => {}),
    digests: () => fill(new Uint8Array(Math.ceil(info.bytes / size) * DIGEST)),
    async *pieces(digests) {
      const shared = new Uint8Array(size);
      for (let start = 0, index = 0; start < info.bytes; start += size, index++) {
        const piece = await fill(info.bytes - start < size ? new Uint8Array(info.bytes - start) : shared);
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', piece));
        if (!digest.every((byte, at) => byte === digests[index * DIGEST + at])) throw new Error('the audio was altered');
        yield piece;
      }
      if (rest.length || !(await reader.read()).done) throw new Error('the audio is too long');
    },
  };
}
