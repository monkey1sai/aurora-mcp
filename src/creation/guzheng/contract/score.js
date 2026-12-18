import { bool, bounded, choice, fail } from '../../project.js';

export const GUZHENG_21 = Object.freeze({ id: 'guzheng-21', version: 1, tuning: 'd-pentatonic' });
// MIDI pitches in physical string order: string 1 is the highest (D6), string 21 the lowest (D2).
export const GUZHENG_21_TUNING = Object.freeze([
  86, 83, 81, 78, 76, 74, 71, 69, 66, 64, 62, 59, 57, 54, 52, 50, 47, 45, 42, 40, 38,
]);
export const GUZHENG_FIELD_SOURCES = Object.freeze(['score', 'user', 'inferred']);
export const GUZHENG_HANDS = Object.freeze(['right', 'left']);
export const GUZHENG_FINGERS = Object.freeze(['thumb', 'index', 'middle', 'ring', 'little']);
export const GUZHENG_PLUCKS = Object.freeze(['soft', 'normal', 'strong', 'none']);
export const GUZHENG_DIRECTIONS = Object.freeze(['ascending', 'descending']);
export const GUZHENG_VOICES = Object.freeze(['melody', 'accompaniment']);

// Strict public shapes. Keep rejected provider values and unexpected keys out of error text.
export function guzhengKeys(value, allowed, path) {
  const prototype = value && typeof value === 'object' ? Object.getPrototypeOf(value) : undefined;
  if ((prototype !== Object.prototype && prototype !== null) || Object.keys(value).some(key => !allowed.includes(key))) {
    fail('INVALID_ARGUMENT', path + ': expected an object with only documented fields');
  }
}

export function validateGuzhengId(value, path) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) {
    fail('INVALID_ARGUMENT', path + ': expected 1..64 ASCII letters, digits, underscores or hyphens');
  }
}

export function validateGuzhengInstrument(instrument) {
  guzhengKeys(instrument, ['id', 'version', 'tuning'], 'track.instrument');
  if (instrument.id !== GUZHENG_21.id || instrument.version !== GUZHENG_21.version || instrument.tuning !== GUZHENG_21.tuning) {
    fail('INVALID_ARGUMENT', 'Unsupported track.instrument contract or tuning');
  }
}

export function withGuzhengEventIds(events) {
  return events.map((event, index) => event.type === 'on' ? { ...event, id: 'note-' + (index + 1) } : event);
}

const stringNumber = (value, path) => bounded(value, 1, GUZHENG_21_TUNING.length, path, true);
const finger = (value, path) => choice(value, GUZHENG_FINGERS, path);
const fieldChecks = {
  string: stringNumber,
  hand: (value, path) => choice(value, GUZHENG_HANDS, path),
  rightFinger: finger,
  leftFinger: finger,
  pluck: (value, path) => choice(value, GUZHENG_PLUCKS, path),
  damp(value, path, duration) {
    guzhengKeys(value, ['offsetBeats', 'hand', 'finger'], path);
    bounded(value.offsetBeats, 0, duration, path + '.offsetBeats');
    choice(value.hand, GUZHENG_HANDS, path + '.hand');
    if (value.finger !== undefined) finger(value.finger, path + '.finger');
  },
  bend(value, path, duration) {
    guzhengKeys(value, ['points'], path);
    if (!Array.isArray(value.points) || value.points.length < 1 || value.points.length > 32) {
      fail('INVALID_ARGUMENT', path + '.points: expected 1..32 points');
    }
    let previous = -1;
    for (const point of value.points) {
      guzhengKeys(point, ['offsetBeats', 'cents'], path + '.point');
      bounded(point.offsetBeats, 0, duration, path + '.point.offsetBeats');
      bounded(point.cents, -300, 300, path + '.point.cents');
      if (point.offsetBeats <= previous) fail('INVALID_ARGUMENT', path + ': point offsets must increase');
      previous = point.offsetBeats;
    }
  },
  vibrato(value, path, duration) {
    guzhengKeys(value, ['offsetBeats', 'depthCents', 'rateHz'], path);
    bounded(value.offsetBeats, 0, duration, path + '.offsetBeats');
    bounded(value.depthCents, 0, 200, path + '.depthCents');
    bounded(value.rateHz, 0.1, 16, path + '.rateHz');
  },
  tremolo(value, path) {
    guzhengKeys(value, ['rateHz'], path);
    bounded(value.rateHz, 1, 24, path + '.rateHz');
  },
  glissando(value, path) {
    guzhengKeys(value, ['direction', 'toString'], path);
    choice(value.direction, GUZHENG_DIRECTIONS, path + '.direction');
    stringNumber(value.toString, path + '.toString');
  },
  harmonic(value, path) {
    guzhengKeys(value, ['partial'], path);
    bounded(value.partial, 2, 8, path + '.partial', true);
  },
  arpeggio(value, path) {
    guzhengKeys(value, ['group', 'order'], path);
    validateGuzhengId(value.group, path + '.group');
    bounded(value.order, 0, 127, path + '.order', true);
  },
  voice: (value, path) => choice(value, GUZHENG_VOICES, path),
};
export const GUZHENG_FIELDS = Object.freeze(Object.keys(fieldChecks));

export function validateGuzhengFields(fields, duration) {
  guzhengKeys(fields, GUZHENG_FIELDS, 'guzheng');
  for (const [field, entry] of Object.entries(fields)) {
    const path = 'guzheng.' + field;
    guzhengKeys(entry, ['value', 'source', 'protected'], path);
    fieldChecks[field](entry.value, path + '.value', duration);
    choice(entry.source, GUZHENG_FIELD_SOURCES, path + '.source');
    bool(entry.protected, path + '.protected');
  }
}

export function sameGuzhengValue(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && sameGuzhengValue(a[key], b[key]));
}

/** Call on validated event input for an authored add/replace, with the prior events of the same track. */
export function validateAuthoredGuzhengEvents(events, previousEvents = []) {
  const prior = new Map(previousEvents.filter(event => event.type === 'on').map(event => [event.id, event.guzheng]));
  for (const event of events) {
    if (event.type !== 'on') continue;
    for (const [field, entry] of Object.entries(event.guzheng ?? {})) {
      if (entry.source === 'inferred' && !sameGuzhengValue(entry, prior.get(event.id)?.[field])) {
        fail('INVALID_ARGUMENT', 'Authored technique changes must use source "user" or "score"');
      }
    }
  }
}
