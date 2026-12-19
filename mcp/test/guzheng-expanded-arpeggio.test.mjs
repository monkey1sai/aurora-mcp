import test from 'node:test';
import assert from 'node:assert/strict';
import { localBuyer } from '../../tools/guzheng/buyer-notes/local.mjs';
import { createGuzhengWorkService } from '../guzheng-performance/index.mjs';
import { createProject } from '../../src/creation/project.js';
import { GUZHENG_21 } from '../../src/creation/guzheng/contract/score.js';
import { buyerPlayback, buyerVoiceBudget } from '../../src/creation/guzheng/performance/buyer-score.js';
import { renderPlan } from '../../src/creation/render.js';
import { guzhengPerformancePlan } from '../../src/creation/guzheng/contract/performance.js';
import { solveGuzheng } from '../../src/creation/guzheng/performance/solver.js';

const groups = [{ group: 'fall', eventIds: ['near', 'far'] }];
const notes = [62, 64].map((note, order) => ({
  id: groups[0].eventIds[order], note, dur: 0.4, beat: order * 0.23, vel: 0.5,
  techniques: { string: 11 - order, arpeggio: { group: 'fall', order } },
}));
const beats = work => buyerPlayback(work.project, work.expandedArpeggios).tracks[0].events.map(e => e.beat);

async function setup(t) {
  const service = await localBuyer('unused');
  t.after(() => service.close());
  async function call(name, args, error) {
    const reply = await service.rpc('tools/call', { name, arguments: args });
    const result = reply.structuredContent;
    assert.ok(result, reply.content?.[0]?.text);
    if (error) assert.equal(result.data.code, error, result.data.message);
    else assert.notEqual(result.status, 'error', result.data.message);
    return result;
  }
  const { data: empty } = await call('create_project', { axes: { rhythm: { bpm: 60, bars: 1 } } });
  const { workId } = empty;
  const write = (expectedRevision, batch, setExpandedArpeggios, error) =>
    call('compose_music', { workId, expectedRevision, notes: batch, setExpandedArpeggios }, error);
  const read = async () => (await call('validate_project', { workId, readScore: true })).data;
  return { service, call, empty, write, read };
}

test('explicit timing survives stored reads, edits, replay, withdrawal, restoration and validation', async t => {
  const { service, call, write, read } = await setup(t);
  const { data: work, voiceBudgets } = await write(0, notes, groups);
  assert.deepEqual(work, await read());
  assert.deepEqual(beats(work), [0, 0.23]);
  assert.deepEqual(work.expandedArpeggios, groups);
  const edit = [{ id: 'far', vel: 0.42 }];
  const edited = (await write(1, edit)).data;
  assert.deepEqual(edited.expandedArpeggios, groups);
  await write(1, edit, [], 'REVISION_CONFLICT');
  assert.deepEqual(await read(), edited);
  const withdrawn = (await write(2, edit, [])).data;
  assert.deepEqual(beats(withdrawn), [0, 0.38]);
  const restored = (await write(3, [{ id: 'far', vel: 0.5 }], groups)).data;
  assert.deepEqual(restored.project.tracks, work.project.tracks);
  assert.deepEqual(await read(), restored);
  for (const sampleRate of [24000, 48000]) {
    const checked = (await call('validate_project', { ...restored, options: { sampleRate } })).data;
    assert.deepEqual(checked.conflicts, []);
    assert.deepEqual(checked.voiceBudget, voiceBudgets.find(v => v.sampleRate === sampleRate));
    const plan = renderPlan(work.project, { sampleRate, tailSeconds: 0 });
    const expected = buyerVoiceBudget(work.project, plan);
    for (const voicing of ['classic', 'natural']) {
      const { data } = await call('validate_project', { ...restored, options: { sampleRate, tailSeconds: 0, voicing } });
      assert.deepEqual(data.voiceBudget, expected);
      assert.notEqual(expected.used, buyerVoiceBudget(buyerPlayback(work.project), plan).used);
    }
  }
  const count = service.writes();
  for (const tool of ['render_audio', 'validate_project']) {
    await call(tool, { ...restored, expandedArpeggios: [] }, 'REVISION_CONFLICT');
  }
  await write(4, [{ id: 'near', techniques: { arpeggio: null } }], undefined, 'INVALID_ARGUMENT');
  await write(4, [{ id: 'far', beat: 0 }], undefined, 'INVALID_ARGUMENT');
  assert.equal(service.writes(), count);
  assert.deepEqual(await read(), restored);
  const resized = (await call('resize_project', { ...restored, lengthBeats: 0.65 })).data;
  assert.deepEqual(beats(resized), [0, 0.23]);
  assert.deepEqual(await read(), resized);
});

test('no guessing or partial declarations, same-beat attacks retain legacy spreading', async t => {
  const { write, read, empty } = await setup(t);
  for (const set of [[...groups, ...groups], [{ group: 'wrong', eventIds: ['near', 'far'] }],
    ...[['near', 'near'], ['far', 'near'], ['near', 'absent']].map(eventIds => [{ group: 'fall', eventIds }])]) {
    await write(0, notes, set, 'INVALID_ARGUMENT');
  }
  const extra = { ...structuredClone(notes[1]), id: 'last', beat: 1 };
  extra.techniques.arpeggio.order = 2;
  await write(0, [...notes, extra], groups, 'INVALID_ARGUMENT');
  const chord = notes.map(n => ({ ...n, beat: 0 }));
  await write(0, chord, groups, 'INVALID_ARGUMENT');
  const impossible = notes.map((n, i) => ({ ...n, beat: i * 0.001,
    techniques: { ...n.techniques, hand: 'right', rightFinger: 'thumb' } }));
  await write(0, impossible, groups, 'GUZHENG_UNPLAYABLE');
  assert.deepEqual(await read(), empty);
  const legacy = (await write(0, chord)).data;
  assert.deepEqual(beats(legacy), [0, 0.15]);
  const staggered = (await write(1, [{ id: 'far', beat: 0.23 }])).data;
  assert.deepEqual(beats(staggered), [0, 0.38]);
});

test('solver reproduces imported fingers independently and refuses forged metadata', async t => {
  const { write, read, empty } = await setup(t);
  const user = value => ({ value, source: 'user', protected: false });
  const event = { type: 'on', id: 'chime', beat: 1, note: 62, vel: 0.51, dur: 0.6, guzheng: { string: user(11), hand: user('right') } };
  const p = structuredClone(empty.project);
  p.tracks[0].events.push(event);
  const finger = solveGuzheng(guzhengPerformancePlan(p)).edits[0].fields.rightFinger;
  const inferred = value => ({ value, source: 'inferred', protected: false });
  const { type, guzheng, ...note } = event;
  const complete = { ...note, notation: { ...guzheng, rightFinger: inferred(finger) } };
  for (const patch of [{ rightFinger: inferred(finger === 'index' ? 'thumb' : 'index') },
    { string: inferred(11) }, { rightFinger: { ...inferred(finger), protected: true } }]) {
    await write(0, [{ ...complete, notation: { ...complete.notation, ...patch } }], undefined, 'INVALID_ARGUMENT');
  }
  assert.deepEqual(await read(), empty);
  const saved = (await write(0, [complete])).data;
  assert.deepEqual(saved.project.tracks[0].events[0].guzheng, complete.notation);
  await write(1, [complete], undefined, 'INVALID_ARGUMENT');
  await write(1, [{ id: note.id, techniques: { hand: 'left' } }], undefined, 'INVALID_ARGUMENT');
  assert.deepEqual(await read(), saved);
});

const imported = (id, beat, note, string, finger, hand = 'right') => {
  const user = value => ({ value, source: 'user', protected: false });
  return { id, beat, note, vel: 0.51, dur: 0.4, notation: { string: user(string), hand: user(hand),
    [hand + 'Finger']: { value: finger, source: 'inferred', protected: false } } };
};

function fingerChange(work, eventId, rightFinger) {
  const scope = { kind: 'note', trackIndex: 0, eventId };
  return { ...work, expectedRevision: work.project.revision, performance: { scope, intent: { ...scope, rightFinger } } };
}

test('arranging an imported finger permits further edits, additions and restoration without losing other claims', async t => {
  const { service, write, read, call } = await setup(t);
  const initial = [imported('chime', 0, 62, 11, 'thumb'), imported('echo', 1, 64, 10, 'index')];
  const saved = (await write(0, initial)).data;
  const change = fingerChange(saved, 'chime', 'index');
  const result = await call('compose_music', change);
  assert.equal(result.status, 'applied');
  const changed = await read();
  assert.equal(changed.project.revision, 2);
  assert.equal(changed.project.tracks[0].events[0].guzheng.rightFinger.value, 'index');
  const count = service.writes();
  await call('compose_music', change, 'REVISION_CONFLICT');
  await write(2, [{ id: 'echo', techniques: { hand: 'left' } }], undefined, 'INVALID_ARGUMENT');
  await write(2, [{ ...initial[0], notation: { ...initial[0].notation, rightFinger: initial[1].notation.rightFinger } }], undefined, 'INVALID_ARGUMENT');
  const forged = structuredClone(changed);
  forged.project.tracks[0].events[0].guzheng.rightFinger.value = 'middle';
  await call('compose_music', fingerChange(forged, 'chime', 'thumb'), 'REVISION_CONFLICT');
  assert.equal(service.writes(), count);
  assert.deepEqual(await read(), changed);
  await write(2, [{ id: 'chime', vel: 0.65 }]);
  await write(3, [{ id: 'far', note: 69, beat: 3, dur: 0.4, vel: 0.48, techniques: { string: 8 } }]);
  await write(4, [{ id: 'chime', vel: 0.51 }]);
  const again = await read();
  assert.equal(again.project.tracks[0].events[0].guzheng.rightFinger.value, 'index');
  assert.equal(again.project.tracks[0].events.length, 3);
  assert.equal((await call('compose_music', fingerChange(again, 'chime', 'thumb'))).status, 'applied');
  const restored = await read();
  assert.equal(restored.project.revision, 6);
  assert.deepEqual(restored.project.tracks[0].events.slice(0, 2), saved.project.tracks[0].events);
});

test('an otherwise legal finger change that invalidates another imported assignment is atomic', async t => {
  const { service, write, read, call } = await setup(t);
  // The fourth pluck would prefer thumb, but the first already uses it.
  const chord = [imported('a', 0, 62, 11, 'thumb'), imported('b', 0, 54, 14, 'middle', 'left'),
    imported('c', 0, 57, 13, 'thumb', 'left'), imported('d', 0, 64, 10, 'index')];
  const work = (await write(0, chord)).data;
  const count = service.writes();
  const conflict = await call('compose_music', fingerChange(work, 'a', 'index'));
  assert.equal(conflict.status, 'conflict');
  const rejected = await call('compose_music', fingerChange(work, 'a', 'middle'), 'INVALID_ARGUMENT');
  assert.match(rejected.data.message, /d\.rightFinger.*solver/);
  assert.equal(service.writes(), count);
  assert.deepEqual(await read(), work);
});

// Reopen the real service on a clone of the same revision for every branch.
async function arrangedFixture() {
  const rows = new Map();
  const open = () => createGuzhengWorkService({ resolveCaller: () => 'fixture', storage: {
    transaction: fn => fn({
      get: key => structuredClone(rows.get(key)),
      put: (key, value) => rows.set(key, structuredClone(value)),
    }),
  } });
  const project = createProject({ instrument: GUZHENG_21, axes: { rhythm: { bpm: 60, bars: 4 } } });
  const { workId } = await open().create({ project });
  const key = 'guzheng-work:' + workId;
  const patch = (revision, note) => open().writeNotes({ workId, expectedRevision: revision, notes: [note] });
  const arrange = async rightFinger => {
    const current = await open().readScore({ workId });
    const { performance, ...request } = fingerChange(current, 'chime', rightFinger);
    return open().arrange({ ...request, ...performance });
  };
  await patch(0, { ...imported('chime', 1, 62, 11, 'thumb'), dur: 0.6 });
  assert.equal((await arrange('index')).status, 'applied');
  const base = rows.get(key);
  assert.equal(base.revision, 2);
  assert.equal(base.fields.length, 1);
  assert.equal(base.notation.assigned.length, 1);
  return { patch, arrange, row: () => rows.get(key), reset: () => rows.set(key, structuredClone(base)) };
}

test('all equivalent velocity patches retain identical evidence through addition, reversal and reopen', async () => {
  const { patch, arrange, row, reset } = await arrangedFixture();
  const unchanged = Object.entries({ dur: 0.6, beat: 1, note: 62, techniques: {} });
  let third, fifth;
  for (let mask = 0; mask < 2 ** unchanged.length; mask++) {
    reset();
    const extra = Object.fromEntries(unchanged.filter((_, i) => mask & (1 << i)));
    await patch(2, { id: 'chime', vel: 0.52, ...extra });
    third ??= row();
    assert.deepEqual(row(), third);
    assert.equal(row().fields[0][1].vel, 0.52);
    await patch(3, { id: 'far', beat: 8, note: 64, vel: 0.47, dur: 0.4, techniques: { string: 10 } });
    await patch(4, { id: 'chime', vel: 0.51 });
    fifth ??= row();
    assert.deepEqual(row(), fifth);
    assert.equal(row().notation.assigned.length, 1);
    assert.equal((await arrange('thumb')).status, 'applied');
    assert.equal(row().project.tracks[0].events[0].guzheng.rightFinger.value, 'thumb');
  }
});

test('a real event change or missing or mismatched trust cannot renew an assigned finger', async () => {
  const { patch, arrange, row, reset } = await arrangedFixture();
  for (const extra of [{ dur: 0.61 }, { beat: 1.02 }, { note: 63 }, { techniques: { pluck: 'soft' } },
    { techniques: { hand: 'right' } }, { techniques: { rightFinger: 'index' } }]) {
    for (const velocity of [{}, { vel: 0.52 }]) {
      reset();
      await patch(2, { id: 'chime', ...velocity, ...extra });
      assert.equal(row().fields.length, 0);
      assert.equal(row().notation?.assigned?.length ?? 0, 0);
      assert.equal((await arrange('thumb')).conflicts[0].code, 'protected-field');
      assert.equal(row().revision, 3);
    }
  }
  for (const corrupt of [fields => fields.splice(0), fields => { fields[0][1].eventId = 'impostor'; },
    fields => { fields[0][1].vel = 0.52; }]) {
    reset();
    corrupt(row().fields);
    await patch(2, { id: 'chime', vel: 0.52, dur: 0.6 });
    assert.equal(row().fields.length, 0);
    assert.equal((await arrange('thumb')).conflicts[0].code, 'protected-field');
  }
});
