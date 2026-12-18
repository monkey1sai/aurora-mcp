import { copy, fail, LIMITS, setTrack, validateEvent, validateProject } from '../../project.js';
import {
  GUZHENG_FIELDS, guzhengKeys, validateAuthoredGuzhengEvents, validateGuzhengId, sameGuzhengValue,
} from '../contract/score.js';
import { guzhengPerformancePlan } from '../contract/performance.js';
import { solveGuzheng } from './solver.js';
import { DAMP_SECONDS } from './physical.js';
import { GUZHENG_VOICE_FRAMES, guzhengStrokes, guzhengVoiceFrames } from '../../../dsp/guzheng/voices.js';

// A chord's beat remains the written beat. Spread attacks on a private playback
// copy only, so retries, reads and partial edits never accumulate delays.
export const ARPEGGIO_STEP = 0.15;
// A declaration names one complete group on the buyer's single track.
// Never infer timing mode from beat spacing or a group name alone.
export function expandedMembers(project, groups) {
  const members = new Set();
  if (!Array.isArray(groups) || groups.length > LIMITS.events / 2) fail('INVALID_ARGUMENT', 'Invalid expandedArpeggios');
  if (!groups.length) return members;
  if (project.tracks.length !== 1) fail('INVALID_ARGUMENT', 'Expanded arpeggios require a single guzheng track');
  const byId = new Map(), counts = new Map(), seen = new Set();
  for (const event of project.tracks[0].events) {
    const arp = event.guzheng?.arpeggio?.value;
    if (!arp) continue;
    byId.set(event.id, event);
    counts.set(arp.group, (counts.get(arp.group) ?? 0) + 1);
  }
  for (const declaration of groups) {
    guzhengKeys(declaration, ['group', 'eventIds'], 'expandedArpeggios');
    const { group, eventIds } = declaration;
    validateGuzhengId(group, 'expandedArpeggios.group');
    if (seen.has(group) || !Array.isArray(eventIds) || eventIds.length < 2 || eventIds.length > 128 ||
        counts.get(group) !== eventIds.length) fail('INVALID_ARGUMENT', 'List each expanded group once with all its members');
    seen.add(group);
    let previous = -Infinity;
    for (const [order, id] of eventIds.entries()) {
      validateGuzhengId(id, 'expandedArpeggios.eventIds');
      const event = byId.get(id), arp = event?.guzheng.arpeggio.value;
      if (members.has(id) || arp?.group !== group || arp.order !== order || event.beat <= previous) {
        fail('INVALID_ARGUMENT', 'Expanded members must match event ids, group, consecutive order from zero and strictly increasing beats');
      }
      members.add(id);
      previous = event.beat;
    }
  }
  return members;
}

export function spreadChords(project, groups = []) {
  const expanded = expandedMembers(project, groups);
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
      if (!expanded.has(event.id)) event.beat += arp.order * ARPEGGIO_STEP;
      if (event.beat + event.dur > project.lengthBeats + 1e-6) {
        fail('INVALID_ARGUMENT', event.id + '.arpeggio.order: leave room for the delayed note or shorten dur');
      }
    }
  }
  return validateProject(playback);
}

export function buyerConflicts(project, options, groups) {
  const plan = guzhengPerformancePlan(spreadChords(project, groups));
  return solveGuzheng(plan, undefined, undefined, options).conflicts;
}

// The DSP otherwise picks the nearest string, which may be higher than a
// pressed pitch. Use the solver's feasible choice without authoring it.
export function buyerPlayback(project, groups) {
  const spread = spreadChords(project, groups);
  if (!spread.tracks.some(t => t.events.some(e => e.type === 'on' && !e.guzheng?.string))) return spread;
  return resolvePlayback(spread).playback;
}

export function resolvePlayback(spread) {
  const { edits, conflicts } = solveGuzheng(guzhengPerformancePlan(spread));
  if (conflicts.length || !edits.some(edit => edit.fields.string)) return { playback: spread, conflicts };
  const playback = copy(spread);
  const tracks = playback.tracks.map(t => new Map(t.events.map(e => [e.id, e])));
  for (const { trackIndex, eventId, fields } of edits) {
    if (!fields.string) continue;
    const event = tracks[trackIndex].get(eventId);
    event.guzheng ??= {};
    event.guzheng.string = { value: fields.string, source: 'inferred', protected: false };
  }
  return { playback: validateProject(playback), conflicts };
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

// Reconstruct imported finger assignments without exposing the claimed
// values to the solver. Recheck retained claims after edits, even when an
// adjacent note (rather than the finger's own event) changed.
export function verifyBuyerFingers(project, groups, claims) {
  if (!claims.length) return [];
  const bare = copy(project);
  const events = new Map(bare.tracks[0].events.map(e => [e.id, e]));
  const retained = [];
  for (const [id, field] of claims) {
    const fields = events.get(id)?.guzheng, entry = fields?.[field];
    if (entry?.source !== 'inferred') continue; // explicitly edited or removed
    if (entry.protected || !['leftFinger', 'rightFinger'].includes(field)) {
      fail('INVALID_ARGUMENT', 'Only unprotected solver finger assignments may be verified');
    }
    retained.push([id, field, entry.value]);
    delete fields[field];
  }
  const { edits, conflicts } = solveGuzheng(guzhengPerformancePlan(spreadChords(bare, groups)));
  const issued = new Map(edits.map(edit => [edit.eventId, edit.fields]));
  for (const [id, field, value] of retained) {
    if (conflicts.length || !sameGuzhengValue(issued.get(id)?.[field], value)) {
      fail('INVALID_ARGUMENT', id + '.' + field + ': inferred finger does not match the current solver result');
    }
  }
  return retained.map(([id, field]) => [id, field]);
}

export function writeBuyerNotes(snapshot, notes, groups) {
  return prepareBuyerNotes(snapshot, notes, groups).project;
}

export function prepareBuyerNotes(snapshot, notes, groups = [], priorClaims = []) {
  if (!Array.isArray(notes) || !notes.length || notes.length > LIMITS.events) {
    fail('RESOURCE_LIMIT', 'notes: send 1..8192 edits per request');
  }
  const track = snapshot.tracks[0];
  const events = [...track.events];
  const positions = new Map(events.map((event, index) => [event.id, index]));
  const seen = new Set();
  for (const [index, patch] of notes.entries()) {
    guzhengKeys(patch, ['id', 'note', 'beat', 'dur', 'vel', 'techniques', 'notation'], 'notes[' + index + ']');
    const { id, techniques, notation, ...values } = patch;
    validateGuzhengId(id, 'notes[' + index + '].id');
    if (seen.has(id)) fail('INVALID_ARGUMENT', id + '.id: supply each note once');
    seen.add(id);
    if (!Object.keys(values).length && !Object.keys(techniques ?? {}).length) {
      fail('INVALID_ARGUMENT', id + ': include note, beat, dur, vel or techniques');
    }
    const position = positions.get(id) ?? events.length;
    const event = { type: 'on', id, ...events[position], ...values };
    if (notation !== undefined) {
      if (track.events.length || techniques !== undefined) fail('INVALID_ARGUMENT', 'Use notation only on an empty work, without techniques on that note');
      guzhengKeys(notation, GUZHENG_FIELDS, id + '.notation');
      event.guzheng = copy(notation);
    }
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
  const claims = [...priorClaims];
  if (track.events.length) validateAuthoredGuzhengEvents(events, track.events);
  else {
    const authored = copy(events);
    for (const event of authored) {
      for (const [field, entry] of Object.entries(event.guzheng ?? {})) {
        if (entry.source !== 'inferred') continue;
        claims.push([event.id, field]);
        delete event.guzheng[field];
      }
    }
    validateAuthoredGuzhengEvents(authored);
  }
  const project = setTrack(snapshot, 0, { events }, snapshot.revision);
  const verified = verifyBuyerFingers(project, groups, claims);
  const conflicts = buyerConflicts(project, { detailed: true }, groups);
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
  return { project, verified };
}
