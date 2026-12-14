import { bounded, choice, copy, edited, fail, validateProject } from '../../project.js';
import {
  GUZHENG_21, GUZHENG_21_TUNING, GUZHENG_FIELDS, guzhengKeys, sameGuzhengValue, validateGuzhengFields, validateGuzhengId,
} from './score.js';

// Only this process's accepted solver edits are recorded here. Serialization carries no such evidence.
const appliedInferences = new WeakMap();

export const GUZHENG_SCOPE_KINDS = Object.freeze(['score', 'section', 'note']);
export const GUZHENG_CONFLICT_CODES = Object.freeze([
  'unplayable-pitch', 'string-busy', 'hand-busy', 'timing', 'incompatible-actions', 'no-solution',
  'protected-field', 'outside-scope',
]);
export const GUZHENG_REMEDIES = Object.freeze([
  'choose-string', 'change-fingering', 'change-timing', 'simplify-technique', 'adjust-pitch',
  'unlock-field', 'include-note', 'edit-notation',
]);

/** Section scope uses note onset in [startBeat, endBeat); all other notes remain visible as context. */
export function guzhengPerformancePlan(project, scope = { kind: 'score' }) {
  validateProject(project);
  guzhengKeys(scope, ['kind', 'trackIndex', 'startBeat', 'endBeat', 'eventId'], 'scope');
  choice(scope.kind, GUZHENG_SCOPE_KINDS, 'scope.kind');
  if (scope.kind === 'score') guzhengKeys(scope, ['kind'], 'scope');
  if (scope.kind === 'section') {
    guzhengKeys(scope, ['kind', 'trackIndex', 'startBeat', 'endBeat'], 'scope');
    bounded(scope.startBeat, 0, project.lengthBeats, 'scope.startBeat');
    bounded(scope.endBeat, 0, project.lengthBeats, 'scope.endBeat');
    if (scope.startBeat >= scope.endBeat) fail('INVALID_ARGUMENT', 'Section endBeat must be after startBeat');
  }
  if (scope.kind === 'note') {
    guzhengKeys(scope, ['kind', 'trackIndex', 'eventId'], 'scope');
    bounded(scope.trackIndex, 0, project.tracks.length - 1, 'scope.trackIndex', true);
    validateGuzhengId(scope.eventId, 'scope.eventId');
  }
  if (scope.trackIndex !== undefined) {
    bounded(scope.trackIndex, 0, project.tracks.length - 1, 'scope.trackIndex', true);
    if (!project.tracks[scope.trackIndex].instrument) fail('INVALID_ARGUMENT', 'Scope must refer to a guzheng-21 track');
  }

  const tracks = project.tracks.flatMap((track, trackIndex) => {
    if (!track.instrument) return [];
    const inTrack = scope.trackIndex === undefined || scope.trackIndex === trackIndex;
    const events = track.events.filter(event => event.type === 'on').map(({ id, note, beat, vel, dur, guzheng }) => {
      const selected = inTrack && (scope.kind === 'score' || (scope.kind === 'note'
        ? id === scope.eventId : beat >= scope.startBeat && beat < scope.endBeat));
      // An exact open-string match is a candidate. Harmonics and pitch bends may require a different string.
      const openString = (GUZHENG_21_TUNING.indexOf(note) + 1) || null;
      return { id, note, beat, vel, dur, selected, openString, fields: copy(guzheng ?? {}) };
    }).sort((a, b) => a.beat - b.beat || (a.id < b.id ? -1 : 1));
    return [{ trackIndex, instrument: { ...GUZHENG_21 }, events }];
  });
  if (!tracks.length) fail('GUZHENG_NOT_ENABLED', 'Enable guzheng-21 on a track before planning a performance');
  if (scope.kind === 'note' && !tracks.some(track => track.events.some(event => event.selected))) {
    fail('NOT_FOUND', 'Guzheng event not found on the selected track');
  }
  return { version: GUZHENG_21.version, revision: project.revision, seed: project.seed,
    bpm: project.globals['global.bpm'], lengthBeats: project.lengthBeats, scope: copy(scope), tracks };
}

function validateConflict(conflict, lengthBeats, find) {
  guzhengKeys(conflict, ['code', 'trackIndex', 'eventId', 'beat', 'string', 'action', 'remedies'], 'conflict');
  choice(conflict.code, GUZHENG_CONFLICT_CODES, 'conflict.code');
  validateGuzhengId(conflict.eventId, 'conflict.eventId');
  find(conflict.trackIndex, conflict.eventId);
  bounded(conflict.beat, 0, lengthBeats, 'conflict.beat');
  if (conflict.string !== null) bounded(conflict.string, 1, GUZHENG_21_TUNING.length, 'conflict.string', true);
  choice(conflict.action, ['play', ...GUZHENG_FIELDS], 'conflict.action');
  if (!Array.isArray(conflict.remedies) || !conflict.remedies.length || conflict.remedies.length > GUZHENG_REMEDIES.length) {
    fail('INVALID_ARGUMENT', 'conflict.remedies: expected at least one documented remedy');
  }
  for (const remedy of conflict.remedies) choice(remedy, GUZHENG_REMEDIES, 'conflict.remedy');
}

/**
 * The host supplies the synchronous solver as planGuzheng(plan) => { edits, conflicts }.
 * Each edit supplies { trackIndex, eventId, fields: { [field]: value } }. Inferred edits
 * are committed as a single revision. Pitch, time, event membership and other tracks' data stay intact.
 * A host can verify imported inference against its own trusted record via verifyInferred(field) => true.
 */
export function applyGuzhengPerformance(project, { scope, expectedRevision } = {}, { planGuzheng, verifyInferred } = {}) {
  const plan = guzhengPerformancePlan(project, scope);
  if (expectedRevision !== undefined) {
    bounded(expectedRevision, 0, 1000000, 'expectedRevision', true);
    if (expectedRevision !== project.revision) fail('REVISION_CONFLICT', 'Expected ' + expectedRevision + ', current ' + project.revision);
  }
  if (typeof planGuzheng !== 'function') fail('GUZHENG_PERFORMANCE_UNAVAILABLE', 'The guzheng-21 performance solver is not installed');
  if (verifyInferred !== undefined && typeof verifyInferred !== 'function') fail('INVALID_ARGUMENT', 'verifyInferred must be a host callback');

  const byTrack = new Map(plan.tracks.map(track => [track.trackIndex, new Map(track.events.map(event => [event.id, event]))]));
  const find = (trackIndex, eventId) => {
    const event = byTrack.get(trackIndex)?.get(eventId);
    if (!event) fail('INVALID_ARGUMENT', 'Performance result refers to an unknown guzheng event');
    return event;
  };
  const proposal = planGuzheng(copy(plan));
  guzhengKeys(proposal, ['edits', 'conflicts'], 'performance result');
  const eventCount = plan.tracks.reduce((total, track) => total + track.events.length, 0);
  const { edits, conflicts } = proposal;
  if (!Array.isArray(edits) || edits.length > eventCount || !Array.isArray(conflicts) || conflicts.length > eventCount * GUZHENG_FIELDS.length) {
    fail('INVALID_ARGUMENT', 'Invalid performance result edit or conflict count');
  }
  for (const conflict of conflicts) validateConflict(conflict, project.lengthBeats, find);
  const blocked = copy(conflicts), updates = new Map();
  const previousInferences = appliedInferences.get(project);
  const nextInferences = new Map(previousInferences);
  for (const edit of edits) {
    guzhengKeys(edit, ['trackIndex', 'eventId', 'fields'], 'performance edit');
    validateGuzhengId(edit.eventId, 'performance edit.eventId');
    const event = find(edit.trackIndex, edit.eventId);
    const key = edit.trackIndex + ':' + edit.eventId;
    if (updates.has(key)) fail('INVALID_ARGUMENT', 'Duplicate performance edit for one guzheng event');
    guzhengKeys(edit.fields, GUZHENG_FIELDS, 'performance edit.fields');
    const fields = Object.fromEntries(Object.entries(edit.fields).map(([field, value]) => [field, { value, source: 'inferred', protected: false }]));
    validateGuzhengFields(fields, event.dur);
    updates.set(key, fields);
    for (const [field, entry] of Object.entries(fields)) {
      const existing = event.fields[field];
      if (existing && sameGuzhengValue(existing.value, entry.value)) { delete fields[field]; continue; }
      const fieldKey = key + ':' + field;
      const note = { beat: event.beat, dur: event.dur, note: event.note, vel: event.vel };
      let remedy;
      if (!event.selected) remedy = 'include-note';
      else if (existing?.source === 'inferred' && existing.protected) remedy = 'unlock-field';
      else if (existing) {
        const current = { ...note, value: existing.value };
        const verified = existing.source === 'inferred' && (
          sameGuzhengValue(previousInferences?.get(fieldKey), current) || verifyInferred?.(copy({
            revision: project.revision, trackIndex: edit.trackIndex, eventId: event.id, field, ...current,
          })) === true
        );
        if (!verified) remedy = 'edit-notation';
      }
      if (remedy) blocked.push({
        code: remedy === 'include-note' ? 'outside-scope' : 'protected-field', trackIndex: edit.trackIndex, eventId: event.id,
        beat: event.beat, string: event.fields.string?.value ?? event.openString, action: field,
        remedies: [remedy],
      });
      else nextInferences.set(fieldKey, { ...note, value: copy(entry.value) });
    }
  }
  if (blocked.length) return { status: 'conflict', project, plan, conflicts: blocked };
  if (![...updates.values()].some(fields => Object.keys(fields).length)) return { status: 'unchanged', project, plan, conflicts: [] };
  const result = edited(project, next => {
    for (const { trackIndex } of plan.tracks) for (const event of next.tracks[trackIndex].events) {
      if (event.type !== 'on') continue;
      const fields = updates.get(trackIndex + ':' + event.id);
      if (fields && Object.keys(fields).length) event.guzheng = { ...event.guzheng, ...copy(fields) };
    }
  }, expectedRevision);
  appliedInferences.set(result, nextInferences);
  return { status: 'applied', project: result, plan: guzhengPerformancePlan(result, scope), conflicts: [] };
}
