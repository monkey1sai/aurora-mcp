import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { createProject, setTrack } from '../../src/creation/project.js';
import { GUZHENG_21 } from '../../src/creation/guzheng/contract/score.js';
import { applyGuzhengPerformance, guzhengPerformancePlan } from '../../src/creation/guzheng/contract/performance.js';
import { pluckVelocity } from '../../src/dsp/guzheng/selection.js';
import { guzhengRenderVoices, guzhengStrokes } from '../../src/dsp/guzheng/voices.js';
import { composeGuzhengScene, createGuzhengWorkService, planGuzheng } from '../guzheng-performance/index.mjs';
import { physicalConflict, physicalEvent, pitchFits } from '../../src/creation/guzheng/performance/physical.js';

const mark = (value, source = 'score', locked = false) => ({ value, source, protected: locked });
const note = (id, beat, pitch, dur = 1, guzheng = {}, vel = 0.61) =>
  ({ type: 'on', id, beat, note: pitch, dur, vel, guzheng });
const empty = (seed = 12) =>
  createProject({ seed, instrument: GUZHENG_21, axes: { rhythm: { bpm: 75, bars: 16 } } });
const score = events => setTrack(empty(), 0, { events });
const noteScope = eventId => ({ kind: 'note', trackIndex: 0, eventId });
const noteIntent = (eventId, fields) => ({ ...noteScope(eventId), ...fields });
const tremolo = mark({ rateHz: 12 });
const wire = value => JSON.parse(JSON.stringify(value));
function fingerprint(data) {
  const canonical = JSON.stringify(data, (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  return createHash('sha256').update(canonical).digest('hex');
}

function host() {
  const permissions = new WeakMap();
  const records = new Map();
  let pending = Promise.resolve();
  let writes = 0, attempts = 0, interrupted = false;
  const storage = {
    transaction(callback) {
      const operation = pending.then(async () => {
        const draft = new Map();
        const result = await callback({
          async get(key) {
            const value = draft.get(key) ?? records.get(key);
            return value === undefined ? undefined : wire(value);
          },
          async put(key, value) {
            attempts++;
            draft.set(key, wire(value));
          },
        });
        if (interrupted && draft.size) {
          interrupted = false;
          throw new Error('fixture interrupted before transaction commit');
        }
        for (const [key, value] of draft) records.set(key, value);
        writes += draft.size;
        return result;
      });
      pending = operation.catch(() => {});
      return operation;
    },
  };
  const service = () => createGuzhengWorkService({ storage, resolveCaller: async ctx => permissions.get(ctx) });
  const identity = callerId => {
    const ctx = {};
    permissions.set(ctx, callerId);
    return ctx;
  };
  return {
    service, identity,
    writes: () => writes,
    attempts: () => attempts,
    interrupt: () => { interrupted = true; },
    // Simulates an independent host attestation, never a public request field.
    attest({ workId, project, events }, ctx, overrides = {}) {
      records.set('guzheng-authored:' + workId, {
        callerId: permissions.get(ctx), workId, trackIndex: 0, revision: project.revision,
        baseDigest: fingerprint(project), eventsDigest: fingerprint(events), ...overrides,
      });
    },
    // Existing server-owned authored data for solver tests.
    authoredFixture(project, ctx) {
      const workId = randomUUID();
      records.set('guzheng-work:' + workId, { callerId: permissions.get(ctx), revision: project.revision,
        digest: fingerprint(project), fields: [] });
      return { workId, project };
    },
  };
}

test('legacy digest requires exact recovery, then stores one snapshot and serializes competing note edits', async () => {
  const h = host(), ctx = h.identity('owner'), other = h.identity('other');
  const project = score([note('start', 0, 62)]);
  const { workId } = h.authoredFixture(project, ctx);
  const work = { workId, project, expectedRevision: project.revision };
  await assert.rejects(h.service().readScore({ workId }, ctx), { code: 'GUZHENG_ORIGINAL_REQUIRED' });
  await assert.rejects(h.service().restoreScore(work, other), { code: 'GUZHENG_WORK_UNAVAILABLE' });
  await assert.rejects(h.service().restoreScore({ ...work, project: { ...project, title: 'edited' } }, ctx), { code: 'REVISION_CONFLICT' });
  assert.equal(h.attempts(), 0);
  const mutable = { ...work };
  const restoring = h.service().restoreScore(mutable, ctx);
  mutable.workId = randomUUID();
  await restoring;
  await h.service().restoreScore(work, ctx);
  assert.deepEqual(await h.service().readScore({ workId }, ctx), { workId, project });
  assert.equal(h.writes(), 1);
  const edit = { workId, expectedRevision: project.revision, notes: [{ id: 'start', vel: 0.4 }] };
  const pair = await Promise.allSettled([h.service().writeNotes(edit, ctx), h.service().writeNotes(edit, ctx)]);
  assert.equal(pair[0].value.project.revision, project.revision + 1);
  assert.equal(pair[1].reason.code, 'REVISION_CONFLICT');
  assert.equal(h.writes(), 2);
  assert.deepEqual(await h.service().readScore({ workId }, ctx), pair[0].value);
});

test('note batches reject invalid provenance, duplicate ids, impossible gestures and stale snapshots before put', async () => {
  const h = host(), ctx = h.identity('owner'), service = h.service();
  const work = await service.create({ project: empty() }, ctx);
  const write = (notes, extra = {}) => service.writeNotes({ workId: work.workId, expectedRevision: 0, notes, ...extra }, ctx);
  const first = { id: 'a', note: 62, beat: 0, dur: 1, vel: 0.7, techniques: { string: 11 } };
  for (const [notes, code] of [
    [[first, first], 'INVALID_ARGUMENT'],
    [[{ ...first, techniques: { string: { value: 11, source: 'inferred', protected: false } } }], 'INVALID_ARGUMENT'],
    [[first, { ...first, id: 'b' }], 'GUZHENG_UNPLAYABLE'],
    [[{ ...first, techniques: { bend: { points: Array(33).fill({ offsetBeats: 0, cents: 0 }) } } }], 'INVALID_ARGUMENT'],
  ]) await assert.rejects(write(notes), { code });
  await assert.rejects(write([first], { project: { ...work.project, title: 'edited' } }), { code: 'REVISION_CONFLICT' });
  assert.equal(h.attempts(), 1);
  const result = await write([first]);
  assert.equal(result.project.revision, 1);
  assert.equal(h.writes(), 2);
});

test('buyer arpeggios keep written beats for edits and use staggered attacks for finger recovery and trimming', async () => {
  const h = host(), ctx = h.identity('owner'), service = h.service();
  const { workId } = await service.create({ project: empty() }, ctx);
  const notes = [62, 64].map((pitch, order) => ({
    id: 'arc' + order, beat: 0, note: pitch, dur: 1, vel: 0.6,
    techniques: { string: 11 - order, hand: 'right', rightFinger: 'thumb', arpeggio: { group: 'a', order } },
  }));
  const work = await service.writeNotes({ workId, expectedRevision: 0, notes }, ctx);
  const result = await service.arrange({ ...work, scope: noteScope('arc1') }, ctx);
  assert.deepEqual(result.conflicts, []);
  assert.deepEqual(result.project.tracks[0].events.map(e => e.beat), [0, 0]);
  await assert.rejects(service.resize({ ...result, lengthBeats: 1 }, ctx), /arc1.arpeggio.order/);
  assert.deepEqual((await service.readScore({ workId }, ctx)).project, result.project);
});

test('scene produces seeded, scene-dependent editable notes within beat and voice budgets', () => {
  const project = empty();
  const scene = '雨後留白，月下古箏';
  const notes = composeGuzhengScene({ project, scene });
  assert.deepEqual(notes, composeGuzhengScene({ project: wire(project), scene }));
  assert.notDeepEqual(notes, composeGuzhengScene({ project: empty(199), scene }));
  const dance = composeGuzhengScene({ project, scene: '暴雨奔流，急促舞步' });
  assert.ok(dance.length > notes.length);
  assert.ok(new Set(notes.map(event => event.note)).size > 3);
  assert.ok(notes.every(event => event.beat >= 0 && event.beat + event.dur <= project.lengthBeats + 1e-7));
  assert.deepEqual(project.tracks[0].events, []);
  const composed = setTrack(project, 0, { events: notes });
  const plan = guzhengPerformancePlan(composed);
  assert.deepEqual(planGuzheng(plan), { edits: [], conflicts: [] });
  const voices = guzhengStrokes(plan.tracks[0].events, plan.bpm, plan.seed);
  assert.equal(guzhengRenderVoices(voices, plan.bpm, 48_000, 4_800_000).length, notes.length);
  assert.throws(() => composeGuzhengScene({ project: composed, scene }), { code: 'GUZHENG_SCORE_EXISTS' });
  const short = { ...empty(), lengthBeats: 0.05 };
  assert.equal(composeGuzhengScene({ project: short, scene })[0].dur, 0.05);
});

test('requested scene tremolos preserve the seeded score and produce multiple playable strokes', () => {
  const project = { ...empty(46), lengthBeats: 120 };
  const description = '山間流水，平穩起伏';
  const scene = description + '，加入搖指';
  const plain = composeGuzhengScene({ project, scene: description });
  assert.ok(plain.every(event => !event.guzheng.tremolo));
  const notes = composeGuzhengScene({ project, scene });
  assert.deepEqual(notes, composeGuzhengScene({ project: wire(project), scene }));
  const undecorated = wire(notes);
  for (const event of undecorated) delete event.guzheng.tremolo;
  assert.deepEqual(undecorated, plain);
  assert.deepEqual(project.tracks[0].events, []);
  const plan = guzhengPerformancePlan(setTrack(project, 0, { events: notes }));
  assert.deepEqual(planGuzheng(plan), { edits: [], conflicts: [] });
  const strokes = guzhengStrokes(plan.tracks[0].events, plan.bpm, plan.seed);
  const voices = guzhengRenderVoices(strokes, plan.bpm, 48_000, 4_800_000);
  assert.ok(voices.length > notes.length);
  for (const event of notes.filter(e => e.guzheng.tremolo)) {
    const technique = event.guzheng.tremolo;
    assert.deepEqual(technique, mark({ rateHz: technique.value.rateHz }, 'inferred'));
    assert.ok(voices.filter(voice => voice.event.id === event.id).length >= 4);
  }
});

test('a mixed section of a generated scene softens exactly two tremolos and retains all velocities', () => {
  const project = { ...empty(46), lengthBeats: 120 };
  const notes = composeGuzhengScene({ project, scene: '山間流水，平穩起伏，加入搖指' });
  const targets = notes.filter(event => event.guzheng.tremolo);
  assert.ok(targets.length >= 4);
  const [, first, second, after] = targets;
  const scope = { kind: 'section', startBeat: first.beat, endBeat: after.beat };
  assert.ok(notes.some(e => e.beat > first.beat && e.beat < second.beat && !e.guzheng.tremolo));
  const composed = setTrack(project, 0, { events: notes });
  const before = wire(composed);
  const intent = { kind: 'tremolo-pluck', pluck: 'soft' };
  const result = applyGuzhengPerformance(composed, { scope }, { planGuzheng: plan => planGuzheng(plan, intent) });
  assert.equal(result.status, 'applied', JSON.stringify(result.conflicts));
  assert.deepEqual(composed, before);
  const expected = wire(before);
  expected.revision++;
  for (const target of [first, second]) {
    expected.tracks[0].events.find(e => e.id === target.id).guzheng.pluck = mark('soft', 'inferred');
    const updated = result.plan.tracks[0].events.find(e => e.id === target.id);
    assert.equal(updated.vel, target.vel);
    assert.equal(pluckVelocity(updated), Math.min(target.vel, 0.48));
  }
  assert.deepEqual(result.project, expected);
});

test('scene ornaments respect short durations, negation and the following hand attack', () => {
  const scene = '流水，搖指';
  for (const request of ['流水，加入摇指', 'flowing water with tremolo']) {
    const notes = composeGuzhengScene({ project: empty(), scene: request });
    assert.ok(notes.some(e => e.guzheng.tremolo));
    assert.ok(notes.some(e => !e.guzheng.tremolo));
  }
  const short = { ...empty(), lengthBeats: 0.05 };
  assert.ok(composeGuzhengScene({ project: short, scene }).every(e => !e.guzheng.tremolo));
  for (const negative of ['流水，不要加入搖指', 'flowing water without tremolo']) {
    assert.ok(composeGuzhengScene({ project: empty(), scene: negative }).every(e => !e.guzheng.tremolo));
  }
  const legato = createProject({ instrument: GUZHENG_21, axes: {
    rhythm: { bars: 8, bpm: 75, rest: 0 }, expression: { articulation: 1 },
  } });
  const notes = composeGuzhengScene({ project: legato, scene });
  assert.ok(notes.length > 1);
  for (const [i, event] of notes.slice(0, -1).entries()) {
    assert.ok(Math.abs(event.beat + event.dur - notes[i + 1].beat) < 1e-7);
    assert.equal(event.guzheng.tremolo, undefined);
  }
  assert.deepEqual(planGuzheng(guzhengPerformancePlan(setTrack(legato, 0, { events: notes }))).conflicts, []);
});

test('scene requests distinguish local negation, conflicting instructions and technique word boundaries', () => {
  // One open thumb cadence lasting half a second, with no next attack to block it.
  const project = { ...empty(), lengthBeats: 0.625 };
  const cadence = scene => {
    const notes = composeGuzhengScene({ project, scene });
    assert.equal(notes.length, 1, scene);
    const [event] = notes;
    assert.equal(event.dur, project.lengthBeats, scene);
    assert.equal(event.guzheng.rightFinger.value, 'thumb', scene);
    return event.guzheng.tremolo;
  };
  for (const scene of [
    '不斷搖指的流水', '不疾不徐的搖指', '流水、加入搖指', '無風的月夜加入搖指',
    '不要刮奏、加入搖指', '月夜加入Tremolo的旋律', 'no drums, add tremolo', '搖指不斷',
    '特別加入搖指', '持續搖指不要停',
    '搖指', 'tremolo', '請用搖指', '想要搖指', '請在第二段加入搖指', 'please add tremolo',
    '離別的月夜加入搖指', '送別時加入搖指', '月夜，搖指不要太快', 'add tremolo in the second verse',
    '離別加入搖指', '送別加入搖指', '搖指別太快',
    '不要刮奏，加入搖指', '加入搖指，不要刮奏', '加入搖指，不要停', '別停，加入搖指',
    '加入搖指；刮奏就不用了', '搖指，取消泛音', '算了，加入搖指', 'never mind. add tremolo',
    'add tremolo. never mind the drums', 'tremolo, do not stop', 'skip drums; add tremolo',
    '加入搖指，不要太快', '加入搖指，但不要停', '加入搖指，還是不要刮奏好了', '加入搖指，刮奏沒必要',
    'add tremolo, no drums', 'add tremolo, but no drums', 'tremolo, please do not stop',
    '搖指，山間流水，平穩起伏', '沒必要，加入搖指',
  ]) assert.ok(cadence(scene), scene);
  for (const scene of [
    '安靜的月夜，沒有搖指', '月夜，搖指就不用了', '月夜，搖指免了', '除了搖指都可以',
    '勿用搖指的月夜', '拿掉搖指', 'quiet night, tremolo off', 'tremolo-free melody',
    '无须摇指', '不要用快速搖指', '禁用搖指', '搖指關掉', 'no fast tremolo', 'avoid using tremolo', 'tremolo not needed',
    '前半加入搖指，後半不要搖指', '搖指免了、再加入搖指', 'add tremolo, no tremolo',
    '勿用 tremolo', 'without 搖指', '月夜', 'pretremolo', 'tremolophone', 'tremolo_2', 'étremolo',
    '月夜，不想要搖指', '不必搖指', '不能有搖指', 'no need for tremolo', 'skip tremolo', 'non-tremolo melody',
    '請不要在第二段加入搖指', '請不要在第二段到尾聲的整段音樂中使用很輕的搖指',
    'please never under any circumstances add tremolo', 'no need to include any tremolo',
    '請問什麼是搖指', '關於搖指的說明', '如何加入搖指', '只是在討論加入搖指', '請舉例使用搖指',
    'tremolo?', 'a discussion of tremolo', 'learn to use tremolo', 'I might add tremolo', 'add tremolos',
    '加入搖指，第二段不必搖指', 'skip tremolo, add tremolo', '搖指，請不要在很後面的段落加入搖指',
    '說明夜曲加入搖指', 'only discuss music with tremolo', 'tremolo in a dictionary', 'no tremolos, add tremolo',
    '搖指，就不用了', '加入搖指，還是不要了', 'add tremolo. never mind.',
    '搖指。算了', '搖指、免了', '搖指；請取消它', '搖指！還是別加了', '搖指，撤回前面的要求',
    '搖指，請不要加了', '加入搖指，放慢一點，還是不要了', '搖指，取消，加入搖指',
    'tremolo, please remove it', 'add tremolo; cancel that', 'tremolo! scratch that', 'add tremolo, actually no',
    'tremolo. forget it.', 'add tremolo，算了吧', '搖指，never mind', '月夜，還是不要了', 'never mind',
    '加入搖指，還是不要好了', '山間流水，平穩起伏，加入搖指，還是不要好了',
    '加入搖指，但不要', '加入搖指，或者不要', '加入搖指，沒必要', 'add tremolo, but no', 'add tremolo, or not',
    '加入搖指，似乎不太合適', '加入搖指，月夜，沒有也可以', '搖指，不要停，還是不要好了',
    '搖指，不要刮奏但還是不要', 'tremolo, not too fast or not at all', 'add tremolo, perhaps I would rather not',
  ]) assert.equal(cadence(scene), undefined, scene);
});

test('a trailing technique after an ideographic comma leaves the seeded melody intact', () => {
  const project = empty();
  const plain = composeGuzhengScene({ project, scene: '流水' });
  const requested = composeGuzhengScene({ project, scene: '流水、加入搖指' });
  assert.ok(requested.some(event => event.guzheng.tremolo));
  assert.deepEqual(requested, composeGuzhengScene({ project, scene: '流水，加入搖指' }));
  const melody = wire(requested);
  for (const event of melody) delete event.guzheng.tremolo;
  assert.deepEqual(melody, plain);
});

test('75 BPM section touches only original tremolos with onset from 40 through under 50 seconds', () => {
  const project = score([
    note('carried-in', 49, 62, 2, { tremolo }),
    note('at-start', 50, 69, 2, { tremolo }),
    note('plain', 55, 64),
    note('inside', 60, 74, 1, { tremolo }, 0.25),
    note('at-end', 62.5, 71, 1, { tremolo }),
  ]);
  // Carry-in and in-range tremolos use opposite hands so both schedules can play.
  project.tracks[0].events[0].guzheng.hand = mark('left');
  const scope = { kind: 'section', startBeat: 50, endBeat: 62.5 };
  const intent = { kind: 'tremolo-pluck', pluck: 'soft' };
  const before = wire(project);
  const result = applyGuzhengPerformance(project, { scope }, { planGuzheng: plan => planGuzheng(plan, intent) });
  assert.equal(result.status, 'applied', JSON.stringify(result.conflicts));
  const expected = wire(project);
  expected.revision++;
  for (const index of [1, 3]) expected.tracks[0].events[index].guzheng.pluck = mark('soft', 'inferred');
  assert.deepEqual(result.project, expected);
  assert.deepEqual(project, before);
  const assigned = result.plan.tracks[0].events;
  assert.equal(pluckVelocity(assigned[1]), 0.48);
  assert.equal(pluckVelocity(assigned[3]), 0.25);
  assert.equal(pluckVelocity({ ...assigned[1], vel: 0, fields: { pluck: mark('strong') } }), 0);
  const atNote = guzhengPerformancePlan(project, noteScope('inside'));
  const strong = planGuzheng(atNote, { kind: 'tremolo-pluck', pluck: 'strong' });
  assert.deepEqual(strong.edits, [{ trackIndex: 0, eventId: 'inside', fields: { pluck: 'strong' } }]);
  assert.equal(pluckVelocity({ ...assigned[3], fields: { pluck: mark('strong') } }), 0.72);
  assert.deepEqual(planGuzheng(atNote, { kind: 'tremolo-pluck', pluck: 'normal' }).edits[0].fields, { pluck: 'normal' });
  assert.throws(() => planGuzheng(atNote, { kind: 'tremolo-pluck', pluck: 'none' }), { code: 'INVALID_ARGUMENT' });
  assert.ok(!planGuzheng(atNote).edits.some(edit => Object.hasOwn(edit.fields, 'pluck')));
});

test('fully damped prior note permits prepress on its string and preserves the original relative slide', async () => {
  const { service, identity, authoredFixture } = host();
  const ctx = identity('solo:composer');
  const bend = mark({ points: [{ offsetBeats: 0, cents: 0 }, { offsetBeats: 0.2, cents: 50 }] });
  for (const [prior, shouldApply, shift] of [
    [{ damp: mark({ hand: 'right', offsetBeats: 0.15 }) }, true, 0],
    [{ damp: mark({ hand: 'right', offsetBeats: 0.44 }) }, false, 13],
  ]) {
    const project = score([note('prior', shift, 62, 1, { string: mark(11), ...prior }),
      note('target', shift + 0.6, 64, 1, { bend })]);
    const work = authoredFixture(project, ctx);
    const options = { scope: noteScope('target'), intent: noteIntent('target', { string: 11 }) };
    const result = await service().arrange({ ...work, ...options }, ctx);
    if (shouldApply) {
      assert.equal(result.status, 'applied', JSON.stringify(result.conflicts));
      assert.equal(result.project.tracks[0].events[1].note, 64);
      assert.deepEqual(result.project.tracks[0].events[1].guzheng.bend, bend);
      assert.deepEqual(result.project.tracks[0].events[0], project.tracks[0].events[0]);
    } else {
      assert.equal(result.status, 'conflict');
      assert.equal(result.conflicts[0].eventId, 'target');
      assert.equal(result.conflicts[0].code, 'string-busy');
      assert.deepEqual(result.project, project);
    }
  }
});

test('paired harmonic substitutions survive service recreation and reject wrong partials and ambiguous targets', async () => {
  const { service, identity, authoredFixture, attempts } = host();
  const ctx = identity('solo:player');
  for (const [id, pitch, beat, first, second] of [
    ['d-cadence', 74, 8, [11, 2], [16, 4]],
    ['a-reply', 81, 17.25, [8, 2], [13, 4]],
  ]) {
    const project = score([note(id, beat, pitch)]);
    const scope = noteScope(id);
    const intent = ([string, partial]) => noteIntent(id, { string, harmonic: { partial } });
    const work = authoredFixture(project, ctx);
    const initial = await service().arrange({ ...work, scope, intent: intent(first) }, ctx);
    assert.equal(initial.status, 'applied');
    const prepared = initial.project;
    const before = attempts();
    const invalid = await service().arrange({ workId: work.workId, project: prepared,
      scope, intent: intent([first[0], second[1]]) }, ctx);
    assert.equal(invalid.status, 'conflict');
    assert.equal(invalid.conflicts[0].code, 'unplayable-pitch');
    assert.deepEqual(invalid.project, prepared);
    assert.equal(attempts(), before);
    const applied = await service().arrange({ workId: work.workId, project: wire(prepared), scope, intent: intent(second) }, ctx);
    assert.equal(applied.status, 'applied');
    const event = applied.project.tracks[0].events[0];
    assert.equal(event.note, pitch);
    assert.deepEqual(event.guzheng, { string: mark(second[0], 'inferred'), harmonic: mark({ partial: second[1] }, 'inferred') });
    const plan = guzhengPerformancePlan(prepared, scope);
    for (const bad of [{ harmonic: { partial: 4 } }, { string: 22 }, { leftFinger: 'palm' }, {}]) {
      assert.throws(() => planGuzheng(plan, noteIntent(id, bad)), { code: 'INVALID_ARGUMENT' });
    }
    assert.throws(() => planGuzheng(plan, noteIntent('wrong-event', { string: 16 })), { code: 'INVALID_ARGUMENT' });
  }
});

test('both hands, rapid repositioning, glissando strokes and releases constrain a scoped plan', () => {
  const solve = (events, id) => applyGuzhengPerformance(score(events), { scope: noteScope(id) }, { planGuzheng });
  const twoHands = [
    note('anchor', 1, 38, 0.1, { hand: mark('right') }),
    note('far', 1.06, 86, 0.1),
  ];
  const split = solve(twoHands, 'far');
  assert.equal(split.status, 'applied', JSON.stringify(split.conflicts));
  assert.equal(split.project.tracks[0].events[1].guzheng.hand.value, 'left');
  assert.deepEqual(split.project.tracks[0].events[0], twoHands[0]);
  const tail = solve([note('long', 2, 64, 5, { hand: mark('right') }),
    note('next', 2.5, 66, 1, { hand: mark('right') })], 'next');
  assert.equal(tail.status, 'applied');
  const nextOutside = [
    note('selected', 4, 38, 0.1, { hand: mark('right') }),
    note('later-outside', 4.06, 86, 0.1, { hand: mark('right') }),
  ];
  const blockedByLater = solve(nextOutside, 'selected');
  assert.equal(blockedByLater.status, 'conflict');
  assert.equal(blockedByLater.conflicts[0].eventId, 'later-outside');
  assert.deepEqual(blockedByLater.project.tracks[0].events, nextOutside);
  const remote = [note('remote', 1, 1), note('selected', 25, 69)];
  assert.equal(solve(remote, 'selected').status, 'applied');
  assert.equal(applyGuzhengPerformance(score(remote), {}, { planGuzheng }).status, 'conflict');
  const gliss = note('sweep', 5, 62, 1, { string: mark(11), glissando: mark({ direction: 'ascending', toString: 6 }) });
  const inSweep = solve([gliss, note('inside-gliss', 5 + 2 / 6, 66, 1)], 'inside-gliss');
  assert.equal(inSweep.status, 'conflict');
  assert.equal(inSweep.conflicts[0].code, 'string-busy');
  const harmonic = note('touch', 8, 74, 1, { string: mark(11), harmonic: mark({ partial: 2 }), hand: mark('right') });
  const clash = solve([harmonic, note('left-at-touch', 8, 38, 1, { hand: mark('left') })], 'left-at-touch');
  assert.equal(clash.status, 'conflict');
  assert.ok(clash.conflicts[0].remedies.length);
  const rub = note('rub', 11, 64, 1, { string: mark(11), vibrato: mark({ offsetBeats: 0.2, depthCents: 30, rateHz: 6 }) });
  const blocked = solve([rub, note('left-damp', 11.5, 62, 1, { string: mark(11), pluck: mark('none'),
    damp: mark({ hand: 'left', offsetBeats: 0 }) })], 'left-damp');
  assert.equal(blocked.status, 'conflict');
});

test('transactional handoff rejects tampering, another caller, another domain, wrong work and replay', async () => {
  const { service, identity, authoredFixture, attempts, writes } = host();
  const author = identity('solo-shop:alice');
  const stranger = identity('solo-shop:bob');
  const otherDomain = identity('hosted-shop:alice');
  const project = score([note('one', 1, 62, 1, { tremolo }), note('two', 4, 69, 1, { tremolo })]);
  const work = authoredFixture(project, author);
  const other = authoredFixture(project, author);
  const request = (work, pluck) => ({ workId: work.workId, project: work.project,
    intent: { kind: 'tremolo-pluck', pluck } });
  const [soft, rival, separate] = await Promise.allSettled([
    service().arrange(request(work, 'soft'), author),
    service().arrange(request(work, 'strong'), author),
    service().arrange(request(other, 'normal'), author),
  ]);
  assert.equal(soft.value.status, 'applied');
  assert.equal(rival.reason.code, 'REVISION_CONFLICT');
  assert.ok(separate.value.project.tracks[0].events.every(event => event.guzheng.pluck.value === 'normal'));
  assert.equal(writes(), 2);
  const latest = wire(soft.value);
  assert.equal((await service().arrange(request(latest, 'soft'), author)).status, 'unchanged');
  const reordered = Object.fromEntries(Object.entries(latest.project).reverse());
  assert.deepEqual(await service().current({ workId: latest.workId, project: reordered }, author),
    { workId: latest.workId, project: latest.project });
  for (const ctx of [stranger, otherDomain, { callerId: 'solo-shop:alice', workId: latest.workId }, identity(' ')]) {
    await assert.rejects(service().current(latest, ctx), { code: 'GUZHENG_WORK_UNAVAILABLE' });
    await assert.rejects(service().arrange(request(latest, 'strong'), ctx), { code: 'GUZHENG_WORK_UNAVAILABLE' });
  }
  const tampered = wire(latest.project);
  tampered.tracks[0].events[1].guzheng.pluck.value = 'strong';
  await assert.rejects(service().arrange(request({ ...latest, project: tampered }, 'normal'), author),
    { code: 'REVISION_CONFLICT' });
  await assert.rejects(service().current({ ...latest, workId: other.workId }, author), { code: 'REVISION_CONFLICT' });
  await assert.rejects(service().current({ ...latest, workId: randomUUID() }, author), { code: 'GUZHENG_WORK_UNAVAILABLE' });
  await assert.rejects(service().current({ ...latest, expectedRevision: project.revision }, author), { code: 'REVISION_CONFLICT' });
  await assert.rejects(service().arrange(request(work, 'normal'), author), { code: 'REVISION_CONFLICT' });
  assert.equal(attempts(), 2);
  const next = await service().arrange(request(latest, 'strong'), author);
  assert.equal(next.status, 'applied');
  assert.equal(next.project.revision, latest.project.revision + 1);
  assert.ok(next.project.tracks[0].events.every(event => event.guzheng.pluck.value === 'strong'));
  assert.equal(attempts(), 3);
});

test('locks veto all edits and resize cannot convert imported inference into trusted provenance', async () => {
  const { service, identity, authoredFixture, attempts } = host();
  const ctx = identity('solo-shop:owner');
  for (const entry of [mark('strong'), mark('strong', 'user'), mark('strong', 'inferred'), mark('strong', 'inferred', true)]) {
    const project = score([note('free', 2, 62, 1, { tremolo }), note('blocked', 4, 69, 1, { tremolo, pluck: entry })]);
    const work = authoredFixture(project, ctx);
    const intent = { kind: 'tremolo-pluck', pluck: 'soft' };
    const before = attempts();
    const result = await service().arrange({ ...work, intent }, ctx);
    assert.equal(result.status, 'conflict');
    assert.equal(result.conflicts[0].eventId, 'blocked');
    assert.deepEqual(result.project, project);
    assert.equal(attempts(), before);
    const next = await service().arrange({ ...work, scope: noteScope('free'), intent }, ctx);
    assert.equal(next.status, 'applied');
    assert.equal(next.project.revision, project.revision + 1);
    assert.deepEqual(next.project.tracks[0].events[1], project.tracks[0].events[1]);
    const resized = await service().resize({ ...next, lengthBeats: project.lengthBeats + 2 }, ctx);
    assert.equal(resized.project.revision, next.project.revision + 1);
    assert.deepEqual(resized.project.tracks, next.project.tracks);
    const stillBlocked = await service().arrange({ ...resized, scope: noteScope('blocked'), intent }, ctx);
    assert.equal(stillBlocked.status, 'conflict');
    assert.equal(stillBlocked.conflicts[0].code, 'protected-field');
    assert.deepEqual(stillBlocked.project, resized.project);
    assert.equal(attempts(), before + 2);
    const allowed = await service().arrange({ ...resized, scope: noteScope('free'),
      intent: { kind: 'tremolo-pluck', pluck: 'normal' } }, ctx);
    assert.equal(allowed.status, 'applied');
  }
});

test('create accepts blank new projects and generated note provenance survives another service request', async () => {
  const { service, identity, attempts } = host();
  const ctx = identity('solo-shop:musician');
  const project = empty();
  await assert.rejects(service().create({ project: createProject() }, ctx), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(service().create({ project: score([note('already-recorded', 0, 62)]) }, ctx),
    { code: 'INVALID_ARGUMENT' });
  await assert.rejects(service().create({ project: { ...project, revision: 1 } }, ctx), { code: 'INVALID_ARGUMENT' });
  assert.equal(attempts(), 0);
  const created = await service().create({ project }, ctx);
  assert.match(created.workId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual(created.project, project);
  const scene = '山風與留白';
  const composed = await service().compose({ ...wire(created), scene, expectedRevision: project.revision }, ctx);
  assert.deepEqual(composed.project.tracks[0].events, composeGuzhengScene({ project, scene }));
  assert.equal(composed.project.revision, project.revision + 1);
  const first = composed.project.tracks[0].events[0];
  const changed = await service().arrange({ ...wire(composed), scope: noteScope(first.id),
    intent: noteIntent(first.id, { rightFinger: 'ring' }) }, ctx);
  assert.equal(changed.status, 'applied');
  assert.equal(changed.project.tracks[0].events[0].guzheng.rightFinger.value, 'ring');
  await assert.rejects(service().compose({ ...created, scene }, ctx), { code: 'REVISION_CONFLICT' });
  await assert.rejects(service().compose({ ...changed, scene }, ctx), { code: 'GUZHENG_SCORE_EXISTS' });
  assert.equal(attempts(), 3);
});

test('interrupted transactions do not consume a revision and resize reads or rejects without writing', async () => {
  const { service, identity, interrupt, attempts, writes } = host();
  const ctx = identity('solo-shop:rollback');
  const work = await service().create({ project: empty() }, ctx);
  const { lengthBeats } = work.project;
  const resize = { ...work, lengthBeats: lengthBeats + 4 };
  interrupt();
  await assert.rejects(service().resize(resize, ctx), /interrupted/);
  assert.equal(attempts(), 2);
  assert.equal(writes(), 1);
  assert.deepEqual(await service().current(work, ctx), work);
  assert.deepEqual(await service().resize({ ...work, lengthBeats }, ctx), work);
  assert.equal(attempts(), 2);
  const resumed = await service().resize(resize, ctx);
  assert.equal(resumed.project.revision, work.project.revision + 1);
  assert.equal(resumed.project.lengthBeats, lengthBeats + 4);
  const composed = await service().compose({ ...resumed, scene: 'quiet snow' }, ctx);
  await assert.rejects(service().resize({ ...composed, lengthBeats: 0.05 }, ctx), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual(await service().current(composed, ctx), composed);
  assert.equal(writes(), 3);
  assert.equal(attempts(), 4);
});

test('managed import requires independent evidence bound to the exact caller, base, track and notes', async () => {
  const { service, identity, attest, attempts } = host();
  const ctx = identity('solo:a');
  const work = await service().create({ project: empty() }, ctx);
  const request = { ...work, expectedRevision: 0, trackIndex: 0, events: [note('a', 1, 62, 1, { tremolo })] };
  const reject = async (input, code, who = ctx) => {
    await assert.rejects(service().importScore(input, who), { code });
    assert.equal(attempts(), 1);
    assert.deepEqual(await service().current(work, ctx), work);
  };
  await reject(request, 'GUZHENG_WORK_UNAVAILABLE');
  await reject({ ...request, proof: { eventsDigest: fingerprint(request.events) } }, 'INVALID_ARGUMENT');
  for (const override of [{ callerId: 'solo:b' }, { workId: randomUUID() }, { trackIndex: 1 },
    { revision: 1 }, { baseDigest: 'wrong' }, { eventsDigest: 'wrong' }]) {
    attest(request, ctx, override);
    await reject(request, 'GUZHENG_WORK_UNAVAILABLE');
  }
  attest(request, ctx);
  await reject(request, 'GUZHENG_WORK_UNAVAILABLE', identity('solo:b'));
  await reject({ ...request, project: { ...work.project, title: 'changed' } }, 'REVISION_CONFLICT');
  await reject({ ...request, expectedRevision: 1 }, 'REVISION_CONFLICT');
  await reject({ ...request, expectedRevision: undefined }, 'INVALID_ARGUMENT');
  await reject({ ...request, trackIndex: 1 }, 'INVALID_ARGUMENT');
  await reject({ ...request, events: [{ ...request.events[0], vel: 0.7 }] }, 'GUZHENG_WORK_UNAVAILABLE');
  for (const events of [[], [note('a', 0, 62, 1, { damp: mark({ offsetBeats: 1 }) })],
    [note('a', 0, 62, 1, { rightFinger: mark('thumb', 'inferred') })],
    [note('a', 0, 62), note('a', 1, 62)]]) {
    const invalid = { ...request, events };
    attest(invalid, ctx);
    await reject(invalid, 'INVALID_ARGUMENT');
  }
  const impossible = { ...request, events: [note('a', 0, 62, 1, {
    string: mark(11), vibrato: mark({ offsetBeats: 0.36, depthCents: 16, rateHz: 4.7 }),
  })] };
  attest(impossible, ctx);
  const conflict = await service().importScore(impossible, ctx);
  assert.equal(conflict.status, 'conflict');
  assert.equal(conflict.conflicts[0].code, 'unplayable-pitch');
  assert.deepEqual(conflict.project, work.project);
  assert.equal(attempts(), 1);
  assert.deepEqual(await service().current(work, ctx), work);
});

test('one atomic import after resize, then only inferred pluck changes in the half-open section', async () => {
  const { service, identity, attest, writes, interrupt } = host();
  const ctx = identity('solo:a');
  const created = await service().create({ project: empty() }, ctx);
  const work = await service().resize({ ...created, lengthBeats: 120 }, ctx);
  const events = [note('start', 50, 62, 1, { tremolo, hand: mark('right', 'user') }, 0.67),
    note('inside', 58, 69, 1, { tremolo }, 0.71), note('end', 62.5, 74, 1, { tremolo })];
  const request = { ...work, trackIndex: 0, expectedRevision: 1, events };
  attest(request, ctx);
  interrupt();
  await assert.rejects(service().importScore(request, ctx), /interrupted/);
  assert.deepEqual(await service().current(work, ctx), work);
  const [first, rival] = await Promise.allSettled([service().importScore(request, ctx), service().importScore(wire(request), ctx)]);
  assert.equal(first.status, 'fulfilled');
  assert.equal(rival.reason.code, 'REVISION_CONFLICT');
  const imported = first.value;
  assert.deepEqual(imported.project, setTrack(work.project, 0, { events }));
  await assert.rejects(service().importScore(request, ctx), { code: 'REVISION_CONFLICT' });
  const overwrite = { ...request, project: imported.project, expectedRevision: 2, events: [note('new', 1, 62)] };
  attest(overwrite, ctx);
  await assert.rejects(service().importScore(overwrite, ctx), { code: 'GUZHENG_SCORE_EXISTS' });
  assert.equal(writes(), 3);
  const result = await service().arrange({ ...wire(imported), scope: { kind: 'section', startBeat: 50, endBeat: 62.5 },
    intent: { kind: 'tremolo-pluck', pluck: 'soft' } }, ctx);
  const expected = wire(imported.project);
  expected.revision++;
  for (const i of [0, 1]) expected.tracks[0].events[i].guzheng.pluck = mark('soft', 'inferred');
  assert.deepEqual(result.project, expected);
  assert.deepEqual((await service().current(wire(result), ctx)).project, expected);
  assert.equal(writes(), 4);
});

test('138 fails pitch before scheduling, while an unpressed retrigger is playable over the same tail', () => {
  const prior = note('134', 88.44, 74, 1.74, { string: mark(11), hand: mark('right'),
    harmonic: mark({ partial: 2 }) }, 0.41);
  const next = note('138', 94.06, 62, 1.45, { string: mark(11), hand: mark('right'),
    vibrato: mark({ offsetBeats: 0.36, depthCents: 16, rateHz: 4.7 }) }, 0.47);
  const plan = events => planGuzheng(guzhengPerformancePlan(setTrack({ ...empty(), lengthBeats: 120 }, 0, { events })));
  for (const events of [[next], [prior, next]]) {
    const result = plan(events);
    assert.deepEqual(result.edits, []);
    assert.deepEqual(result.conflicts.map(c => [c.eventId, c.code]), [['138', 'unplayable-pitch']]);
  }
  const open = wire(next);
  open.guzheng.vibrato.value.depthCents = 0;
  assert.deepEqual(plan([prior, open]).conflicts, []);
});

test('physical layer alone retains the earlier attack boundary for the 4 ms tail overlap', () => {
  const prior = physicalEvent(note('134', 88.44, 74, 1.74, {}, 0.41),
    { string: 11, hand: 'right', harmonic: { partial: 2 } }, 0.8);
  // No damp hand is assumed. These checks concern only the onset and pressure, before damp.
  const next = offsetBeats => physicalEvent(note('138', 94.06, 62, 1.45, {}, 0.47),
    { string: 11, hand: 'right', vibrato: { offsetBeats, depthCents: 16, rateHz: 4.7 } }, 0.8);
  const ms = seconds => Math.round(seconds * 1000);
  assert.equal(prior.strings[0].press, false);
  assert.equal(ms(prior.strings[0].driven), 70784);
  assert.equal(ms(prior.strings[0].tail), 75252);
  assert.equal(ms(next(0.36).strings[0].at), 75248);
  assert.equal(ms(next(0.36).strings[0].retuneAt), 75536);
  for (const offset of [0.36, 0.004, 0.005, 0.006]) {
    assert.deepEqual(physicalConflict(prior, next(offset), []), ['string-busy', 'string']);
    assert.deepEqual(physicalConflict(next(offset), prior, []), ['string-busy', 'string']);
  }
  const prepress = physicalEvent(note('pre', 94.1, 64), { string: 11, hand: 'right' }, 0.8);
  assert.deepEqual(physicalConflict(prior, prepress, []), ['string-busy', 'string']);
  const driven = physicalEvent(note('drive', 94.04, 62), { string: 11, hand: 'right' }, 0.8);
  assert.deepEqual(physicalConflict(driven, next(0.36), [{ string: 11, at: 75.265 }]), ['string-busy', 'string']);
  const pressed = physicalEvent(note('held', 88.44, 64), { string: 11, hand: 'right' }, 0.8);
  assert.deepEqual(physicalConflict(pressed, next(0.36), []), ['string-busy', 'string']);
});

test('prepress waits for full release and a damper cannot cut through an active stroke', () => {
  const prior = physicalEvent(note('prior', 1, 62), { string: 11, hand: 'right' }, 1);
  const next = physicalEvent(note('next', 2.365, 64), { string: 11, hand: 'right' }, 1);
  assert.ok(Math.abs(next.strings[0].retuneAt - 2.3) < 1e-8);
  const check = at => physicalConflict(prior, next, [{ string: 11, at }]);
  assert.equal(check(2.059), undefined);
  assert.equal(check(2.06), undefined);
  assert.deepEqual(check(2.061), ['string-busy', 'string']);
  assert.deepEqual(check(1.031), ['string-busy', 'string']);
  assert.equal(check(1.032), undefined);
  const open = beat => physicalEvent(note('open', beat, 62), { string: 11, hand: 'left' }, 1);
  assert.deepEqual(physicalConflict(prior, open(1.031), []), ['string-busy', 'string']);
  assert.equal(physicalConflict(prior, open(1.032), []), undefined);
  assert.equal(physicalConflict(prior, open(1.033), []), undefined);
});

for (const hand of ['left', 'right']) {
  test('solver rejects an empty bend interval before incidental hand collisions with ' + hand + ' damp', () => {
    // A nonzero bend with a later first point is pitch-valid and needs pressure at attack.
    const bend = { points: [{ offsetBeats: 0.1, cents: 50 }] };
    const project = offsetBeats => score([note('bend', 1, 62, 1, { string: mark(11), hand: mark('right'),
      bend: mark(bend), damp: mark({ hand, offsetBeats }) })]);
    assert.equal(pitchFits({ note: 62 }, { bend }, 11), true);
    const input = project(0);
    const result = applyGuzhengPerformance(input, {}, { planGuzheng });
    assert.equal(result.status, 'conflict');
    assert.deepEqual(result.project, input);
    assert.deepEqual(result.conflicts.map(c => [c.code, c.action]), [['timing', 'bend']]);
    assert.deepEqual(planGuzheng(guzhengPerformancePlan(project(0.2))).conflicts, []);
  });

  test('direct delayed pressure requires a positive interval with ' + hand + ' damp', () => {
    // This open-string vibrato only reaches physicalEvent directly, never via pitchFits.
    const event = note('delay', 1, 62);
    const fields = { string: 11, hand: 'right', vibrato: { offsetBeats: 0.3, depthCents: 10, rateHz: 4 } };
    const gesture = offsetBeats => physicalEvent(event, { ...fields, damp: { hand, offsetBeats } }, 1);
    assert.equal(pitchFits(event, fields, 11), false);
    for (const offset of [0.299, 0.3]) {
      assert.deepEqual(gesture(offset).error, ['timing', 'vibrato']);
    }
    for (const offset of [0.301, 1]) {
      const press = gesture(offset).actions.left.find(a => a.action === 'vibrato');
      assert.equal(press.at, 1.3);
      assert.equal(press.end, 1 + offset);
    }
    assert.deepEqual(physicalEvent({ ...event, dur: 0.3 }, fields, 1).error, ['timing', 'vibrato']);
  });
}

test('immediate left damp permits a real prepress or an unpressed note', () => {
  const fields = { string: 11, hand: 'right', damp: { hand: 'left', offsetBeats: 0 } };
  for (const pitch of [62, 64]) {
    const event = note('short', 1, pitch);
    const gesture = physicalEvent(event, fields, 1);
    assert.equal(gesture.strings[0].press, pitch === 64);
    if (pitch === 64) {
      const press = gesture.actions.left[0];
      assert.equal(press.at, 1 - 0.065);
      assert.equal(press.end, 1);
    }
    event.guzheng = { string: mark(11), hand: mark('right'), damp: mark(fields.damp) };
    assert.deepEqual(planGuzheng(guzhengPerformancePlan(score([event]))).conflicts, []);
  }
});

test('open-string vibratos and the 060 to 061 left-hand move remain infeasible', () => {
  for (const [pitch, string, depthCents] of [[62,11,16], [62,11,13], [66,9,18], [74,6,21],
    [74,6,19], [66,9,14], [62,11,16], [62,11,12]]) {
    assert.equal(pitchFits({ note: pitch }, { vibrato: { depthCents } }, string), false);
  }
  const a = physicalEvent(note('060', 46.72, 74, 1.2, {}, 0.68), { string: 6, hand: 'right',
    vibrato: { offsetBeats: 0.36, depthCents: 19, rateHz: 4.7 } }, 0.8);
  const b = physicalEvent(note('061', 48.01, 42, 1.16, {}, 0.55), { string: 19, hand: 'left' }, 0.8);
  assert.deepEqual(physicalConflict(a, b, []), ['timing', 'play']);
});
