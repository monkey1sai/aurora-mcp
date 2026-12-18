import { GUZHENG_21_TUNING as tuning, GUZHENG_FINGERS, sameGuzhengValue } from '../contract/score.js';
import { readIntent } from './intent.js';
import { needsPress, physicalConflict, physicalEvent, pitchFits, PREPRESS_SECONDS, RING_SECONDS } from './physical.js';

const remedies = {
  'unplayable-pitch': ['choose-string', 'adjust-pitch'],
  'string-busy': ['choose-string', 'change-timing'],
  'hand-busy': ['change-fingering', 'change-timing'],
  timing: ['change-timing', 'simplify-technique'],
  'incompatible-actions': ['simplify-technique', 'change-fingering'],
  'no-solution': ['simplify-technique', 'change-timing'],
};
const MAX_ATTEMPTS = 60_000;
const MAX_STROKES = 12_000;

function diagnostic(trackIndex, event, [code, action, string, remedy]) {
  return { code, trackIndex, eventId: event.id, beat: event.beat,
    string: string ?? event.fields.string?.value ?? event.openString ?? null,
    action, remedies: remedy ? [remedy] : remedies[code] };
}

function choices(preferred, options, writable) {
  if (preferred === undefined) return options;
  return writable ? [preferred, ...options.filter(value => value !== preferred)] : [preferred];
}

function* candidates(event, original, requested, canChange, fixedPlayback, spb, order, reject) {
  const fixed = { ...original, ...requested };
  const adjustable = name => !Object.hasOwn(requested, name) && canChange(name);
  const fundamental = fixed.harmonic ? event.note - 12 * Math.log2(fixed.harmonic.partial) : event.note;
  const strings = tuning.map((_, i) => i + 1).sort((a, b) =>
    Math.abs(tuning[a - 1] - fundamental) - Math.abs(tuning[b - 1] - fundamental));
  if (fixedPlayback) {
    fixed.string ??= strings[0];
    fixed.hand ??= 'right';
  }
  const silent = event.vel === 0 || fixed.pluck === 'none';
  let pitchFound = false;
  for (const string of choices(fixed.string, strings, adjustable('string'))) {
    if ((!silent || fixed.harmonic) && !pitchFits(event, fixed, string)) continue;
    pitchFound = true;
    const press = !silent && needsPress(event, fixed, string);
    for (const hand of choices(fixed.hand, ['right', 'left'], adjustable('hand'))) {
      const primary = hand + 'Finger';
      const other = hand === 'right' ? 'leftFinger' : 'rightFinger';
      const contact = press || !!fixed.harmonic;
      const leadFingers = hand === 'right' ? ['thumb', 'index', 'middle'] : ['index', 'middle', 'thumb'];
      const phase = order % leadFingers.length;
      const fingers = [...leadFingers.slice(phase), ...leadFingers.slice(0, phase), ...GUZHENG_FINGERS.slice(3)];
      const primaryChoices = choices(fixed[primary], silent ? [undefined] : fingers, adjustable(primary));
      const otherChoices = choices(fixed[other], contact ? ['middle', 'index', 'thumb', 'ring', 'little'] : [undefined],
        contact && adjustable(other));
      for (const finger of primaryChoices) for (const secondary of otherChoices) {
        const fields = { ...fixed, string, hand, [primary]: finger, [other]: secondary };
        const physics = physicalEvent(event, fields, spb);
        if (physics.error) reject([...physics.error, string]);
        else yield { fields, physics };
      }
    }
  }
  if (!pitchFound) reject(['unplayable-pitch', fixed.harmonic ? 'harmonic' : 'string', fixed.string]);
}

function solvePassage(trackIndex, events, spb, intent, verify, relevant, detailed) {
  const conflicts = [];
  let strokes = 0;
  const notes = events.map(event => {
    const current = Object.fromEntries(Object.entries(event.fields).map(([field, entry]) => [field, entry.value]));
    const requested = relevant(event) ? intent?.fields ?? {} : {};
    const editable = new Map();
    const canChange = field => {
      if (!event.selected) return false;
      const entry = event.fields[field];
      if (!entry) return true;
      if (!editable.has(field)) {
        editable.set(field, entry.source === 'inferred' && !entry.protected &&
          verify?.({ trackIndex, eventId: event.id, field, beat: event.beat, dur: event.dur,
            note: event.note, vel: event.vel, ...entry }) === true);
      }
      return editable.get(field);
    };
    for (const [field, value] of Object.entries(requested)) {
      if (!sameGuzhengValue(current[field], value) && !canChange(field)) {
        conflicts.push(diagnostic(trackIndex, event, ['protected-field', field, current.string,
          event.fields[field]?.protected && event.fields[field].source === 'inferred' ? 'unlock-field' : 'edit-notation']));
      }
    }
    if ((requested.pluck ?? current.pluck) !== 'none' && event.vel !== 0) {
      const seconds = Math.min(event.dur, current.damp?.offsetBeats ?? Infinity) * spb;
      strokes += current.tremolo ? Math.max(1, Math.ceil(seconds * current.tremolo.rateHz)) :
        current.glissando ? tuning.length : 1;
    }
    return { event, current, requested, canChange };
  });
  if (conflicts.length) return { edits: [], conflicts };
  if (strokes > MAX_STROKES) return { edits: [],
    conflicts: [diagnostic(trackIndex, events.find(relevant), ['no-solution', 'play'])] };

  // Search chronologically and backtrack into earlier choices when a later note
  // makes them impossible. The prefix keeps long gestures and their tails visible.
  const stack = [];
  const selected = [];
  const prefixEnd = [];
  let index = 0, attempts = 0, failure;
  while (index >= 0 && index < notes.length) {
    const { event, current, requested, canChange } = notes[index];
    let cause;
    const frame = stack[index] ??= {
      iterator: candidates(event, current, requested, field => !intent && canChange(field),
        !event.selected || !!intent, spb, index, reason => { frame.cause = reason; }),
      cause: ['no-solution', 'play'],
    };
    const choice = frame.iterator.next();
    if (choice.done || ++attempts > MAX_ATTEMPTS) {
      if (!failure || index > failure.index) failure = { index, reason: frame.collision ?? frame.cause, previousId: frame.previousId };
      if (attempts > MAX_ATTEMPTS) break;
      stack.pop();
      index--;
      continue;
    }
    const candidate = choice.value;
    const from = event.beat * spb - PREPRESS_SECONDS;
    const dampers = candidate.physics.damp ? [candidate.physics.damp] : [];
    let previous = index - 1;
    for (; previous >= 0 && prefixEnd[previous] >= from; previous--) {
      const damper = selected[previous].physics.damp;
      if (damper) dampers.push(damper);
    }
    for (let i = index - 1; i > previous; i--) {
      cause = physicalConflict(selected[i].physics, candidate.physics, dampers, detailed);
      if (cause) {
        // Retain the exact failed pair through backtracking, not the last
        // candidate examined or the nearest note in submission order.
        if (!frame.collision) {
          frame.collision = [cause[0], cause[1], cause[2] ?? candidate.fields.string];
          if (detailed && cause[0] === 'string-busy') frame.previousId = events[i].id;
        }
        break;
      }
    }
    if (cause) continue;
    selected[index] = candidate;
    prefixEnd[index] = Math.max(prefixEnd[index - 1] ?? 0, (event.beat + event.dur) * spb + RING_SECONDS);
    index++;
  }
  if (index !== notes.length) {
    const conflict = diagnostic(trackIndex, events[failure.index], failure.reason);
    if (failure.previousId) conflict.previousId = failure.previousId;
    return { edits: [], conflicts: [conflict] };
  }
  const edits = notes.flatMap(({ event, current, requested }, i) => {
    if (!relevant(event)) return [];
    const proposal = intent ? requested : selected[i].fields;
    const fields = Object.fromEntries(Object.entries(proposal)
      .filter(([field, value]) => value !== undefined && !sameGuzhengValue(value, current[field])));
    return Object.keys(fields).length ? [{ trackIndex, eventId: event.id, fields }] : [];
  });
  return { edits, conflicts: [] };
}

function solveTrack({ trackIndex, events }, spb, intent, verify, detailed) {
  const relevant = event => event.selected && (intent?.kind !== 'tremolo-pluck' || event.fields.tremolo);
  const results = [];
  let start = 0, endOfTail = -Infinity;
  // A break longer than the worst possible gesture and resonance isolates a
  // passage. Nearby unselected notes still constrain both edges of the scope.
  for (let i = 0; i <= events.length; i++) {
    const event = events[i];
    if (!event || event.beat * spb - PREPRESS_SECONDS > endOfTail) {
      const passage = events.slice(start, i);
      if (passage.some(relevant)) results.push(solvePassage(trackIndex, passage, spb, intent, verify, relevant, detailed));
      start = i;
      endOfTail = -Infinity;
    }
    if (event) endOfTail = Math.max(endOfTail, (event.beat + event.dur) * spb + RING_SECONDS);
  }
  return { edits: results.flatMap(result => result.edits), conflicts: results.flatMap(result => result.conflicts) };
}

/** Internal host boundary. verify must be scoped to this one immutable input project. */
export function solveGuzheng(plan, intent, verify, { detailed = false } = {}) {
  const request = readIntent(intent, plan.scope);
  const tracks = plan.tracks.map(track => solveTrack(track, 60 / plan.bpm, request, verify, detailed));
  const conflicts = tracks.flatMap(result => result.conflicts);
  return { edits: conflicts.length ? [] : tracks.flatMap(result => result.edits), conflicts };
}

export function planGuzheng(plan, intent) {
  return solveGuzheng(plan, intent);
}
