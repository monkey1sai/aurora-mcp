import { GUZHENG_21_TUNING } from '../../creation/guzheng/contract/score.js';
import { guzhengTrackVoices, midiHz, modeFitsRenderBand } from './voices.js';
import { naturalRecording } from './selection.js';
import { addRoom } from './room.js';

const TAU = 2 * Math.PI;
// Keep the coupled instrument at the previous voicing's integrated playback level.
const OUTPUT_GAIN = 10 ** (-1 / 20);
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const dspError = (code, message) => Object.assign(new Error(message), { code });
const smooth = value => value * value * (3 - 2 * value);

function recordedPhase(sample, hz, ratio, joinEnd, coefficient, sr) {
  // Measure the partial during the recorded attack, in the recording's time base.
  // A weak or absent partial leaves the model's pluck phase alone.
  const first = Math.ceil(joinEnd * 0.16 * ratio * 48000);
  const last = Math.floor(joinEnd * 0.72 * ratio * 48000);
  const step = TAU * hz / (ratio * 48000);
  let sine = 0, cosine = 0, energy = 0, weight = 0;
  for (let i = first; i < last; i++) {
    const window = 0.5 - 0.5 * Math.cos(TAU * (i - first) / (last - first));
    const value = sample[i] * window;
    sine += value * Math.sin(step * i);
    cosine += value * Math.cos(step * i);
    energy += value * sample[i];
    weight += window;
  }
  if (sine ** 2 + cosine ** 2 < 0.018 * energy * weight || energy === 0) return null;
  const pole = 1 - coefficient, angle = TAU * hz / sr;
  const filterLag = Math.atan2(pole * Math.sin(angle), 1 - pole * Math.cos(angle));
  return Math.atan2(cosine, sine) - filterLag;
}

function recordedTail(samples, id) {
  const [file, cents] = naturalRecording(id), pcm = samples.get(file);
  if (!(pcm instanceof Float32Array) || pcm.length <= 16800) {
    throw dspError('GUZHENG_RENDER_UNAVAILABLE', 'The private guzheng recording is unavailable');
  }
  if (!cents) return pcm.subarray(0, pcm.length - 2);
  const step = 2 ** (cents / 1200);
  const result = new Float32Array(Math.floor((pcm.length - 2) / step));
  for (let i = 0; i < result.length; i++) {
    const at = i * step, j = Math.floor(at);
    result[i] = pcm[j] + (at - j) * (pcm[j + 1] - pcm[j]);
  }
  return result;
}

// At low output rates a one-pole filter after interpolation cannot remove
// folded partials. Band-limit the source before decimation, tracking bends.
const RESOLUTION = 4096, LOBES = 10;
const sinc = Float32Array.from({ length: RESOLUTION * LOBES + 1 }, (_, i) => {
  const x = Math.PI * i / RESOLUTION;
  return i ? Math.sin(x) / x * (0.5 + 0.5 * Math.cos(x / LOBES)) : 1;
});

function downsample(sample, position, step) {
  const cutoff = 0.84 / Math.max(1, step), radius = LOBES / cutoff;
  const start = Math.max(0, Math.ceil(position - radius));
  const end = Math.min(sample.length - 1, Math.floor(position + radius));
  let value = 0;
  for (let j = start; j <= end; j++) {
    value += sample[j] * sinc[Math.round(Math.abs(position - j) * cutoff * RESOLUTION)];
  }
  return value * cutoff;
}

function mixVoice(voice, sample, sr, secondsPerBeat, L, R, full) {
  if (!(sample instanceof Float32Array) || (!full && sample.length !== 16800)) {
    throw dspError('GUZHENG_RENDER_UNAVAILABLE', 'The private guzheng attack is unavailable');
  }
  const { event, start, stop, string, velocity, duration, partial, attack: { ratio } } = voice;
  const targetHz = midiHz(event.note);
  const firstPartial = partial ?? 1;
  const hz = targetHz / firstPartial, openHz = midiHz(GUZHENG_21_TUNING[string - 1]);
  // Relative vibrating length and effective tension from f = sqrt(T / linear density) / (2 * length).
  const length = 0.27 + 0.73 * (string - 1) / 20;
  const tension = (hz / openHz) ** 2;
  const sustain = (0.24 + 0.33 * length) / tension ** 0.15;
  const stiffness = (0.00013 + 0.00019 * (1 - length)) / tension;
  const pluckPosition = (event.fields.rightFinger?.value === 'thumb' ? 0.20 : 0.17) - velocity * 0.078;
  const gain = OUTPUT_GAIN * (0.21 + 0.75 * velocity ** 0.82);
  const pan = 0.27 * (1 - (string - 1) / 10);
  const leftGain = gain * Math.sqrt((1 - pan) / 2), rightGain = gain * Math.sqrt((1 + pan) / 2);
  const bend = event.fields.bend?.value.points ?? [];
  const vibrato = event.fields.vibrato?.value;
  const lowCoefficient = 1 - Math.exp(-TAU * (1250 + 680 * (1 - length)) / sr);
  const antiAliasCoefficient = 1 - Math.exp(-TAU * Math.min(10000, 8400 / Math.max(1, ratio)) / sr);
  const joinEnd = Math.min(0.265, (sample.length - 2) / (ratio * 48000));
  const joinStart = joinEnd * (0.19 + 0.22 * length);
  const initialModelMix = 0.22 + 0.31 * (1 - length);
  const modes = [];
  const modeled = !full || partial;
  for (let overtone = 1; modeled && overtone <= 10; overtone++) {
    const modeIndex = overtone * firstPartial;
    const stretch = modeIndex * Math.sqrt((1 + stiffness * modeIndex ** 2) / (1 + stiffness * firstPartial ** 2));
    const partialHz = stretch * hz;
    if (!modeFitsRenderBand(partialHz, sr)) break;
    const amplitude = partial ? 0.57 / overtone ** 2.2
      : Math.sin(Math.PI * overtone * pluckPosition) / overtone ** (1.7 - velocity * 0.58);
    const measured = overtone <= 4 ? recordedPhase(sample, partialHz, ratio, joinEnd, antiAliasCoefficient, sr) : null;
    // The upper partials transfer energy to the bridge quickly. A weaker, slower
    // component remains and loses brightness faster than the fundamental.
    const loss = 1 + 0.16 * (overtone - 1) + 0.040 * (partialHz / 1000) ** 1.25;
    const fastShare = Math.min(0.66, 0.13 + 0.065 * (overtone - 1) + 0.12 * (1 - length));
    modes.push({ stretch, phase: measured === null ? 0 : measured + (amplitude < 0 ? Math.PI : 0),
      fast: amplitude * fastShare, slow: amplitude * (1 - fastShare),
      fastLoss: Math.exp(-loss / ((0.060 + 0.064 * length) * sr)),
      slowLoss: Math.exp(-loss / (sustain * sr)) });
  }
  // At a harmonic touch the recorded attack excites the selected band, while
  // the free-string fundamental and unrelated modes are suppressed.
  const radius = partial ? Math.exp(-TAU * Math.max(18, targetHz * 0.075) / sr) : 0;
  const harmonicLoss = radius ** 2, harmonicInput = (1 - harmonicLoss) / 2;
  const gestureOffset = (voice.beat - event.beat) * secondsPerBeat;
  let band = 0, previousBand = 0, previousAttack = 0, olderAttack = 0;
  const dampLoss = Math.exp(-1 / (0.020 * sr));
  let angle = 0, position = 0, point = 0, low = 0, filtered = 0, damping = 1, peakAtEnd = 0;
  for (let i = 0; i < duration; i++) {
    const time = i / sr, gestureTime = time + gestureOffset, beat = gestureTime / secondsPerBeat;
    while (point + 1 < bend.length && bend[point + 1].offsetBeats <= beat) point++;
    let cents = bend[point]?.cents ?? 0;
    if (bend.length && beat < bend[0].offsetBeats) cents *= beat / bend[0].offsetBeats;
    else if (point + 1 < bend.length) {
      const a = bend[point], b = bend[point + 1];
      cents += (b.cents - a.cents) * (beat - a.offsetBeats) / (b.offsetBeats - a.offsetBeats);
    }
    if (vibrato && beat >= vibrato.offsetBeats) {
      const elapsed = gestureTime - vibrato.offsetBeats * secondsPerBeat;
      cents += vibrato.depthCents * Math.min(1, elapsed * 12) * Math.sin(TAU * vibrato.rateHz * elapsed);
    }
    const pitch = cents ? 2 ** (cents / 1200) : 1;
    let stringSignal = 0;
    for (const mode of modes) {
      stringSignal += (mode.fast + mode.slow) * Math.sin(angle * mode.stretch + mode.phase);
      mode.fast *= mode.fastLoss;
      mode.slow *= mode.slowLoss;
    }
    angle += TAU * hz * pitch / sr;

    const attackMix = (modeled ? 1 - smooth(clamp((time - joinStart) / (joinEnd - joinStart), 0, 1)) : 1)
      * smooth(clamp((sample.length - position - 1) / 1300, 0, 1));
    let attack = 0;
    if (attackMix > 0) {
      const index = Math.floor(position), fraction = position - index;
      const step = ratio * pitch * 48000 / sr;
      const recorded = full && sr <= 24000
        ? downsample(sample, position, step)
        : sample[index] + fraction * (sample[index + 1] - sample[index]);
      filtered += antiAliasCoefficient * (recorded - filtered);
      low += lowCoefficient * (filtered - low);
      attack = low + (0.25 + 0.78 * velocity) * (filtered - low);
      if (partial) {
        const value = harmonicInput * (attack - olderAttack)
          + 2 * radius * Math.cos(TAU * targetHz * pitch / sr) * band - harmonicLoss * previousBand;
        olderAttack = previousAttack;
        previousAttack = attack;
        previousBand = band;
        band = value;
        attack = band;
      }
    }
    position += ratio * pitch * 48000 / sr;
    if (start + i >= stop) damping *= dampLoss;
    const onset = Math.min(1, time * 850);
    const natural = smooth(Math.min(1, (4.5 - time) * 8));
    const modelMix = modeled ? 1 - (1 - initialModelMix) * attackMix : 0;
    const mixed = onset * natural * damping * (0.97 * attack * attackMix + 0.46 * stringSignal * modelMix);
    L[start + i] += mixed * leftGain;
    R[start + i] += mixed * rightGain;
    if (i >= duration - 128) peakAtEnd = Math.max(peakAtEnd, Math.abs(mixed * gain));
  }
  return start + duration === L.length && peakAtEnd > 0.0001;
}

function addResonance(L, R, sr) {
  // A bridge-driven bandpass per mode has a controlled peak gain and no DC
  // response. The broader soundboard modes radiate on both sides of the body.
  const board = [[103, 0.027, 0.26, 0.20], [182, 0.039, 0.30, 0.34], [294, 0.028, 0.21, -0.24],
    [479, 0.021, 0.17, 0.25], [726, 0.016, 0.13, -0.28], [1096, 0.012, 0.10, 0.21]];
  // Other open strings pick up bridge motion only near their own pitch. Their
  // longer decay and slight tuning spread let the resonance settle separately.
  const openStrings = GUZHENG_21_TUNING.map((note, i) => {
    const length = i / 20;
    const hz = midiHz(note + 0.018 * Math.sin((i + 1) * 2));
    return [hz, 0.115 + 0.135 * length, 0.040 + 0.044 * length, 0.32 - 0.64 * length];
  });
  const resonators = [...board, ...openStrings].map(([hz, decay, amount, side]) => {
    const radius = Math.exp(-1 / (decay * sr));
    return { feedback: 2 * radius * Math.cos(TAU * hz / sr), loss: radius ** 2,
      input: (1 - radius ** 2) * amount / 2, left: 1 + side, right: 1 - side, one: 0, two: 0 };
  });
  let previous = 0, older = 0;
  for (let i = 0; i < L.length; i++) {
    const bridge = (L[i] + R[i]) * 0.5;
    const excitation = bridge - older;
    older = previous;
    previous = bridge;
    for (const mode of resonators) {
      const value = mode.input * excitation + mode.feedback * mode.one - mode.loss * mode.two;
      mode.two = mode.one;
      mode.one = value;
      L[i] += value * mode.left;
      R[i] += value * mode.right;
    }
  }
}

export function guzhengRenderer(samples) {
  return ({ track, automation, plan, seed, bpm }) => {
    const sr = plan.sampleRate, secondsPerBeat = 60 / bpm;
    const voices = guzhengTrackVoices(track.events, automation.length > 0, plan, seed, bpm);
    const L = new Float32Array(plan.frames), R = new Float32Array(plan.frames);
    const full = plan.voicing === 'natural', tails = new Map();
    let lastActive = 0;
    for (const voice of voices) {
      const id = voice.attack.id;
      if (full && !tails.has(id)) tails.set(id, recordedTail(samples, id));
      if (mixVoice(voice, full ? tails.get(id) : samples.get(id), sr, secondsPerBeat, L, R, full)) lastActive++;
    }
    if (voices.length) addResonance(L, R, sr);
    if (full && voices.length) addRoom(L, R, sr);
    return { L, R, lastActive };
  };
}
