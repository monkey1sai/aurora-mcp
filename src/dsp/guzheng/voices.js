import { GUZHENG_21_TUNING } from '../../creation/guzheng/contract/score.js';
import { LIMITS } from '../../creation/project.js';
import { pickGuzhengAttack, pluckVelocity } from './selection.js';

export const GUZHENG_VOICE_FRAMES = 18_000_000;
const RING_SECONDS = 4.5;
const DAMP_SECONDS = 0.24;
const unsupported = message => Object.assign(new Error(message), { code: 'GUZHENG_TECHNIQUE_UNAVAILABLE' });
export const midiHz = note => 440 * 2 ** ((note - 69) / 12);
export const modeFitsRenderBand = (hz, sampleRate) => hz * 1.35 <= sampleRate * 0.45;

function nearestString(note) {
  return GUZHENG_21_TUNING.reduce((closest, pitch, index) =>
    Math.abs(pitch - note) < Math.abs(GUZHENG_21_TUNING[closest - 1] - note) ? index + 1 : closest, 1);
}

function actionsFor(event, order) {
  const { fields } = event;
  const velocity = pluckVelocity(event);
  const damp = fields.damp?.value;
  const stop = damp ? event.beat + damp.offsetBeats : Infinity;
  const partial = fields.harmonic?.value.partial;
  const fundamental = partial ? event.note - 12 * Math.log2(partial) : event.note;
  const string = fields.string?.value ?? (partial ? nearestString(fundamental) : event.openString ?? nearestString(event.note));
  if (!velocity) return damp ? [{ event, string, order, beat: stop, velocity: 0 }] : [];

  const gliss = fields.glissando?.value;
  const rateHz = fields.tremolo?.value.rateHz;
  if (partial && Math.round(GUZHENG_21_TUNING[string - 1] + 12 * Math.log2(partial)) !== event.note) {
    throw unsupported('The harmonic pitch does not match the requested partial of the string');
  }
  const first = { event, order, string, beat: event.beat, velocity, stop, partial, rateHz, subdivided: !!(gliss || rateHz) };
  if (!gliss) return [first];
  if (rateHz || partial) throw unsupported('A single glissando cannot also specify tremolo or harmonic');
  const step = gliss.direction === 'ascending' ? -1 : 1;
  const distance = (gliss.toString - string) * step;
  if (distance < 0) throw unsupported('The glissando direction does not lead to its end string');

  const actions = [first];
  for (let index = 1; index <= distance; index++) {
    const target = string + index * step;
    const beat = event.beat + index * event.dur / (distance + 1);
    // The starting note retains its authored bend, vibrato and damper. The
    // remaining strokes are open strings, each with its own pitch and tail.
    const fields = { rightFinger: event.fields.rightFinger };
    const pluck = { ...event, id: `${event.id}#${index}`, note: GUZHENG_21_TUNING[target - 1], beat, fields };
    actions.push({ ...first, event: pluck, beat, string: target, stop: Infinity });
  }
  return actions;
}

/** Resolve physical strokes once for sample scoping, work accounting, and synthesis. */
export function guzhengStrokes(events, bpm, seed) {
  const byString = Array.from({ length: GUZHENG_21_TUNING.length }, () => []);
  for (const [order, event] of events.entries()) {
    for (const action of actionsFor(event, order)) byString[action.string - 1].push(action);
  }
  const strokes = [];
  const byTime = (a, b) => a.beat - b.beat || a.order - b.order;
  for (const actions of byString) {
    actions.sort(byTime);
    for (const [index, action] of actions.entries()) {
      const { event, beat, rateHz, velocity, partial, string } = action;
      if (!velocity) continue;
      const end = Math.min(action.stop, actions[index + 1]?.beat ?? Infinity,
        rateHz ? event.beat + event.dur : Infinity);
      const interval = rateHz ? bpm / (60 * rateHz) : 0;
      const boundaryTolerance = rateHz ? 4 * Number.EPSILON * Math.max(1, Math.abs(end)) : 0;
      // Only one tremolo can generate strokes on a string at any moment; the
      // next attack or damper ends it. The validated rate bounds expansion.
      for (let strike = 0; ; strike++) {
        const at = beat + strike * interval;
        if (strike && (!rateHz || at + boundaryTolerance >= end)) break;
        const stop = Math.min(end, rateHz ? at + interval : Infinity);
        const effort = velocity * (strike % 2 ? 0.76 : 1);
        const pitch = partial ? GUZHENG_21_TUNING[string - 1] : event.note;
        const id = strike ? `${event.id}#${strike}` : event.id;
        const attack = pickGuzhengAttack({ ...event, id, note: pitch }, seed, effort);
        strokes.push({ event, beat: at, stop, order: action.order, string, velocity: effort, attack, partial,
          subdivided: action.subdivided });
      }
    }
  }
  return strokes.sort(byTime);
}

// A preflight counts the same scheduled work without allocating voices or
// stopping at the first overflow. Rendering always enforces the hard limit.
function schedule(strokes, bpm, sampleRate, frames, voices) {
  const secondsPerBeat = 60 / bpm;
  const release = Math.ceil(sampleRate * DAMP_SECONDS);
  const ring = Math.ceil(sampleRate * RING_SECONDS);
  let work = 0;
  let endVoices = 0;
  for (const stroke of strokes) {
    const position = stroke.beat * secondsPerBeat * sampleRate;
    const start = stroke.subdivided ? Math.floor(position) : Math.round(position);
    const stop = Math.round(stroke.stop * secondsPerBeat * sampleRate);
    const duration = Math.min(ring, frames - start, stop - start + release);
    // The onset envelope is zero at the first frame of each voice.
    if (duration < 2) continue;
    if (stroke.partial && !modeFitsRenderBand(midiHz(stroke.event.note), sampleRate)) {
      throw unsupported('The harmonic is above the renderable band at this sample rate');
    }
    work += duration;
    if (voices && work > GUZHENG_VOICE_FRAMES) {
      throw Object.assign(new Error('Guzheng voice duration exceeds the renderer budget'), { code: 'GUZHENG_RENDER_LIMIT' });
    }
    if (start + duration === frames && ++endVoices > LIMITS.events) {
      throw Object.assign(new Error('Too many guzheng voices can remain active at the end of a track'), { code: 'GUZHENG_RENDER_LIMIT' });
    }
    voices?.push({ ...stroke, start, stop, duration });
  }
  return work;
}

export function guzhengVoiceFrames(strokes, bpm, sampleRate, frames) {
  return schedule(strokes, bpm, sampleRate, frames, null);
}

export function guzhengRenderVoices(strokes, bpm, sampleRate, frames) {
  const voices = [];
  schedule(strokes, bpm, sampleRate, frames, voices);
  return voices;
}

export function guzhengTrackVoices(events, hasAutomation, { sampleRate, frames }, seed, bpm) {
  if (hasAutomation) {
    throw Object.assign(new Error('Guzheng automation must be expressed as note techniques for this renderer'),
      { code: 'GUZHENG_AUTOMATION_UNAVAILABLE' });
  }
  return guzhengRenderVoices(guzhengStrokes(events, bpm, seed), bpm, sampleRate, frames);
}
