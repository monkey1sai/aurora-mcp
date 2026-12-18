import { GUZHENG_21_TUNING as tuning } from '../contract/score.js';
import { pluckVelocity } from '../../../dsp/guzheng/selection.js';

export const RING_SECONDS = 4.5;
export const DAMP_SECONDS = 0.24;
export const PREPRESS_SECONDS = 0.065;
const EPSILON = 1e-8;
const ATTACK = 0.032;
const REACH = 4;
const MOVE = 65; // Strings per second outside the hand's existing span.
const FINGER_RECOVERY = 0.012;

export function pitchFits(event, fields, string) {
  const open = tuning[string - 1];
  if (fields.harmonic) return Math.round(open + 12 * Math.log2(fields.harmonic.partial)) === event.note;
  const offsets = [0, ...(fields.bend?.points.map(point => point.cents) ?? [])];
  const depth = fields.vibrato?.depthCents ?? 0;
  const base = (event.note - open) * 100;
  return base + Math.min(...offsets) - depth >= 0 && base + Math.max(...offsets) + depth <= 300;
}

export function needsPress(event, fields, string) {
  return !fields.harmonic && (event.note !== tuning[string - 1] ||
    fields.bend?.points.some(point => point.cents !== 0) || fields.vibrato?.depthCents > 0);
}

// Durations constrain gestures. An open string's sound can outlive both hands' actions.
export function physicalEvent(event, f, spb) {
  const { string, hand, damp, glissando, harmonic, tremolo } = f;
  const start = event.beat * spb;
  const stop = start + event.dur * spb;
  const muted = !pluckVelocity({ vel: event.vel, fields: { pluck: { value: f.pluck } } });
  const dampAt = damp ? start + damp.offsetBeats * spb : Infinity;
  const actions = { right: [], left: [] };
  const strings = [];
  const pressed = !muted && needsPress(event, f, string);
  const fingerOf = side => f[side + 'Finger'];
  const act = (side, at, end, from, to, action, exclusive = false, finger = fingerOf(side)) => {
    actions[side].push({ at, end, from, to, action, exclusive, finger });
  };
  let pressureAt;
  const sound = (number, at, until, driven, press = false) => {
    strings.push({ number, at, driven, press, retuneAt: press ? pressureAt : at,
      tail: Math.min(at + RING_SECONDS, until + DAMP_SECONDS) });
  };
  if (damp) act(damp.hand, dampAt, dampAt + 0.052, string, string, 'damp', false, damp.finger);
  if (muted) return { actions, strings, damp: damp && { string, at: dampAt } };
  if ((glissando && (tremolo || harmonic)) || (harmonic && (f.bend || f.vibrato)) ||
      (pressed && hand === 'left')) return { error: ['incompatible-actions', 'play'] };

  if (pressed) {
    const onsetPressure = event.note !== tuning[string - 1] || f.bend?.points[0]?.offsetBeats === 0;
    const offset = f.vibrato && !f.bend && !onsetPressure ? f.vibrato.offsetBeats * spb : 0;
    const at = onsetPressure ? start - PREPRESS_SECONDS : start + offset;
    const end = Math.min(stop, dampAt);
    const action = f.bend ? 'bend' : f.vibrato ? 'vibrato' : 'string';
    if (end <= at) return { error: ['timing', action] };
    pressureAt = at;
    act('left', at, end, string, string, action, true);
  }
  if (harmonic) {
    const touch = hand === 'right' ? 'left' : 'right';
    act(touch, start - 0.025, start + 0.03, string, string, 'harmonic');
  }
  if (glissando) {
    const direction = glissando.direction === 'ascending' ? -1 : 1;
    const distance = (glissando.toString - string) * direction;
    if (distance <= 0) return { error: ['incompatible-actions', 'glissando'] };
    const step = (stop - start) / (distance + 1);
    if (step < 0.018) return { error: ['timing', 'glissando'] };
    act(hand, start, start + distance * step + ATTACK, string, glissando.toString, 'glissando', true);
    for (let i = 0; i <= distance; i++) {
      sound(string + i * direction, start + i * step, i ? Infinity : dampAt,
        start + i * step + ATTACK, i === 0 && pressed);
    }
  } else if (tremolo) {
    const end = Math.min(stop, dampAt);
    const interval = 1 / tremolo.rateHz;
    for (let i = 0; i === 0 || start + i * interval < end - EPSILON; i++) {
      const at = start + i * interval;
      act(hand, at, at + ATTACK, string, string, 'tremolo', true);
    }
    // A retrigger on the string before the last stroke would cut the authored tremolo.
    sound(string, start, dampAt, actions[hand].at(-1).end, pressed);
  } else {
    act(hand, start, start + ATTACK, string, string, 'play');
    sound(string, start, dampAt, start + ATTACK, pressed);
  }
  for (const side of Object.keys(actions)) {
    actions[side].sort((a, b) => a.at - b.at);
    const collision = handConflict(actions[side], actions[side], true);
    if (collision) return { error: collision };
  }
  return { actions, strings, damp: damp && { string, at: dampAt } };
}

function handConflict(first, second, same = false) {
  let cursor = 0;
  for (const a of first) {
    while (second[cursor] && second[cursor].end + tuning.length / MOVE <= a.at) cursor++;
    for (let j = cursor; j < second.length; j++) {
      const b = second[j];
      if (b.at >= a.end + tuning.length / MOVE) break;
      if (same && b.at === a.at && b === a) continue;
      const [past, next] = a.at <= b.at ? [a, b] : [b, a];
      if (past.end > next.at + EPSILON) {
        const span = Math.max(a.from, a.to, b.from, b.to) - Math.min(a.from, a.to, b.from, b.to);
        if (a.exclusive || b.exclusive || span > REACH || !a.finger || !b.finger ||
            a.finger === b.finger || a.from === b.from) return ['hand-busy', b.action];
      } else if (Math.abs(past.to - next.from) > REACH + MOVE * (next.at - past.end + EPSILON)) {
        return ['timing', b.action];
      } else if (past.action === 'play' && next.action === 'play' && past.finger === next.finger &&
          next.at - past.end < FINGER_RECOVERY - EPSILON) {
        return ['timing', b.action];
      }
    }
  }
}

// A sweep can collide on a string other than its starting string.
const busy = (action, string, detailed) => detailed ? ['string-busy', action, string] : ['string-busy', action];

export function physicalConflict(first, second, dampers, detailed = false) {
  for (const a of first.strings) for (const b of second.strings) {
    if (a.number !== b.number) continue;
    const [past, next] = a.at <= b.at ? [a, b] : [b, a];
    if (next.at < past.driven - EPSILON) return busy('string', past.number, detailed);
    // Pressing a still-ringing string retunes the previous sound. A sounding but
    // unchanged open string can be retriggered without waiting out its decay.
    const retuneAt = Math.min(next.at, next.retuneAt);
    if ((past.press || next.press) && retuneAt < past.tail - EPSILON) {
      const damped = dampers.some(d => d.string === past.number && d.at >= past.driven - EPSILON &&
        d.at + DAMP_SECONDS <= retuneAt + EPSILON);
      if (!damped) return busy('string', past.number, detailed);
    }
  }
  if (second.damp && first.strings.some(s => s.number === second.damp.string &&
      s.at < second.damp.at && second.damp.at < s.driven - EPSILON)) return busy('damp', second.damp.string, detailed);
  if (first.damp && second.strings.some(s => s.number === first.damp.string &&
      s.at < first.damp.at && first.damp.at < s.driven - EPSILON)) return busy('damp', first.damp.string, detailed);
  return handConflict(first.actions.right, second.actions.right) ?? handConflict(first.actions.left, second.actions.left);
}
