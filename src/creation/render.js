import { renderOffline } from '../dsp/synth.js';
import { Ensemble, SafetyBus } from '../dsp/ensemble.js';
import { validateProject, LIMITS, bounded, choice, copy, fail } from './project.js';
import { guzhengPerformancePlan } from './guzheng/contract/performance.js';
import { addRoom } from '../dsp/guzheng/room.js';
export function renderPlan(project, options = {}) {
  validateProject(project);
  const guzheng = project.tracks.some(t => t.instrument?.id === 'guzheng-21');
  for (const k of Object.keys(options)) {
    if (guzheng && k === 'voicing') choice(options.voicing, ['classic', 'natural'], k);
    else if (!['sampleRate', 'tailSeconds', 'bitDepth', 'loop', 'fadeSeconds', 'normalize'].includes(k)) fail('INVALID_ARGUMENT', 'Unknown render option ' + k);
  }
  const sampleRate = options.sampleRate ?? 24000, tailSeconds = options.tailSeconds ?? (options.loop ? 0 : 2), bitDepth = options.bitDepth ?? 24;
  choice(sampleRate, [16000, 24000, 44100, 48000], 'sampleRate'); choice(bitDepth, [16, 24], 'bitDepth');
  bounded(tailSeconds, 0, 8, 'tailSeconds'); bounded(options.fadeSeconds ?? 0.02, 0, 0.2, 'fadeSeconds');
  if (options.loop !== undefined && typeof options.loop !== 'boolean') fail('INVALID_ARGUMENT', 'loop must be boolean');
  if (options.normalize !== undefined && typeof options.normalize !== 'boolean') fail('INVALID_ARGUMENT', 'normalize must be boolean');
  const contentSeconds = project.lengthBeats * 60 / project.globals['global.bpm'], seconds = contentSeconds + tailSeconds;
  if (seconds > LIMITS.seconds) fail('RESOURCE_LIMIT', 'Content plus tail exceeds 180s; shorten project or tail');
  const frames = Math.ceil(seconds * sampleRate), bytes = 44 + frames * 2 * bitDepth / 8;
  if (bytes > LIMITS.outputBytes) fail('RESOURCE_LIMIT', 'Output exceeds byte budget');
  return { sampleRate, tailSeconds, bitDepth, contentSeconds, seconds, frames, bytes, loop: options.loop ?? false, fadeSeconds: options.fadeSeconds ?? 0.02, normalize: options.normalize ?? false,
    ...(guzheng ? { voicing: options.voicing ?? 'classic' } : {}) };
}
export function timedEvents(events, bpm) {
  const spb = 60 / bpm, out = [];
  for (const e of events) {
    const x = { ...e, time: e.beat * spb }; delete x.beat;
    if (e.type === 'on') { delete x.dur; out.push(x, { time: (e.beat + e.dur) * spb, type: 'off', note: e.note }); }
    else out.push(x);
  }
  return out.sort((a, b) => a.time - b.time || (a.type === 'off' ? -1 : b.type === 'off' ? 1 : 0));
}
/** The sequencer only knows single-parameter writes: split each 'params' event into 'param' events at the same beat (order kept). */
export const sequencerEvents = events => events.flatMap(e => e.type === 'params' ? Object.entries(e.values).map(([id, value]) => ({ beat: e.beat, type: 'param', id, value })) : [e]);
export function songForProject(p) {
  validateProject(p);
  if (p.tracks.some(t => t.instrument)) fail('GUZHENG_RENDER_UNAVAILABLE', 'Guzheng-21 requires its own renderer');
  return { id: 'mcp-project', title: p.title, bpm: p.globals['global.bpm'], lengthBeats: p.lengthBeats, loop: false,
    parts: p.tracks.map(t => ({ name: t.name, role: t.role, patch: { ...t.patch, params: { ...t.patch.params, 'scale.root': p.globals['scale.root'] ?? 0, 'scale.type': p.globals['scale.type'] ?? 'off' } }, gain: t.gain, pan: t.pan, mute: t.mute, events: sequencerEvents(t.events) })) };
}
function renderLegacy(project, plan) {
  const sr = plan.sampleRate;
  let L, R, synth, ensemble, lastActive = 0;
  if (project.tracks.length === 1) {
    const t = project.tracks[0], patch = { ...t.patch, params: { ...t.patch.params, ...project.globals } };
    // Same sequencer for one track and ensemble: ramps and note ordering match.
    const events = [{ time: 0, type: 'seqLoad', song: { bpm: project.globals['global.bpm'], lengthBeats: project.lengthBeats, loop: false, events: sequencerEvents(t.events) } }, { time: 0, type: 'seqPlay' }];
    const result = renderOffline(patch, events, plan.seconds, sr, { seed: project.seed });
    L = result.L; R = result.R; synth = result.synth;
    const gain = t.mute ? 0 : 10 ** (t.gain / 20);
    const panL = t.pan > 0 ? Math.cos(t.pan * Math.PI / 2) : 1, panR = t.pan < 0 ? Math.cos(-t.pan * Math.PI / 2) : 1;
    for (let i = 0; i < L.length; i++) { L[i] *= gain * panL; R[i] *= gain * panR; }
    lastActive = synth.getState().voices.length;
  } else {
    ensemble = new Ensemble(sr, { eager: true, seed: project.seed }); ensemble.stopHold = plan.tailSeconds; ensemble.maxEndTail = plan.tailSeconds;
    ensemble.load(songForProject(project)); project.tracks.forEach((t, i) => ensemble.setPart(i, { mute: t.mute }));
    ensemble.play(); const bus = new SafetyBus(sr); bus.engaged = true; bus.reset();
    L = new Float32Array(plan.frames); R = new Float32Array(plan.frames);
    const bl = new Float32Array(128), br = new Float32Array(128), gain = 10 ** (((project.globals['master.volume'] ?? -3) + 3) / 20);
    for (let pos = 0; pos < plan.frames; pos += 128) {
      const n = Math.min(128, plan.frames - pos); bl.fill(0); br.fill(0); ensemble.process(bl, br, n); bus.process(bl, br, n);
      for (let i = 0; i < n; i++) { L[pos + i] = bl[i] * gain; R[pos + i] = br[i] * gain; }
    }
    lastActive = ensemble.getState().parts.reduce((n, t) => n + (t.notes?.length || 0), 0);
  }
  return { L, R, lastActive };
}

function renderWithGuzheng(project, plan, renderGuzhengTrack, soloInPlace) {
  if (typeof renderGuzhengTrack !== 'function') fail('GUZHENG_RENDER_UNAVAILABLE', 'The guzheng-21 sample renderer is not installed');
  const { tracks, seed, bpm, lengthBeats } = guzhengPerformancePlan(project);
  const legacyTracks = project.tracks.filter(t => !t.instrument);
  // A solo natural recording can be scaled in place, saving two full channels.
  // A classic one gives the same samples that way, but only a host that asks for it changes path.
  const inPlace = (plan.voicing === 'natural' || soloInPlace === true) && project.tracks.length === 1 && !project.tracks[0].mute;
  const mix = legacyTracks.length ? renderLegacy({ ...project, tracks: legacyTracks }, plan)
    : { L: inPlace ? null : new Float32Array(plan.frames), R: inPlace ? null : new Float32Array(plan.frames), lastActive: 0 };
  for (const trackPlan of tracks) {
    const t = project.tracks[trackPlan.trackIndex];
    if (t.mute) continue;
    const automation = copy(t.events.filter(event => event.type !== 'on'));
    const result = renderGuzhengTrack({ track: trackPlan, automation, plan: { ...plan }, seed, bpm, lengthBeats });
    if (!(result?.L instanceof Float32Array) || !(result.R instanceof Float32Array)
      || result.L.length !== plan.frames || result.R.length !== plan.frames) {
      fail('INVALID_AUDIO', 'Guzheng-21 renderer must return two Float32Array channels at the planned frame count');
    }
    const gain = 10 ** ((t.gain + (project.globals['master.volume'] ?? -3)) / 20);
    const gainL = gain * (t.pan > 0 ? Math.cos(t.pan * Math.PI / 2) : 1);
    const gainR = gain * (t.pan < 0 ? Math.cos(-t.pan * Math.PI / 2) : 1);
    if (inPlace) {
      mix.L = result.L; mix.R = result.R;
      for (let i = 0; i < plan.frames; i++) { mix.L[i] *= gainL; mix.R[i] *= gainR; }
    } else for (let i = 0; i < plan.frames; i++) {
      mix.L[i] += result.L[i] * gainL;
      mix.R[i] += result.R[i] * gainR;
    }
    mix.lastActive += bounded(result.lastActive ?? 0, 0, LIMITS.events, 'guzheng.lastActive', true);
  }
  return mix;
}

/**
 * A host loads the sample backend before rendering and passes a synchronous renderGuzhengTrack callback.
 * It returns dry, unscaled { L, R, lastActive? }; provider data stays in the host's closure.
 */
export function renderProject(project, options = {}, { renderGuzhengTrack, naturalWindow, soloInPlace } = {}) {
  const plan = renderPlan(project, options), sr = plan.sampleRate, started = performance.now();
  const modern = project.tracks.some(t => t.instrument);
  let { L, R, lastActive } = modern ? renderWithGuzheng(project, plan, renderGuzhengTrack, soloInPlace) : renderLegacy(project, plan);
  if (plan.voicing === 'natural') {
    // Match a 24-bit dry WAV round trip without retaining an intermediate
    // WAV. Render the whole score before cropping, with no room pre-roll.
    let dryPeak = 0;
    for (let i = 0; i < L.length; i++) dryPeak = Math.max(dryPeak, Math.abs(L[i]), Math.abs(R[i]));
    if (!Number.isFinite(dryPeak)) fail('NONFINITE_AUDIO', 'DSP generated nonfinite audio');
    const dryGain = dryPeak > 0.966 ? 0.966 / dryPeak : 1;
    for (const channel of [L, R]) {
      for (let i = 0; i < channel.length; i++) {
        channel[i] = Math.round(Math.fround(channel[i] * dryGain) * 8388607) / 8388608;
      }
    }
    // Host-only excerpt for listening comparisons. Buyer jobs always use
    // their entire planned window, including tail. Fade and normalize once.
    if (naturalWindow) {
      const start = bounded(naturalWindow.start, 0, plan.frames - 1, 'start', true);
      const end = bounded(naturalWindow.end, start + 1, plan.frames, 'end', true);
      L = L.subarray(start, end);
      R = R.subarray(start, end);
      if (end < plan.frames) lastActive = 0;
      plan.frames = end - start;
      plan.seconds = plan.frames / sr;
      plan.bytes = 44 + plan.frames * 2 * plan.bitDepth / 8;
      plan.contentSeconds = Math.max(0, Math.min(plan.seconds, plan.contentSeconds - start / sr));
      plan.tailSeconds = plan.seconds - plan.contentSeconds;
    }
    plan.wetGain = addRoom(L, R, sr);
  }
  let peak = 0, energy = 0, tailPeak = 0; const tailStart = Math.max(0, L.length - Math.round(sr * 0.02));
  for (let i = 0; i < L.length; i++) {
    if (!Number.isFinite(L[i]) || !Number.isFinite(R[i])) fail('NONFINITE_AUDIO', 'DSP generated nonfinite audio');
    const v = Math.max(Math.abs(L[i]), Math.abs(R[i])); peak = Math.max(peak, v); energy += (L[i] ** 2 + R[i] ** 2) / 2; if (i >= tailStart) tailPeak = Math.max(tailPeak, v);
  }
  let gain = peak > 0.966 ? 0.966 / peak : 1;
  // normalize only raises: up to -1 dBFS peak or -18 dBFS RMS, whichever comes first, and never by more than 40 dB so residue stays quiet.
  if (plan.normalize && peak >= 0.00001) gain = Math.max(gain, Math.min(100, 0.891 / peak, 0.126 / Math.sqrt(energy / L.length)));
  const fade = Math.min(Math.round(plan.fadeSeconds * sr), Math.floor(L.length / 2));
  for (let i = 0; i < L.length; i++) {
    let envelope = gain;
    if (i >= L.length - fade) envelope *= (L.length - 1 - i) / Math.max(1, fade - 1);
    if (plan.loop && i < fade) envelope *= i / Math.max(1, fade - 1);
    L[i] *= envelope; R[i] *= envelope;
  }
  const warnings = [];
  // A loop is meant to be cut at its end; a longer tail would break the join.
  if (!plan.loop && (tailPeak > 0.0001 || lastActive > 0)) warnings.push('TAIL_FADED_AT_BUDGET: increase tailSeconds for a longer natural decay');
  if (peak < 0.00001) warnings.push('SILENT_OUTPUT: inspect notes, envelopes, source levels and track mute');
  if (gain > 1) warnings.push('LEVEL_RAISED: quiet output raised by ' + (20 * Math.log10(gain)).toFixed(1) + ' dB; set normalize false to keep the original level');
  if (gain < 1) warnings.push('PEAK_ATTENUATED: output gain reduced to -0.3 dBFS ceiling');
  return { L, R, plan, metrics: { peakDbFS: 20 * Math.log10(Math.max(1e-12, peak * gain)), rmsDbFS: 10 * Math.log10(Math.max(1e-24, energy / L.length * gain ** 2)), renderMs: performance.now() - started, frames: L.length, sampleRate: sr, seconds: plan.seconds, tracks: project.tracks.length, seed: project.seed, engineVersion: project.provenance?.source || 'aurora-synth', ...(modern ? { instrument: 'guzheng-21', instrumentContractVersion: 1, voicing: plan.voicing } : {}), warnings } };
}
// Uint8Array/DataView WAV core works in browsers, Node and Workers.
export function encodePcmWav(L, R, sr, bitDepth = 24) {
  choice(bitDepth, [16, 24], 'bitDepth');
  if (L.length !== R.length) fail('INVALID_AUDIO', 'Channel lengths differ');
  const bytesPerSample = bitDepth / 8, bytes = new Uint8Array(44 + L.length * 2 * bytesPerSample), v = new DataView(bytes.buffer);
  const tag = (offset, s) => { for (let i = 0; i < s.length; i++) bytes[offset + i] = s.charCodeAt(i); };
  tag(0, 'RIFF'); v.setUint32(4, bytes.length - 8, true); tag(8, 'WAVE'); tag(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * 2 * bytesPerSample, true); v.setUint16(32, 2 * bytesPerSample, true); v.setUint16(34, bitDepth, true); tag(36, 'data'); v.setUint32(40, bytes.length - 44, true);
  let offset = 44;
  for (let i = 0; i < L.length; i++) for (const c of [L, R]) {
    const x = c[i]; if (!Number.isFinite(x)) fail('NONFINITE_AUDIO', 'Cannot encode nonfinite audio');
    const n = Math.round(Math.max(-1, Math.min(1, x)) * (bitDepth === 24 ? 8388607 : 32767));
    if (bitDepth === 16) v.setInt16(offset, n, true);
    else { bytes[offset] = n & 255; bytes[offset + 1] = (n >> 8) & 255; bytes[offset + 2] = (n >> 16) & 255; }
    offset += bytesPerSample;
  }
  return bytes;
}
