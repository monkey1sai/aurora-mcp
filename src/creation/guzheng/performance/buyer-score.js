import { copy, fail, LIMITS, setTrack, validateEvent, validateProject } from '../../project.js';
import {
  GUZHENG_FIELDS, guzhengKeys, validateAuthoredGuzhengEvents, validateGuzhengId,
} from '../contract/score.js';
import { guzhengPerformancePlan } from '../contract/performance.js';
import { solveGuzheng } from './solver.js';
import { DAMP_SECONDS } from './physical.js';
import { GUZHENG_VOICE_FRAMES, guzhengStrokes, guzhengVoiceFrames } from '../../../dsp/guzheng/voices.js';

// A chord's beat remains the written beat. Spread attacks on a private playback
// copy only, so retries, reads and partial edits never accumulate delays.
export const ARPEGGIO_STEP = 0.15;
export function spreadChords(project) {
  if (!project.tracks.some(track => track.events.some(e => e.guzheng?.arpeggio))) return project;
  const playback = copy(project);
  for (const track of playback.tracks) {
    const occupied = new Set();
    for (const event of track.events) {
      const arp = event.guzheng?.arpeggio?.value;
      if (!arp) continue;
      const key = JSON.stringify([event.beat, arp.group, arp.order]);
      if (occupied.has(key)) fail('INVALID_ARGUMENT', event.id + '.arpeggio.order: use distinct orders within a chord');
      occupied.add(key);
      event.beat += arp.order * ARPEGGIO_STEP;
      if (event.beat + event.dur > project.lengthBeats + 1e-6) {
        fail('INVALID_ARGUMENT', event.id + '.arpeggio.order: leave room for the delayed note or shorten dur');
      }
    }
  }
  return validateProject(playback);
}

export function buyerConflicts(project, options) {
  const plan = guzhengPerformancePlan(spreadChords(project));
  return solveGuzheng(plan, undefined, undefined, options).conflicts;
}

// The DSP otherwise picks the nearest string, which may be higher than a
// pressed pitch. Use the solver's feasible choice without authoring it.
export function buyerPlayback(project) {
  const spread = spreadChords(project);
  if (!spread.tracks.some(t => t.events.some(e => e.type === 'on' && !e.guzheng?.string))) return spread;
  const { edits, conflicts } = solveGuzheng(guzhengPerformancePlan(spread));
  if (conflicts.length) return spread; // preserve existing renderer diagnostics for old scores
  const playback = copy(spread);
  const tracks = playback.tracks.map(t => new Map(t.events.map(e => [e.id, e])));
  for (const { trackIndex, eventId, fields } of edits) {
    if (!fields.string) continue;
    const event = tracks[trackIndex].get(eventId);
    event.guzheng ??= {};
    event.guzheng.string = { value: fields.string, source: 'inferred', protected: false };
  }
  return validateProject(playback);
}

// Count playback (including chord spreading and inferred strings), never the
// written durations. Each active track has its own DSP scheduling limit.
export function buyerVoiceBudget(playback, { sampleRate, frames, tailSeconds }) {
  const { tracks, seed, bpm } = guzhengPerformancePlan(playback);
  let used = 0;
  for (const { trackIndex, events } of tracks) {
    if (playback.tracks[trackIndex].mute) continue;
    const strokes = guzhengStrokes(events, bpm, seed);
    used = Math.max(used, guzhengVoiceFrames(strokes, bpm, sampleRate, frames));
  }
  const excess = Math.max(0, used - GUZHENG_VOICE_FRAMES);
  return { sampleRate, tailSeconds, used, limit: GUZHENG_VOICE_FRAMES, excess, fits: !excess,
    ...(excess ? { code: 'GUZHENG_RENDER_LIMIT', message: `Voice frames ${used} exceed ${GUZHENG_VOICE_FRAMES} by ${excess}. Add techniques.damp, reduce accompaniment or lower sampleRate.` } : {}) };
}

export function writeBuyerNotes(snapshot, notes) {
  if (!Array.isArray(notes) || !notes.length || notes.length > LIMITS.events) {
    fail('RESOURCE_LIMIT', 'notes: send 1..8192 edits per request');
  }
  const track = snapshot.tracks[0];
  const events = [...track.events];
  const positions = new Map(events.map((event, index) => [event.id, index]));
  const seen = new Set();
  for (const [index, patch] of notes.entries()) {
    guzhengKeys(patch, ['id', 'note', 'beat', 'dur', 'vel', 'techniques'], 'notes[' + index + '] (id, note, beat, dur, vel, techniques)');
    const { id, techniques, ...values } = patch;
    validateGuzhengId(id, 'notes[' + index + '].id');
    if (seen.has(id)) fail('INVALID_ARGUMENT', id + '.id: supply each note once');
    seen.add(id);
    if (!Object.keys(values).length && !Object.keys(techniques ?? {}).length) {
      fail('INVALID_ARGUMENT', id + ': include note, beat, dur, vel or techniques');
    }
    const position = positions.get(id) ?? events.length;
    const event = { type: 'on', id, ...events[position], ...values };
    if (techniques !== undefined) {
      const path = id + '.techniques';
      if (!techniques || typeof techniques !== 'object' || Array.isArray(techniques)) {
        fail('INVALID_ARGUMENT', path + ': send a map of technique names to values');
      }
      event.guzheng = { ...event.guzheng };
      for (const [field, value] of Object.entries(techniques)) {
        if (!GUZHENG_FIELDS.includes(field)) {
          const label = /^[a-zA-Z0-9_-]{1,40}$/.test(field) ? '.' + field : '';
          fail('INVALID_ARGUMENT', path + label + ': choose ' + GUZHENG_FIELDS.join(', '));
        }
        if (value === null) delete event.guzheng[field];
        else event.guzheng[field] = { value, source: 'user', protected: true };
      }
    }
    try {
      validateEvent(event, snapshot.lengthBeats, track.instrument);
    } catch (error) {
      if (error.code !== 'INVALID_ARGUMENT') throw error;
      const hint = error.message === 'Note exceeds project length' ? 'beat + dur must fit lengthBeats' :
        error.message.replace('guzheng.', 'techniques.').replace('.value', '').replace('event.', '');
      fail(error.code, id + '.' + hint);
    }
    events[position] = event;
  }
  validateAuthoredGuzhengEvents(events, track.events);
  const project = setTrack(snapshot, 0, { events }, snapshot.revision);
  const conflicts = buyerConflicts(project, { detailed: true });
  if (conflicts.length) {
    const { eventId, code, action, remedies, previousId, string } = conflicts[0];
    if (code === 'string-busy') {
      // Two 64-character IDs plus this guidance must fit the 300-character
      // buyer work error envelope.
      fail('GUZHENG_UNPLAYABLE', `${eventId}.${action}: string-busy on string ${string} with earlier ${previousId}. ` +
        `Set earlier techniques.damp at least ${DAMP_SECONDS} s before next pluck or press, or change string.`);
    }
    fail('GUZHENG_UNPLAYABLE', eventId + '.' + (action === 'play' ? 'beat/techniques' : action) +
      ': ' + code + '. ' + remedies.join(' or ') + (code === 'unplayable-pitch'
        ? '. Check note, string, bend and vibrato depth against open pitch + 0..300 cents' : ''));
  }
  return project;
}
