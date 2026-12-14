import test from 'node:test';
import assert from 'node:assert/strict';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createServer } from '../server.mjs';
import { GUZHENG_21, GUZHENG_21_TUNING, GUZHENG_FIELDS } from '../../src/creation/guzheng/contract/score.js';
import { renderPlan, renderProject, encodePcmWav } from '../../src/creation/render.js';

const marked = (value, source = 'user', locked = true) => ({ value, source, protected: locked });
const note = (id, beat = 0, guzheng) => ({
  type: 'on', id, beat, note: 62, vel: 0.76, dur: 1, ...(guzheng ? { guzheng } : {}),
});
const automation = { type: 'macro', beat: 0, index: 0, value: 0.3 };

async function connect(t, adapters = {}) {
  const server = createServer(adapters);
  const client = new Client({ name: 'guzheng-contract-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  const invoke = async (name, args) => {
    const reply = await call(name, args);
    assert.notEqual(reply.isError, true, JSON.stringify(reply));
    assert.deepEqual(JSON.parse(reply.content[0].text), reply.structuredContent);
    return reply.structuredContent;
  };
  const data = async (name, args) => (await invoke(name, args)).data;
  const fails = async (name, args, code, message) => {
    const reply = await call(name, args);
    assert.equal(reply.isError, true, JSON.stringify(reply));
    if (code) assert.equal(reply.structuredContent?.data.code, code, JSON.stringify(reply));
    if (message) assert.match(reply.structuredContent?.data.message ?? reply.content[0].text, message);
  };
  const create = async () => (await data('create_project', { instrument: GUZHENG_21, axes: { rhythm: { bars: 1 } } })).project;
  const setTrack = async (project, changes, index = 0) => (await data('set_track', {
    project, index, changes, expectedRevision: project.revision,
  })).project;
  return { client, data, invoke, fails, create, setTrack };
}

test('instrument selection is explicit and old preset, score, tools and render stay compatible', async t => {
  let legacyRenders = 0;
  const { client, data, fails, create } = await connect(t, {
    render(project) {
      legacyRenders++;
      assert.equal(project.tracks.some(track => track.instrument), false);
      return { status: 'artifact-ready', id: 'legacy-fixture' };
    },
    renderGuzheng() { assert.fail('Legacy guzheng must not enter the sample path'); },
  });
  const { tools } = await client.listTools();
  assert.equal(tools.length, 43);
  assert.ok(tools.find(tool => tool.name === 'create_project').inputSchema.properties.instrument);
  assert.ok(tools.find(tool => tool.name === 'compose_music').inputSchema.properties.performance);
  assert.ok(tools.find(tool => tool.name === 'set_track').inputSchema.properties.changes.properties.events);
  const jade = (await data('create_project', { axes: { timbre: { preset: 'Jade Guzheng' } } })).project;
  assert.equal(jade.version, '1.0.0');
  assert.equal(jade.tracks[0].patch.name, 'Jade Guzheng');
  const legacy = (await data('compose_music', { project: jade })).project;
  assert.equal(legacy.tracks[0].instrument, undefined);
  assert.ok(legacy.tracks[0].events.every(event => event.id === undefined && event.guzheng === undefined));
  const song = (await data('load_demo_song', { id: 'silk-road' })).project;
  assert.equal(song.version, '1.0.0');
  assert.ok(song.tracks.some(track => track.name === 'Guzheng' && track.events.length > 0));
  assert.ok(song.tracks.every(track => track.instrument === undefined));
  assert.deepEqual((await data('export_project', { project: song })).project, song);
  await data('render_audio', { project: song });
  assert.equal(legacyRenders, 1);
  await fails('compose_music', { project: legacy, performance: {} }, 'GUZHENG_NOT_ENABLED');
  await fails('compose_music', { project: legacy, scene: '月下古箏' }, 'GUZHENG_NOT_ENABLED');
  const { project: modern } = await data('compose_music', { project: await create() });
  assert.deepEqual(modern.tracks[0].instrument, GUZHENG_21);
  assert.ok(modern.tracks[0].events.length > 0);
  assert.ok(modern.tracks[0].events.every(event => event.id && GUZHENG_21_TUNING.includes(event.note)));
  assert.equal(new Set(modern.tracks[0].events.map(event => event.id)).size, modern.tracks[0].events.length);
  await fails('compose_music', { project: modern }, 'GUZHENG_SCORE_EXISTS');
  await fails('apply_phrase', { project: modern }, 'GUZHENG_SCORE_EXISTS');
});

test('MCP round-trips every technique, source, lock, automation and complete project', async t => {
  const { data, fails, create, setTrack } = await connect(t);
  const initial = await create();
  const techniques = {
    string: marked(11, 'score'), hand: marked('right'), rightFinger: marked('index'),
    leftFinger: marked('middle', 'user', false), pluck: marked('strong'),
    damp: marked({ offsetBeats: 1, hand: 'left', finger: 'thumb' }),
    bend: marked({ points: [{ offsetBeats: 0, cents: -80 }, { offsetBeats: 0.5, cents: 100 }] }, 'score'),
    vibrato: marked({ offsetBeats: 0.5, depthCents: 70, rateHz: 5 }),
    tremolo: marked({ rateHz: 9 }), glissando: marked({ direction: 'ascending', toString: 6 }),
    harmonic: marked({ partial: 3 }), arpeggio: marked({ group: 'hands', order: 0 }),
    voice: marked('melody', 'score'),
  };
  assert.deepEqual(Object.keys(techniques).sort(), [...GUZHENG_FIELDS].sort());
  const events = [
    note('theme', 0, techniques),
    { ...note('bass', 0, {
      string: marked(16), hand: marked('left'), pluck: marked('soft'),
      glissando: marked({ direction: 'descending', toString: 19 }),
      arpeggio: marked({ group: 'hands', order: 1 }), voice: marked('accompaniment'),
    }), note: 50, vel: 0.28 },
    automation,
  ];
  const score = await setTrack(initial, { events });
  assert.equal(score.revision, initial.revision + 1);
  assert.deepEqual(score.tracks[0].events, events);
  assert.deepEqual((await data('export_project', { project: score })).project, score);
  assert.deepEqual((await data('validate_project', { project: score })).plan, renderPlan(score));
  const longScore = (await data('resize_project', { project: {
    ...score, globals: { ...score.globals, 'global.bpm': 120 },
  }, lengthBeats: 196 })).project;
  const { plan } = await data('validate_project', {
    project: longScore, options: { sampleRate: 48000, bitDepth: 24, tailSeconds: 2 },
  });
  assert.deepEqual([plan.contentSeconds, plan.seconds, plan.frames, plan.bytes], [98, 100, 4_800_000, 28_800_044]);
  const added = (await data('add_track', { project: score, track: { ...score.tracks[0], name: 'Second zither' } })).project;
  assert.equal(added.tracks.length, 2);
  assert.deepEqual(added.tracks[1].events, events, 'IDs are scoped to one track');
  await fails('set_track', { project: score, changes: { pan: 0.2 }, expectedRevision: initial.revision }, 'REVISION_CONFLICT');
  const revised = await setTrack(added, { gain: -4 });
  assert.deepEqual(revised.tracks[1], added.tracks[1]);
  assert.deepEqual(revised.tracks[0].events, events);
});

test('instrument opt-in through set_track preserves old notes, and combined edits are atomic', async t => {
  const { data, fails, setTrack } = await connect(t);
  const initial = (await data('create_project', {})).project;
  const { id, ...legacyNote } = note('ignored');
  const legacy = await setTrack(initial, { events: [automation, legacyNote] });
  const modern = await setTrack(legacy, { instrument: GUZHENG_21 });
  assert.equal(modern.revision, legacy.revision + 1);
  assert.deepEqual(modern.tracks[0], { ...legacy.tracks[0], instrument: GUZHENG_21,
    events: [automation, { ...legacyNote, id: 'note-2' }],
  });
  const combined = await setTrack(legacy, { instrument: GUZHENG_21, pan: -0.4 });
  assert.deepEqual(combined, { ...modern, tracks: [{ ...modern.tracks[0], pan: -0.4 }] });
  const replaced = await setTrack(legacy, { instrument: GUZHENG_21, events: [note('replacement')] });
  assert.equal(replaced.revision, legacy.revision + 1);
  assert.deepEqual(replaced.tracks[0].events, [note('replacement')]);
  await fails('set_track', { project: legacy, changes: { events: [note('implicit')] } }, 'INVALID_ARGUMENT');
  await fails('set_track', { project: legacy, changes: { instrument: GUZHENG_21 }, expectedRevision: initial.revision }, 'REVISION_CONFLICT');
});

test('MCP rejects malformed notation, missing opt-in and manufactured inferred sources', async t => {
  const { create, fails, setTrack } = await connect(t);
  const project = await create();
  await fails('create_project', { instrument: { ...GUZHENG_21, tuning: 'unknown' } });
  await fails('create_project', { instrument: { ...GUZHENG_21, version: 2 } });
  await fails('create_project', { instrument: { ...GUZHENG_21, extra: true } });
  const events = [
    [{ type: 'on', beat: 0, note: 62, vel: 0.76, dur: 1 }],
    [note('duplicate'), note('duplicate', 1)],
    [note('path/forbidden')],
    [note('n', 0, { string: marked(22) })],
    [note('n', 0, { hand: marked('both') })],
    [note('n', 0, { rightFinger: marked('index', 'unknown') })],
    [note('n', 0, { pluck: { value: 'strong', source: 'user' } })],
    [note('n', 0, { extra: marked('middle') })],
    [note('n', 0, { damp: marked({ offsetBeats: 2, hand: 'left' }) })],
    [note('n', 0, { bend: marked({ points: [{ offsetBeats: 0.5, cents: 0 }, { offsetBeats: 0.5, cents: 100 }] }) })],
    [note('n', 0, { vibrato: marked({ offsetBeats: 2, depthCents: 12, rateHz: 3 }) })],
    [note('n', 0, { tremolo: marked({ rateHz: 6, extra: true }) })],
    [note('n', 0, { glissando: marked({ direction: 'down', toString: 3 }) })],
    [note('n', 0, { harmonic: marked({ partial: 1 }) })],
    [note('n', 0, { arpeggio: marked({ group: 'group', order: -1 }) })],
    [note('n', 0, { voice: marked('backing') })],
    [note('n', 4)],
    [{ ...automation, guzheng: { hand: marked('left') } }],
  ];
  for (const invalid of events) await fails('set_track', { project, changes: { events: invalid } });
  const forged = [note('n', 0, { leftFinger: marked('ring', 'inferred', false) })];
  await fails('set_track', { project, changes: { events: forged } }, 'INVALID_ARGUMENT', /must use source/);
  await fails('add_track', { project, track: { ...project.tracks[0], events: forged } }, 'INVALID_ARGUMENT', /must use source/);
  const valid = await setTrack(project, { events: [note('n')] });
  const { instrument, ...unmarkedTrack } = valid.tracks[0];
  await fails('export_project', { project: { ...valid, tracks: [unmarkedTrack] } }, 'INVALID_ARGUMENT');
  await fails('get_parameter_help', { project: { ...project, tracks: [{ ...project.tracks[0], events: [note('n', 4)] }] } }, 'INVALID_ARGUMENT');
});

test('performance scopes retain unselected context and only commit inferred technique changes', async t => {
  let seen;
  const { create, data, invoke, fails, setTrack } = await connect(t, {
    planGuzheng(plan) {
      seen = structuredClone(plan);
      return { edits: plan.tracks.flatMap(({ trackIndex, events }) => events.filter(event => event.selected)
        .map(event => ({ trackIndex, eventId: event.id, fields: { rightFinger: 'thumb' } }))), conflicts: [] };
    },
  });
  const original = await create();
  const score = await setTrack(original, {
    events: [note('later', 1), automation, note('early', 0, { leftFinger: marked('index', 'score') })],
  });
  const otherTrack = { ...original.tracks[0], events: [note('other', 0)] };
  const project = (await data('add_track', { project: score, track: otherTrack })).project;
  const cases = [
    [undefined, ['early', 'later', 'other']],
    [{ kind: 'score' }, ['early', 'later', 'other']],
    [{ kind: 'section', startBeat: 0, endBeat: 1 }, ['early', 'other']],
    [{ kind: 'section', startBeat: 0, endBeat: 1, trackIndex: 0 }, ['early']],
    [{ kind: 'note', trackIndex: 0, eventId: 'later' }, ['later']],
  ];
  for (const [scope, selected] of cases) {
    const performance = scope ? { scope } : {};
    const reply = await invoke('compose_music', { project, performance, expectedRevision: project.revision });
    assert.equal(reply.status, 'applied');
    assert.deepEqual(seen.tracks.flatMap(track => track.events.map(event => event.id)), ['early', 'later', 'other']);
    assert.deepEqual(seen.tracks.flatMap(track => track.events.filter(event => event.selected).map(event => event.id)), selected);
    assert.equal(seen.tracks[0].events[0].openString, 11);
    assert.equal(seen.revision, project.revision);
    assert.equal(reply.data.project.revision, project.revision + 1);
    assert.deepEqual(reply.data.conflicts, []);
    for (const [index, track] of project.tracks.entries()) {
      assert.deepEqual(reply.data.project.tracks[index], { ...track, events: track.events.map(event => selected.includes(event.id)
        ? { ...event, guzheng: { ...event.guzheng, rightFinger: marked('thumb', 'inferred', false) } } : event) });
    }
    const result = reply.data.project;
    assert.deepEqual((await setTrack(result, { events: result.tracks[0].events })).tracks[0], result.tracks[0]);
    const editedEvents = result.tracks[0].events.map(event => event.guzheng?.rightFinger
      ? { ...event, guzheng: { ...event.guzheng, rightFinger: marked('ring', 'inferred', false) } } : event);
    await fails('set_track', { project: result, changes: { events: editedEvents } }, 'INVALID_ARGUMENT', /must use source/);
    const stale = seen;
    await fails('compose_music', { project: result, performance, expectedRevision: project.revision }, 'REVISION_CONFLICT');
    assert.equal(seen, stale, 'a stale write must not reach the planner');
    const repeated = await invoke('compose_music', { project: result, performance });
    assert.equal(repeated.status, 'unchanged');
    assert.deepEqual(repeated.data.project, result);
  }
  await fails('compose_music', { project, performance: { scope: { kind: 'note', trackIndex: 0, eventId: 'other' } } }, 'NOT_FOUND');
  await fails('compose_music', { project, performance: { scope: { kind: 'section', startBeat: 1, endBeat: 1 } } }, 'INVALID_ARGUMENT');
  await fails('compose_music', { project, performance: { scope: { kind: 'score', trackIndex: 1 } } });
});

test('performance conflicts leave the complete score and revision intact', async t => {
  const conflict = { code: 'hand-busy', trackIndex: 0, eventId: 'theme', beat: 0,
    string: 11, action: 'bend', remedies: ['change-fingering', 'change-timing'] };
  const { create, invoke, setTrack } = await connect(t, {
    planGuzheng(plan) {
      plan.tracks[0].events[0].fields.rightFinger.value = 'ring';
      return {
        edits: [
          { trackIndex: 0, eventId: 'theme', fields: { rightFinger: 'thumb', leftFinger: 'middle' } },
          { trackIndex: 0, eventId: 'other', fields: { leftFinger: 'thumb' } },
        ],
        conflicts: [conflict],
      };
    },
  });
  const project = await setTrack(await create(), {
    events: [note('theme', 0, { rightFinger: marked('index') }), note('other', 1)],
  });
  const reply = await invoke('compose_music', { project, performance: { scope: { kind: 'note', trackIndex: 0, eventId: 'theme' } } });
  assert.equal(reply.status, 'conflict');
  assert.deepEqual(reply.data.project, project);
  assert.deepEqual(reply.data.plan.tracks[0].events[0].fields.rightFinger, marked('index'));
  assert.deepEqual(reply.data.conflicts.map(item => item.code), ['hand-busy', 'protected-field', 'outside-scope']);
  assert.deepEqual(reply.data.conflicts[0], conflict);
});

test('explicitly unconfigured adapters report recoverable availability errors', async t => {
  const { create, data, fails } = await connect(t, {
    planGuzheng: undefined,
    composeGuzhengScene: undefined,
    renderGuzheng: undefined,
    render() { assert.fail('Modern guzheng must not enter the legacy renderer'); },
  });
  const project = await create();
  const { guzheng } = await data('get_capabilities');
  assert.deepEqual(guzheng, { instrument: GUZHENG_21, performance: false, sceneComposition: false, render: false });
  await fails('compose_music', { project, performance: {} }, 'GUZHENG_PERFORMANCE_UNAVAILABLE');
  await fails('compose_music', { project, scene: '雨後留白' }, 'GUZHENG_COMPOSITION_UNAVAILABLE');
  await fails('render_audio', { project }, 'GUZHENG_RENDER_UNAVAILABLE');
  assert.throws(() => renderProject(project), { code: 'GUZHENG_RENDER_UNAVAILABLE' });
});

test('injected scene and sample adapters use the real MCP and shared render paths', async t => {
  const scene = '秋夜的月色，旋律與低音應答';
  const generated = [note('answer', 1, { string: marked(11, 'inferred', false) })];
  const options = { sampleRate: 16000, bitDepth: 16, tailSeconds: 0 };
  let sceneCalls = 0;
  const { create, data, fails, setTrack } = await connect(t, {
    planGuzheng: () => ({ edits: [], conflicts: [] }),
    async composeGuzhengScene(input) {
      sceneCalls++;
      assert.equal(input.scene, scene);
      assert.deepEqual(input.project.tracks[0].instrument, GUZHENG_21);
      input.project.tracks[0].events.length = 0;
      return generated;
    },
    renderGuzheng(project, receivedOptions) {
      assert.deepEqual(receivedOptions, options);
      const score = renderProject(project, receivedOptions, {
        renderGuzhengTrack({ track, automation: receivedAutomation, plan }) {
          assert.deepEqual(receivedAutomation, [automation]);
          assert.equal(track.events[0].id, 'answer');
          assert.deepEqual(track.events[0].fields.string, generated[0].guzheng.string);
          const L = new Float32Array(plan.frames);
          L[100] = 0.25;
          return { L, R: L.slice() };
        },
      });
      const wav = encodePcmWav(score.L, score.R, score.plan.sampleRate, score.plan.bitDepth);
      return { status: 'artifact-ready', metrics: score.metrics, wavBytes: wav.byteLength };
    },
  });
  assert.deepEqual((await data('get_capabilities')).guzheng, {
    instrument: GUZHENG_21, performance: true, sceneComposition: true, render: true,
  });
  const project = await setTrack(await create(), { events: [automation] });
  await fails('compose_music', { project, scene, performance: {} }, 'INVALID_ARGUMENT');
  await fails('compose_music', { project, scene, expectedRevision: 0 }, 'REVISION_CONFLICT');
  const result = (await data('compose_music', { project, scene, expectedRevision: project.revision })).project;
  assert.equal(result.revision, project.revision + 1);
  assert.deepEqual(result.tracks[0].events, [automation, ...generated]);
  assert.ok(!JSON.stringify(result).includes(scene));
  await fails('compose_music', { project: result, scene }, 'GUZHENG_SCORE_EXISTS');
  assert.equal(sceneCalls, 1);
  const render = await data('render_audio', { project: result, options });
  assert.equal(render.status, 'artifact-ready');
  assert.equal(render.metrics.instrument, 'guzheng-21');
  assert.ok(render.metrics.peakDbFS > -24);
  assert.equal(render.wavBytes, renderPlan(result, options).bytes);
});

test('adapter errors surface and malformed adapter results cannot alter score or invent authorship', async t => {
  const providerError = () => { throw Object.assign(new Error('Public fixture diagnostic'), { code: 'FIXTURE_PROVIDER_FAILED' }); };
  const { create, fails, setTrack } = await connect(t, {
    planGuzheng: providerError,
    composeGuzhengScene: providerError,
    renderGuzheng: providerError,
    render() { assert.fail('Provider failure must not retry through the legacy renderer'); },
  });
  const project = await setTrack(await create(), { events: [note('n')] });
  await fails('compose_music', { project, performance: {} }, 'FIXTURE_PROVIDER_FAILED', /Public fixture diagnostic/);
  await fails('compose_music', { project: await create(), scene: '秋' }, 'FIXTURE_PROVIDER_FAILED', /Public fixture diagnostic/);
  await fails('render_audio', { project }, 'FIXTURE_PROVIDER_FAILED', /Public fixture diagnostic/);
  const malformed = await connect(t, {
    planGuzheng: () => ({ edits: [{ trackIndex: 0, eventId: 'n', fields: { note: 69 } }], conflicts: [] }),
    composeGuzhengScene: () => [note('generated', 0, { pluck: marked('strong') })],
  });
  await malformed.fails('compose_music', { project, performance: {} }, 'INVALID_ARGUMENT');
  await malformed.fails('compose_music', { project: await malformed.create(), scene: '秋' }, 'GUZHENG_COMPOSITION_INVALID');
});
