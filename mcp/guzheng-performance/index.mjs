import { createHash, randomUUID } from 'node:crypto';
import { bounded, copy, edited, fail, setTrack, validateProject } from '../../src/creation/project.js';
import { GUZHENG_FIELDS, guzhengKeys, sameGuzhengValue, validateAuthoredGuzhengEvents } from '../../src/creation/guzheng/contract/score.js';
import { applyGuzhengPerformance, guzhengPerformancePlan } from '../../src/creation/guzheng/contract/performance.js';
import { solveGuzheng } from '../../src/creation/guzheng/performance/solver.js';
import { composeGuzhengScene } from '../../src/creation/guzheng/performance/compose.js';

export { planGuzheng } from '../../src/creation/guzheng/performance/solver.js';
export { composeGuzhengScene };

function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).filter(key => value[key] !== undefined).sort()
      .map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

const digest = project => createHash('sha256').update(canonicalJson(project)).digest('hex');
const fieldKey = ({ trackIndex, eventId, field }) => JSON.stringify([trackIndex, eventId, field]);

function inferredFields(project) {
  const fields = new Map();
  for (const [trackIndex, track] of project.tracks.entries()) {
    if (!track.instrument) continue;
    for (const event of track.events) for (const [field, entry] of Object.entries(event.guzheng ?? {})) {
      if (entry.source !== 'inferred' || entry.protected) continue;
      const { id: eventId, beat, dur, note, vel } = event;
      const record = { trackIndex, eventId, field, beat, dur, note, vel, ...entry };
      fields.set(fieldKey(record), copy(record));
    }
  }
  return fields;
}

function verifyField(fields, evidence) {
  const { trackIndex, eventId, field, beat, dur, note, vel, value, source, protected: locked } = evidence;
  return source === 'inferred' && locked === false && GUZHENG_FIELDS.includes(field) &&
    sameGuzhengValue(fields.get(fieldKey(evidence)),
      { trackIndex, eventId, field, beat, dur, note, vel, value, source, protected: locked });
}

function successorFields(project, trusted, issued) {
  return [...inferredFields(project)].filter(([key, field]) => sameGuzhengValue(trusted.get(key), field) || issued?.(key, field));
}

const workKey = workId => 'guzheng-work:' + workId;
const unavailable = () => fail('GUZHENG_WORK_UNAVAILABLE', 'Guzheng work context is unavailable');
const recordFor = (callerId, project, fields) =>
  ({ callerId, revision: project.revision, digest: digest(project), fields });

/**
 * The host resolves the authenticated caller in the applicable product and
 * customer domain. Storage must serialize competing reads and writes of a key
 * and roll back failed callbacks. A provider may retry the callback. The work
 * UUID only selects a record, and the submitted score must match its digest.
 */
export function createGuzhengWorkService({ storage, resolveCaller } = {}) {
  if (typeof storage?.transaction !== 'function' || typeof resolveCaller !== 'function') {
    fail('INVALID_ARGUMENT', 'Host transaction storage and caller resolver are required');
  }

  async function caller(ctx) {
    const callerId = await resolveCaller(ctx);
    if (typeof callerId !== 'string' || !callerId.trim()) unavailable();
    return callerId;
  }

  async function onCurrent({ workId, project, expectedRevision }, ctx, operate) {
    const snapshot = validateProject(copy(project));
    const fingerprint = digest(snapshot);
    const callerId = await caller(ctx);
    const key = workKey(workId);
    return storage.transaction(async tx => {
      const record = await tx.get(key);
      if (!record || record.callerId !== callerId) unavailable();
      if ((expectedRevision !== undefined && expectedRevision !== record.revision) ||
          snapshot.revision !== record.revision || fingerprint !== record.digest) {
        fail('REVISION_CONFLICT', 'Guzheng work has a different current score');
      }
      const trusted = new Map(record.fields);
      const { result, fields } = await operate(snapshot, trusted, tx, record);
      if (fields !== undefined) {
        validateProject(result.project);
        if (result.project.revision !== record.revision + 1) {
          fail('REVISION_CONFLICT', 'Invalid guzheng successor revision');
        }
        await tx.put(key, recordFor(callerId, result.project, fields));
      }
      return { ...result, workId };
    });
  }

  return Object.freeze({
    async create({ project }, ctx) {
      const snapshot = validateProject(copy(project));
      const main = snapshot.tracks[0];
      if (snapshot.revision !== 0 || snapshot.tracks.length !== 1 || !main.instrument || main.events.length) {
        fail('INVALID_ARGUMENT', 'A newly created empty guzheng-21 project is required');
      }
      const callerId = await caller(ctx);
      const workId = randomUUID();
      return storage.transaction(async tx => {
        const key = workKey(workId);
        if (await tx.get(key)) fail('REVISION_CONFLICT', 'Guzheng work already exists');
        await tx.put(key, recordFor(callerId, snapshot, []));
        return { workId, project: snapshot };
      });
    },
    // Only a trusted host may publish guzheng-authored:<workId> in this
    // transactional store. Its canonical SHA-256 digests cover the empty
    // project and the exact author-only event array, including each field's
    // source and protection. No inferred defaults or partial damp gestures.
    async importScore(request, ctx) {
      guzhengKeys(request, ['workId', 'project', 'expectedRevision', 'trackIndex', 'events'], 'importScore');
      const { workId, project, expectedRevision, trackIndex, events } = request;
      if (typeof workId !== 'string' || !workId || !Number.isInteger(expectedRevision) ||
          trackIndex !== 0 || !Array.isArray(events) || !events.length) {
        fail('INVALID_ARGUMENT', 'Expected a work, revision, track zero and authored notes');
      }
      const notes = copy(events);
      return onCurrent({ workId, project, expectedRevision }, ctx, async (snapshot, _, tx, record) => {
        const track = snapshot.tracks[trackIndex];
        if (snapshot.tracks.length !== 1 || !track.instrument || track.events.length) {
          fail('GUZHENG_SCORE_EXISTS', 'An empty guzheng track is required');
        }
        const source = await tx.get('guzheng-authored:' + workId);
        if (!source || source.callerId !== record.callerId || source.workId !== workId ||
            source.trackIndex !== trackIndex || source.revision !== record.revision ||
            source.baseDigest !== record.digest || source.eventsDigest !== digest(notes)) unavailable();
        if (notes.some(event => event?.type !== 'on')) fail('INVALID_ARGUMENT', 'Expected authored notes');
        const candidate = setTrack(snapshot, trackIndex, { events: notes }, expectedRevision);
        validateAuthoredGuzhengEvents(notes);
        // Check feasibility without promoting any suggested fingers to authored data.
        const { conflicts } = solveGuzheng(guzhengPerformancePlan(candidate));
        if (conflicts.length) return { result: { status: 'conflict', project: snapshot, conflicts } };
        return { result: { status: 'applied', project: candidate, conflicts: [] }, fields: [] };
      });
    },
    compose({ scene, ...request }, ctx) {
      return onCurrent(request, ctx, (snapshot, trusted) => {
        const events = composeGuzhengScene({ scene, project: snapshot });
        const project = setTrack(snapshot, 0, { events: [...snapshot.tracks[0].events, ...events] });
        return { result: { project }, fields: successorFields(project, trusted, (_, field) => field.trackIndex === 0) };
      });
    },
    arrange({ scope, intent, ...request }, ctx) {
      const selectedScope = scope === undefined ? undefined : copy(scope);
      const selectedIntent = intent === undefined ? undefined : copy(intent);
      return onCurrent(request, ctx, (snapshot, trusted) => {
        const verify = evidence => verifyField(trusted, evidence);
        const result = applyGuzhengPerformance(snapshot, { scope: selectedScope }, {
          planGuzheng: plan => solveGuzheng(plan, selectedIntent, verify),
          verifyInferred: evidence => verify({ ...evidence, source: 'inferred', protected: false }),
        });
        if (result.status !== 'applied' || result.conflicts.length) return { result };
        const before = inferredFields(snapshot);
        const fields = successorFields(result.project, trusted, (key, field) => !sameGuzhengValue(before.get(key), field));
        return { result, fields };
      });
    },
    resize({ lengthBeats, ...request }, ctx) {
      return onCurrent(request, ctx, (snapshot, trusted) => {
        bounded(lengthBeats, 0.05, 720, 'lengthBeats');
        if (lengthBeats === snapshot.lengthBeats) return { result: { project: snapshot } };
        const project = edited(snapshot, next => { next.lengthBeats = lengthBeats; });
        return { result: { project }, fields: successorFields(project, trusted) };
      });
    },
    current(request, ctx) {
      return onCurrent(request, ctx, project => ({ result: { project } }));
    },
  });
}
