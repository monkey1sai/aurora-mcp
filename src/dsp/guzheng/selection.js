// Roots and pitch corrections measured from the licensed attacks at 48 kHz.
const ROOTS = [
  [53, [['53-v1-rr2', 15]]],
  [57, [['57-v1-rr1', 11]]],
  [60, [['60-v1-rr1', 7], ['60-v1-rr2', 7]]],
  [62, [['62-v1-rr1', -8]]],
  [67, [['67-v1-rr1', -5], ['67-v1-rr2', 1]], ['67-v2-rr1', -5]],
  [72, [['72-v1-rr2', -1]]],
  [74, [['74-v1-rr1', -5]]],
];

// Retune replacement recordings to the selected root before pitch gestures.
const replacements = new Map([
  ['57-v1-rr1', ['60-v1-rr2', -296]], ['60-v1-rr1', ['60-v1-rr2', 0]],
  ['67-v1-rr1', ['67-v2-rr1', 0]], ['67-v1-rr2', ['67-v2-rr1', 6]],
]);
export function naturalRecording(id) {
  return replacements.get(id) ?? [id, 0];
}

export function pluckVelocity(event) {
  const pluck = event.fields.pluck?.value;
  if (pluck === 'none' || event.vel === 0) return 0;
  if (pluck === 'soft') return Math.min(event.vel, 0.48);
  if (pluck === 'strong') return Math.max(event.vel, 0.72);
  return event.vel;
}

export function pickGuzhengAttack(event, seed, velocity = pluckVelocity(event)) {
  let closest = ROOTS[0];
  for (const root of ROOTS) {
    if (Math.abs(root[0] - event.note) < Math.abs(closest[0] - event.note)) closest = root;
  }
  const [midi, variants, strong] = closest;
  let hash = seed | 0;
  for (let i = 0; i < event.id.length; i++) hash = Math.imul(hash ^ event.id.charCodeAt(i), 16777619);
  const [id, cents] = strong && velocity >= 0.68 ? strong : variants[(hash >>> 0) % variants.length];
  return { id, ratio: 2 ** ((event.note - midi - cents / 100) / 12) };
}
