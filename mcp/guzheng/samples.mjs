import { guzhengPerformancePlan } from '../../src/creation/guzheng/contract/performance.js';
import { guzhengTrackVoices } from '../../src/dsp/guzheng/voices.js';
import { naturalRecording } from '../../src/dsp/guzheng/selection.js';

// Decoded mono PCM pins shared by the directory and private object-storage readers.
// Each row is the exact byte length and lowercase SHA-256 of the whole S16LE file.
const SAMPLES = new Map([
  ['53-v1-rr2', [506112, '9b9cb8c93cc520658ef7ff3e4d4e2f69daa866946cd575130804986c1eae40db']],
  ['57-v1-rr1', [384480, '384cde27c32e504a50d52c63d7a0648071917a82a810a60255b775a6556fd2d9']],
  ['60-v1-rr1', [511872, '80a38cf4026b9160e30f9f96d9567fb1aefe3bfeba478dbabbdb373b80dd839c']],
  ['60-v1-rr2', [487200, 'a9104e031de2301fcb1caf23ad6baa044d09b13f2edf2c83addb26bba5cbb9cb']],
  ['62-v1-rr1', [514848, 'eb51224818f3ca88e221f027ce05968c7d98bf3bdcfdb5ace1aacabc4e69d432']],
  ['67-v1-rr1', [470880, '5b166f9a10d9c5bcb5613698a5038d00e7374461fb7012bc1835980fc064f1a8']],
  ['67-v1-rr2', [218208, 'b696762b4d14010ad378016123583ab0a54f5ff89a742fe74a540cb826f92a55']],
  ['67-v2-rr1', [237408, 'f881275bf01047bd35b6d873eb17f6a92ef5effe13c12d5ba9484d4cbd72a1a6']],
  ['72-v1-rr2', [412320, '839036b60f4d98a99f24c7ea6cf33cbfd46269018ef0808a6cafcc8529e778a9']],
  ['74-v1-rr1', [321600, 'ccc9566febee7254735cf7837fd747f5b51cdfbe7fca986c37193ef3b5faea77']],
]);
// Object names as stored in the private bucket, for checking a copy before and after upload.
export const samplePins = () => [...SAMPLES].map(([id, [bytes, hash]]) => ({ name: id + '.s16le', bytes, sha256: hash }));

export const usesGuzheng = project => project.tracks.some(track => track.instrument?.id === 'guzheng-21');
export const sha256 = async bytes => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
  value => value.toString(16).padStart(2, '0')).join('');
export const guzhengDenied = () => Object.assign(new Error('Private guzheng rendering requires current authorization for this work'), {
  code: 'GUZHENG_ACCESS_DENIED',
});

export function bindGuzhengWork(project, plan, { id, ownerHash, expiresAt }) {
  const { tracks, seed, bpm } = guzhengPerformancePlan(project);
  const ids = new Set();
  for (const { trackIndex, events } of tracks) {
    const track = project.tracks[trackIndex];
    if (track.mute) continue;
    const hasAutomation = track.events.some(event => event.type !== 'on');
    for (const { attack } of guzhengTrackVoices(events, hasAutomation, plan, seed, bpm)) {
      ids.add(plan.voicing === 'natural' ? naturalRecording(attack.id)[0] : attack.id);
    }
  }
  return Object.freeze({ id, ownerHash, expiresAt, ids: Object.freeze([...ids]), voicing: plan.voicing });
}

export function privateGuzhengAccess(work, { revalidate, read }) {
  async function check(id, ownerHash) {
    try {
      if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) || work.id !== id ||
          !/^[a-f0-9]{64}$/.test(ownerHash) || work.ownerHash !== ownerHash ||
          !Number.isSafeInteger(work.expiresAt) || work.expiresAt <= Date.now() ||
          await revalidate(ownerHash) !== true || work.expiresAt <= Date.now()) throw guzhengDenied();
    } catch {
      throw guzhengDenied();
    }
  }
  async function attack(id, ownerHash, sampleId) {
    try {
      await check(id, ownerHash);
      const pin = SAMPLES.get(sampleId);
      if (!pin || !work.ids.includes(sampleId)) throw guzhengDenied();
      const [length, expected] = pin;
      const bytes = await read(sampleId + '.s16le', length);
      if (!(bytes instanceof Uint8Array) || bytes.byteLength !== length || await sha256(bytes) !== expected) {
        throw guzhengDenied();
      }
      // Only natural playback needs the recorded decay.
      const pcm = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const samples = new Float32Array(work.voicing === 'natural' ? length / 2 : 16800);
      for (let i = 0; i < samples.length; i++) samples[i] = pcm.getInt16(i * 2, true) / 32768;
      await check(id, ownerHash);
      return samples;
    } catch {
      throw guzhengDenied();
    }
  }
  return Object.freeze({
    check,
    attack,
    async load(id, ownerHash) {
      await check(id, ownerHash);
      const bank = new Map();
      for (const sampleId of work.ids) bank.set(sampleId, await attack(id, ownerHash, sampleId));
      return bank;
    },
  });
}
