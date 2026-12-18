import { bounded, choice, fail } from '../../project.js';
import { GUZHENG_21_TUNING, GUZHENG_FINGERS, guzhengKeys, validateGuzhengId } from '../contract/score.js';

export function readIntent(intent, scope) {
  if (intent === undefined) return;
  guzhengKeys(intent, ['kind', 'pluck', 'trackIndex', 'eventId', 'string', 'rightFinger', 'leftFinger', 'harmonic'], 'intent');
  choice(intent.kind, ['tremolo-pluck', 'note'], 'intent.kind');
  if (intent.kind === 'tremolo-pluck') {
    guzhengKeys(intent, ['kind', 'pluck'], 'intent');
    choice(intent.pluck, ['soft', 'normal', 'strong'], 'intent.pluck');
    return { kind: intent.kind, fields: { pluck: intent.pluck } };
  }
  guzhengKeys(intent, ['kind', 'trackIndex', 'eventId', 'string', 'rightFinger', 'leftFinger', 'harmonic'], 'intent');
  const { kind, trackIndex, eventId, ...fields } = intent;
  bounded(trackIndex, 0, 7, 'intent.trackIndex', true);
  validateGuzhengId(eventId, 'intent.eventId');
  if (scope.kind !== 'note' || trackIndex !== scope.trackIndex || eventId !== scope.eventId || !Object.keys(fields).length) {
    fail('INVALID_ARGUMENT', 'A note intent must specify a field and match the selected note');
  }
  if (Object.hasOwn(fields, 'string')) bounded(fields.string, 1, GUZHENG_21_TUNING.length, 'intent.string', true);
  for (const finger of ['rightFinger', 'leftFinger']) {
    if (Object.hasOwn(fields, finger)) choice(fields[finger], GUZHENG_FINGERS, 'intent.' + finger);
  }
  if (Object.hasOwn(fields, 'harmonic')) {
    guzhengKeys(fields.harmonic, ['partial'], 'intent.harmonic');
    bounded(fields.harmonic.partial, 2, 8, 'intent.harmonic.partial', true);
    if (fields.string === undefined) fail('INVALID_ARGUMENT', 'Specify the string together with the harmonic partial');
    fields.harmonic = { partial: fields.harmonic.partial };
  }
  return { kind, fields };
}
