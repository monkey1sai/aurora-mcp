import test from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { nodeAdapter } from '../node-adapter.mjs';
import { createGuzhengServer, createServer } from '../server.mjs';
import { applyGuzhengPerformance } from '../../src/creation/compose.js';
import { GUZHENG_21, GUZHENG_21_TUNING, GUZHENG_FIELDS } from '../../src/creation/guzheng/contract/score.js';
import { renderPlan, renderProject, encodePcmWav } from '../../src/creation/render.js';

const marked = (value, source = 'user', locked = true) => ({ value, source, protected: locked });
const note = (id, beat = 0, guzheng) => ({
  type: 'on', id, beat, note: 62, vel: 0.76, dur: 1, ...(guzheng ? { guzheng } : {}),
});
const automation = { type: 'macro', beat: 0, index: 0, value: 0.3 };

async function connect(t, adapters = {}, { makeServer = createServer, caller } = {}) {
  const server = makeServer(adapters);
  const client = new Client({ name: 'guzheng-contract-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  if (caller !== undefined) {
    const send = clientTransport.send.bind(clientTransport);
    clientTransport.send = (message, options) => send(message, { ...options, authInfo: { clientId: caller } });
  }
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
  return { client, clientTransport, data, invoke, fails, create, setTrack };
}

async function requestOnWire(transport, method, params) {
  const id = 'wire-test:' + method;
  const receive = transport.onmessage;
  const { promise, resolve } = Promise.withResolvers();
  transport.onmessage = (message, extra) => {
    if (message.id === id) resolve(message);
    else receive(message, extra);
  };
  try {
    await transport.send({ jsonrpc: '2.0', id, method, ...(params && { params }) });
    return await promise;
  } finally {
    transport.onmessage = receive;
  }
}

test('guzheng MCP exposes only the seven dedicated tools and rejects other requests on the wire', { timeout: 5000 }, async t => {
  const dedicated = await connect(t, {
    readArtifact: () => assert.fail('Artifacts are not dedicated MCP resources'),
    registerResources: () => assert.fail('Dedicated MCP must not register legacy resources'),
  }, { makeServer: createGuzhengServer });
  const { client, clientTransport } = dedicated;
  assert.equal(client.getServerVersion().name, 'guzheng-mcp');
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), [
    'compose_music', 'create_project', 'get_capabilities', 'get_render_result', 'render_audio', 'resize_project', 'validate_project',
  ]);
  const compose = tools.find(tool => tool.name === 'compose_music').inputSchema;
  assert.ok(compose.required.includes('workId'));
  const { intent } = compose.properties.performance.properties;
  const noteIntent = (intent.oneOf ?? intent.anyOf).find(v => v.properties.kind.const === 'note');
  assert.deepEqual(noteIntent.required.slice().sort(), ['eventId', 'kind', 'trackIndex']);
  assert.equal(noteIntent.additionalProperties, false);
  assert.equal(client.getServerCapabilities().resources, undefined);
  assert.equal(client.getServerCapabilities().prompts, undefined);
  for (const [method, params] of [
    ['resources/list'], ['resources/templates/list'], ['resources/read', { uri: 'memory://fixture' }],
    ['prompts/list'], ['prompts/get', { name: 'scene_sound' }],
  ]) {
    assert.equal((await requestOnWire(clientTransport, method, params)).error.code, -32601);
  }
  const legacy = await connect(t);
  assert.equal(legacy.client.getServerVersion().name, 'aurora-mcp');
  const { tools: legacyTools } = await legacy.client.listTools();
  const dedicatedNames = new Set(tools.map(tool => tool.name));
  for (const { name } of legacyTools.filter(tool => !dedicatedNames.has(tool.name))) {
    await assert.rejects(client.callTool({ name, arguments: {} }), /Tool .+ not found/);
  }
  assert.ok((await legacy.client.listPrompts()).prompts.some(prompt => prompt.name === 'scene_sound'));
});

test('guzheng MCP uses current work service results with SDK context and does not advance revisions itself', async t => {
  const owner = 'fixture-owner';
  const workId = '11111111-1111-4111-8111-111111111111';
  const calls = [];
  const code = (name, message) => Object.assign(new Error(message), { code: name });
  let saved, readProject, readContext;
  const noteScope = { kind: 'note', trackIndex: 0, eventId: 'theme' };
  const intent = { ...noteScope, string: 16, harmonic: { partial: 4 } };
  const conflict = { code: 'hand-busy', trackIndex: 0, eventId: 'theme', beat: 0,
    string: 16, action: 'harmonic', remedies: ['change-timing'] };
  const requireCurrent = (input, ctx) => {
    if (ctx.http?.authInfo?.clientId !== owner || input.workId !== workId) throw code('WORK_NOT_FOUND', 'Work unavailable for this caller');
    if (input.project.revision !== saved.project.revision ||
        (input.expectedRevision !== undefined && input.expectedRevision !== saved.project.revision)) {
      throw code('REVISION_CONFLICT', 'Stale work');
    }
    if (!isDeepStrictEqual(input.project, saved.project)) throw code('WORK_SNAPSHOT_MISMATCH', 'Work snapshot differs');
  };
  const adapters = {
    guzhengWorks: {
      async create(input, ctx) {
        calls.push('create');
        assert.equal(ctx.http.authInfo.clientId, owner);
        assert.deepEqual(Object.keys(input), ['project']);
        assert.equal(input.project.revision, 0);
        assert.equal(input.project.kind, 'music');
        assert.deepEqual(input.project.tracks[0].instrument, GUZHENG_21);
        assert.deepEqual(input.project.tracks[0].events, []);
        return saved = { workId, project: input.project };
      },
      async compose(input, ctx) {
        calls.push('compose');
        requireCurrent(input, ctx);
        assert.equal(input.scene, '山間古箏');
        assert.equal(input.expectedRevision, 0);
        const project = structuredClone(saved.project);
        project.revision++;
        project.tracks[0].events = [{ ...note('theme'), note: 74 }];
        return saved = { workId, project };
      },
      async arrange(input, ctx) {
        calls.push('arrange');
        requireCurrent(input, ctx);
        assert.deepEqual(input.scope, noteScope);
        assert.deepEqual(input.intent, intent);
        assert.equal(input.expectedRevision, undefined);
        return { ...saved, status: 'conflict', plan: { scope: noteScope }, conflicts: [conflict] };
      },
      async resize(input, ctx) {
        calls.push('resize');
        requireCurrent(input, ctx);
        assert.equal(input.lengthBeats, 8);
        const project = { ...saved.project, lengthBeats: input.lengthBeats, revision: saved.project.revision + 1 };
        return saved = { workId, project };
      },
      async current(input, ctx) {
        calls.push('current');
        requireCurrent(input, ctx);
        assert.ok(!Object.hasOwn(input, 'options'));
        readProject = structuredClone(saved.project);
        readContext = ctx;
        return { workId, project: readProject };
      },
    },
    renderGuzheng(project, options, ctx) {
      calls.push('render');
      assert.equal(project, readProject);
      assert.equal(ctx, readContext);
      assert.deepEqual(options, { sampleRate: 16000 });
      return { id: 'dedicated-job', status: 'queued' };
    },
    result(id) {
      assert.equal(id, 'dedicated-job');
      return { id, status: 'artifact-ready' };
    },
    planGuzheng() { assert.fail('Dedicated MCP must not replan'); },
    composeGuzhengScene() { assert.fail('Dedicated MCP must not recompose'); },
    render() { assert.fail('Dedicated MCP must not use the Aurora renderer'); },
  };
  const session = await connect(t, adapters, { makeServer: createGuzhengServer, caller: owner });
  const { data, invoke, fails } = session;
  const created = await data('create_project', { title: '第一首', axes: { rhythm: { bars: 1 } } });
  assert.deepEqual(created, saved);
  const composed = await data('compose_music', { ...created, expectedRevision: 0, scene: '山間古箏' });
  assert.deepEqual(composed, saved);
  const arranged = await invoke('compose_music', { ...composed, performance: { scope: noteScope, intent } });
  assert.deepEqual(arranged, { status: 'conflict', data: { ...composed, status: 'conflict', plan: { scope: noteScope }, conflicts: [conflict] } });
  const resized = await data('resize_project', { ...composed, lengthBeats: 8 });
  assert.deepEqual(resized, saved);
  assert.equal(resized.project.revision, composed.project.revision + 1);
  const validated = await data('validate_project', resized);
  assert.deepEqual(validated, { ...resized, plan: renderPlan(resized.project) });
  assert.deepEqual(await data('render_audio', { ...resized, options: { sampleRate: 16000 } }), { id: 'dedicated-job', status: 'queued' });
  assert.deepEqual(await data('get_render_result', { id: 'dedicated-job' }), { id: 'dedicated-job', status: 'artifact-ready' });
  assert.deepEqual(calls, ['create', 'compose', 'arrange', 'resize', 'current', 'current', 'render']);

  const beforeStale = structuredClone(saved);
  await fails('resize_project', { ...composed, lengthBeats: 10 }, 'REVISION_CONFLICT');
  await fails('compose_music', { ...composed, expectedRevision: composed.project.revision,
    performance: { scope: noteScope, intent } }, 'REVISION_CONFLICT');
  await fails('compose_music', { ...resized, expectedRevision: composed.project.revision,
    performance: { scope: noteScope, intent } }, 'REVISION_CONFLICT');
  assert.deepEqual(saved, beforeStale);
  await fails('validate_project', { ...resized, expectedRevision: 0 }, 'REVISION_CONFLICT');
  const forged = structuredClone(resized);
  forged.project.tracks[0].events[0].guzheng = { string: marked(16, 'inferred', false) };
  await fails('render_audio', forged, 'WORK_SNAPSHOT_MISMATCH');
  await fails('compose_music', { ...forged, performance: { scope: noteScope, intent } }, 'WORK_SNAPSHOT_MISMATCH');
  const other = await connect(t, adapters, { makeServer: createGuzhengServer, caller: 'fixture-other' });
  await other.fails('render_audio', resized, 'WORK_NOT_FOUND');
  await other.fails('resize_project', { ...resized, lengthBeats: 9 }, 'WORK_NOT_FOUND');
  assert.equal(calls.filter(method => method === 'render').length, 1);
  assert.deepEqual(saved, resized);
});

test('dedicated note intent identifies exactly one note on its scoped track before arrange', async t => {
  const legacy = await connect(t);
  const project = await legacy.setTrack(await legacy.create(), { events: [note('shared'), note('first', 1)] });
  project.tracks.push({ ...project.tracks[0], events: [note('shared'), note('second', 1)] });
  const work = { workId: '11111111-1111-4111-8111-111111111111', project, expectedRevision: project.revision };
  const scope = { kind: 'note', trackIndex: 1, eventId: 'shared' };
  const intent = { ...scope, rightFinger: 'index' };
  const received = [];
  const { invoke, fails } = await connect(t, { guzhengWorks: {
    arrange(input) {
      received.push(input);
      return { status: 'unchanged', project: input.project, workId: input.workId };
    },
  } }, { makeServer: createGuzhengServer });

  for (const performance of [
    { intent }, { scope: { kind: 'score' }, intent },
    { scope: { kind: 'section', startBeat: 0, endBeat: 2 }, intent },
    { scope: { kind: 'note', eventId: 'shared' }, intent },
    { scope: { kind: 'note', trackIndex: 1 }, intent },
    ...[
      { kind: 'note', rightFinger: 'index' },
      { kind: 'note', rightFinger: 'index', trackIndex: 1 },
      { kind: 'note', rightFinger: 'index', eventId: 'shared' },
      scope,
      { ...intent, extra: true }, { ...scope, harmonic: { partial: 4 } },
      { ...scope, kind: 'tremolo-pluck', pluck: 'soft' },
    ].map(intent => ({ scope, intent })),
    ...[
      { eventId: 'bad id' }, { eventId: 'a'.repeat(65) },
      { trackIndex: -1 }, { trackIndex: 0.5 }, { trackIndex: 8 },
    ].map(target => ({ scope: { ...scope, ...target }, intent: { ...intent, ...target } })),
  ]) await fails('compose_music', { ...work, performance });
  for (const mismatch of [{ trackIndex: 0 }, { eventId: 'second' }]) {
    await fails('compose_music', { ...work, performance: { scope, intent: { ...intent, ...mismatch } } }, 'INVALID_ARGUMENT');
  }
  for (const [target, code] of [
    [{ eventId: 'first' }, 'NOT_FOUND'], [{ eventId: 'absent' }, 'NOT_FOUND'], [{ trackIndex: 2 }, 'INVALID_ARGUMENT'],
  ]) {
    await fails('compose_music', { ...work, performance: {
      scope: { ...scope, ...target }, intent: { ...intent, ...target },
    } }, code);
  }
  assert.deepEqual(received, []);

  for (const performance of [
    { scope, intent },
    { scope: { kind: 'section', startBeat: 0, endBeat: 1 }, intent: { kind: 'tremolo-pluck', pluck: 'soft' } },
    { scope: { kind: 'score' }, intent: { kind: 'tremolo-pluck', pluck: 'strong' } },
  ]) {
    await invoke('compose_music', { ...work, performance });
    assert.deepEqual(received.shift(), { ...work, ...performance });
  }
  assert.deepEqual(received, []);
});

test('guzheng MCP rejects invalid work input and requires dedicated work and render adapters', async t => {
  const legacy = await connect(t);
  const project = await legacy.create();
  const work = { workId: '11111111-1111-4111-8111-111111111111', project };
  const fallback = () => assert.fail('Dedicated MCP must never fall back to a legacy adapter');
  const dedicated = { makeServer: createGuzhengServer };
  const { data, fails } = await connect(t, { render: fallback, planGuzheng: fallback, composeGuzhengScene: fallback }, dedicated);
  const { guzheng } = await data('get_capabilities');
  assert.deepEqual(guzheng.works, { create: false, compose: false, arrange: false, resize: false, current: false });
  assert.equal(guzheng.render, false);
  await fails('create_project', { kind: 'sfx' });
  await fails('create_project', { title: '試作', project });
  await fails('create_project', { caller: 'impostor' });
  await fails('create_project', {}, 'GUZHENG_WORKS_UNAVAILABLE');
  await fails('compose_music', { ...work, caller: 'impostor', scene: '試作' });
  await fails('compose_music', { ...work, scene: '    ' });
  await fails('compose_music', { ...work, scene: '試作', performance: {} });
  await fails('compose_music', work);
  await fails('compose_music', { ...work, performance: { intent: { kind: 'note', string: 16 } } });
  await fails('compose_music', { ...work, scene: '試作' }, 'GUZHENG_WORKS_UNAVAILABLE');
  await fails('compose_music', { ...work, performance: {} }, 'GUZHENG_WORKS_UNAVAILABLE');
  await fails('resize_project', { ...work, lengthBeats: 721 });
  await fails('resize_project', { ...work, lengthBeats: 8 }, 'GUZHENG_WORKS_UNAVAILABLE');
  await fails('validate_project', { project });
  await fails('validate_project', { ...work, workId: 'not-a-work' });
  await fails('validate_project', { ...work, expectedRevision: -1 });
  await fails('validate_project', { ...work, project: { ...project, version: '0.9.0' } });
  const synth = (await legacy.data('create_project')).project;
  await fails('validate_project', { ...work, project: synth }, 'GUZHENG_NOT_ENABLED');
  await fails('render_audio', { ...work, project: { ...project, tracks: [...project.tracks, ...synth.tracks] } }, 'GUZHENG_NOT_ENABLED');
  await fails('validate_project', work, 'GUZHENG_WORKS_UNAVAILABLE');
  await fails('render_audio', work, 'GUZHENG_WORKS_UNAVAILABLE');
  assert.deepEqual(await data('get_render_result', { id: 'fixture' }), { status: 'unavailable' });

  const noRenderer = await connect(t, {
    guzhengWorks: { async current(input) { assert.deepEqual(input, work); return work; } },
    render: fallback,
  }, dedicated);
  await noRenderer.fails('render_audio', work, 'GUZHENG_RENDER_UNAVAILABLE');
});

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

test('timbre inspection rejects guzheng-21 events before acoustic or static fallback', async t => {
  const adapter = nodeAdapter();
  t.after(() => adapter.close());
  const inspect = adapter.inspectTimbre;
  const calls = [];
  adapter.inspectTimbre = (patch, options, ctx) => {
    calls.push(options);
    return inspect(patch, options, ctx);
  };
  const { data, fails, setTrack } = await connect(t, adapter);
  const creation = { axes: { rhythm: { bpm: 120, bars: 1 }, timbre: { preset: 'Jade Guzheng' } } };
  const modern = (await data('create_project', { ...creation, instrument: GUZHENG_21 })).project;
  const old = (await data('create_project', creation)).project;
  const oldEvent = { type: 'on', note: 62, beat: 0, vel: 0.76, dur: 0.2 };
  const legacy = await setTrack(old, { events: [oldEvent] });
  const damped = await setTrack(modern, { events: [{
    ...oldEvent, id: 'sample',
    guzheng: { string: marked(11), pluck: marked('none'), damp: marked({ offsetBeats: 0.1, hand: 'left' }) },
  }] });
  const strong = await setTrack(modern, { events: [{
    ...oldEvent, id: 'sample', guzheng: { string: marked(11), pluck: marked('strong') },
  }] });
  const mixed = (await data('add_track', { project: legacy, track: strong.tracks[0] })).project;
  const options = { useTrackEvents: true, checkMacros: false, sampleRate: 16000 };
  const code = 'GUZHENG_TIMBRE_INSPECTION_UNAVAILABLE';
  const message = /guzheng-21 track events.*useTrackEvents=false/;
  await fails('inspect_timbre', { ...options, project: damped }, code, message);
  await fails('inspect_timbre', { ...options, project: mixed, index: 1 }, code, message);
  const staticHost = await connect(t);
  await staticHost.fails('inspect_timbre', { ...options, project: strong }, code, message);
  assert.equal(calls.length, 0);

  const legacyReport = await data('inspect_timbre', { ...options, project: mixed, index: 0 });
  assert.equal(legacyReport.reference, 'track-events');
  assert.ok(Number.isFinite(legacyReport.metrics.lufs));
  assert.deepEqual(calls[0].events, [oldEvent]);
  assert.equal(calls[0].globals['global.bpm'], 120);
  const patchReport = await data('inspect_timbre', { ...options, project: strong, useTrackEvents: false });
  assert.equal(patchReport.reference, 'factory-audition');
  assert.equal(calls[1].useTrackEvents, false);
  assert.equal(calls.length, 2);
});

test('guzheng composition and phrases preserve beat-zero macro automation or report a conflict', async t => {
  const { data, fails, setTrack } = await connect(t);
  const { project } = await data('create_project', {
    instrument: GUZHENG_21, axes: { timbre: { preset: 'Jade Guzheng' } },
  });
  const events = [{ ...automation, index: 1 }, automation];
  const score = await setTrack(project, { events });
  for (const tool of ['compose_music', 'apply_phrase']) {
    const composed = (await data(tool, { project: score })).project;
    assert.deepEqual(composed.tracks[0].events.filter(event => event.type !== 'on'), events);
    assert.ok(composed.tracks[0].events.some(event => event.type === 'on'));
    assert.equal(composed.revision, score.revision + 1);
  }
  await fails('apply_phrase', { project: score, macroRides: true }, 'GUZHENG_AUTOMATION_CONFLICT');
  assert.deepEqual((await data('export_project', { project: score })).project, score);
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

test('MCP discovers and forwards immutable performance intent only for the current call', async t => {
  const calls = [];
  const { client, create, setTrack, invoke } = await connect(t, {
    planGuzheng(...args) {
      const [plan, intent] = args;
      calls.push(args);
      if (!intent) return { edits: [], conflicts: [] };
      assert.ok(Object.isFrozen(intent));
      if (intent.harmonic) assert.ok(Object.isFrozen(intent.harmonic));
      const { kind, ...fields } = intent;
      const edits = plan.tracks.flatMap(({ trackIndex, events }) => events
        .filter(event => event.selected && (kind === 'note' || event.fields.tremolo))
        .map(({ id }) => ({ trackIndex, eventId: id, fields })));
      return { edits, conflicts: [] };
    },
  });
  const { tools } = await client.listTools();
  const performanceSchema = tools.find(tool => tool.name === 'compose_music').inputSchema.properties.performance;
  assert.ok(!performanceSchema.required?.includes('intent'));
  const { intent: advertised } = performanceSchema.properties;
  const variants = advertised.oneOf ?? advertised.anyOf;
  assert.deepEqual(variants.map(variant => variant.properties.kind.const), ['tremolo-pluck', 'note']);
  assert.ok(variants.every(variant => variant.additionalProperties === false));
  assert.deepEqual(variants[0].properties.pluck.enum, ['soft', 'normal', 'strong']);
  assert.equal(variants[1].properties.string.maximum, 21);
  assert.equal(variants[1].properties.harmonic.properties.partial.maximum, 8);

  const tremolo = { tremolo: marked({ rateHz: 7 }) };
  const events = [
    { ...note('theme', 0, tremolo), vel: 0.67 }, { ...note('harmonic', 0.5), note: 74 },
    { ...note('boundary', 1, tremolo), vel: 0.71 }, automation,
  ];
  const project = await setTrack(await create(), { events });
  const arrange = performance => invoke('compose_music', { project, performance, expectedRevision: project.revision });
  const section = { kind: 'section', startBeat: 0, endBeat: 1 };
  const noteScope = { kind: 'note', trackIndex: 0, eventId: 'harmonic' };
  const cases = [
    [{ scope: section, intent: { kind: 'tremolo-pluck', pluck: 'soft' } }, [0], { pluck: 'soft' }],
    [{ intent: { kind: 'tremolo-pluck', pluck: 'strong' } }, [0, 2], { pluck: 'strong' }],
    [{ scope: { ...noteScope, eventId: 'boundary' }, intent: { kind: 'tremolo-pluck', pluck: 'normal' } }, [2], { pluck: 'normal' }],
    [{ scope: noteScope, intent: { kind: 'note', string: 16, rightFinger: 'index', leftFinger: 'thumb', harmonic: { partial: 4 } } },
      [1], { string: 16, rightFinger: 'index', leftFinger: 'thumb', harmonic: { partial: 4 } }],
  ];
  for (const [performance, indices, fields] of cases) {
    const result = await arrange(performance);
    assert.equal(result.status, 'applied');
    const expected = structuredClone(project);
    expected.revision++;
    for (const index of indices) {
      Object.assign(expected.tracks[0].events[index].guzheng ??= {}, Object.fromEntries(Object.entries(fields)
        .map(([field, value]) => [field, marked(value, 'inferred', false)])));
    }
    assert.deepEqual(result.data.project, expected);
    assert.ok(!Object.hasOwn(result.data.plan, 'intent'));
    assert.deepEqual(calls.at(-1)[1], performance.intent);
    assert.deepEqual(calls.at(-1)[0].scope, performance.scope ?? { kind: 'score' });
  }
  const unchanged = await arrange({});
  assert.equal(unchanged.status, 'unchanged');
  assert.deepEqual(unchanged.data.project, project);
  assert.deepEqual(calls.map(args => args.length), [2, 2, 2, 2, 1]);
});

test('MCP rejects invalid performance intents and leaves scores atomic on intent conflicts', async t => {
  const scope = { kind: 'note', trackIndex: 0, eventId: 'theme' };
  const harmonic = { kind: 'note', string: 11, harmonic: { partial: 4 } };
  const conflict = { code: 'unplayable-pitch', trackIndex: 0, eventId: 'theme', beat: 0,
    string: 11, action: 'harmonic', remedies: ['choose-string'] };
  let calls = 0, proposal;
  const { create, setTrack, invoke, fails } = await connect(t, {
    planGuzheng() { calls++; return proposal; },
  });
  const project = await setTrack(await create(), { events: [
    { ...note('theme', 0, { tremolo: marked({ rateHz: 7 }), pluck: marked('normal', 'user', false) }), note: 74 },
    note('plain', 1),
  ] });
  const tremolo = { kind: 'tremolo-pluck', pluck: 'soft' };
  const invalid = [
    { intent: null }, { intent: { kind: 'other' } }, { intent: { ...tremolo, pluck: 'none' } },
    { intent: { ...tremolo, pluck: 0.48 } }, { intent: { ...tremolo, rateHz: 20 } },
    { intent: { kind: 'note', string: 16 } }, { scope: { kind: 'score' }, intent: harmonic },
    { scope: { kind: 'section', startBeat: 0, endBeat: 1 }, intent: harmonic },
    ...[{ kind: 'note' }, { ...harmonic, string: 22 }, { ...harmonic, string: 1.5 },
      { kind: 'note', harmonic: { partial: 4 } }, { ...harmonic, harmonic: { partial: 9 } },
      { ...harmonic, harmonic: { partial: 4, source: 'inferred' } }, { ...harmonic, eventId: 'theme' },
      { ...harmonic, trackIndex: 0, eventId: 'theme' },
      { ...harmonic, protected: false }, { ...harmonic, rightFinger: 'sixth' },
    ].map(intent => ({ scope, intent })),
  ];
  for (const performance of invalid) await fails('compose_music', { project, performance });
  await fails('compose_music', { project, performance: { scope, intent: tremolo }, expectedRevision: project.revision - 1 }, 'REVISION_CONFLICT');
  assert.equal(calls, 0);

  const arrange = intent => invoke('compose_music', { project, performance: { scope, intent } });
  const edit = (eventId, fields) => ({ trackIndex: 0, eventId, fields });
  proposal = { edits: [edit('theme', { string: 11 })], conflicts: [conflict] };
  const unplayable = await arrange(harmonic);
  assert.equal(unplayable.status, 'conflict');
  assert.deepEqual(unplayable.data.conflicts, [conflict]);
  assert.deepEqual(unplayable.data.project, project);
  proposal = { edits: [edit('theme', { pluck: 'soft' })], conflicts: [] };
  const authored = await arrange(tremolo);
  assert.equal(authored.status, 'conflict');
  assert.deepEqual(authored.data.conflicts.map(({ code }) => code), ['protected-field']);
  assert.deepEqual(authored.data.project, project);

  for (const proposed of [edit('theme', { pluck: 'soft', tremolo: { rateHz: 10 } }), edit('plain', { pluck: 'soft' })]) {
    proposal = { edits: [proposed], conflicts: [] };
    await fails('compose_music', { project, performance: { intent: tremolo } }, 'INVALID_ARGUMENT', /outside the requested intent/);
  }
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

test('MCP saves inferred fields exactly and keeps serialized source claims outside the planner trust boundary', async t => {
  let fields, conflicts = [];
  const { create, data, fails, invoke, setTrack } = await connect(t, {
    planGuzheng: () => ({ edits: [{ trackIndex: 0, eventId: 'theme', fields }], conflicts }),
  });
  const theme = note('theme', 0, { rightFinger: marked('index', 'user', false), pluck: marked('strong', 'score', false) });
  const original = await setTrack(await create(), { events: [theme, note('outside', 1), automation] });
  const scope = { kind: 'note', trackIndex: 0, eventId: 'theme' };
  const plan = project => invoke('compose_music', { project, performance: { scope } });
  fields = { rightFinger: 'middle', pluck: 'soft', leftFinger: 'thumb' };
  const authored = await plan(original);
  assert.equal(authored.status, 'conflict');
  assert.deepEqual(authored.data.project, original);
  assert.deepEqual(authored.data.conflicts.map(({ code, action, remedies }) => ({ code, action, remedies })), [
    { code: 'protected-field', action: 'rightFinger', remedies: ['edit-notation'] },
    { code: 'protected-field', action: 'pluck', remedies: ['edit-notation'] },
  ]);
  fields = { leftFinger: 'thumb' };
  const generated = await plan(original);
  assert.equal(generated.status, 'applied');
  assert.equal(generated.data.project.revision, original.revision + 1);
  const exported = await data('export_project', { project: generated.data.project });
  const wire = JSON.parse(JSON.stringify(exported.project));
  const returned = await setTrack(wire, { events: wire.tracks[0].events });
  assert.deepEqual(returned.tracks, wire.tracks);
  assert.deepEqual(returned.tracks[0].events[0].guzheng.leftFinger, marked('thumb', 'inferred', false));
  assert.deepEqual(returned.tracks[0].events.slice(1), original.tracks[0].events.slice(1));
  const lockedSnapshot = structuredClone(wire);
  lockedSnapshot.tracks[0].events[0].guzheng.leftFinger.protected = true;
  for (const snapshot of [wire, lockedSnapshot]) {
    const replacement = structuredClone(snapshot.tracks[0].events);
    const entry = replacement[0].guzheng.leftFinger;
    entry.protected = !entry.protected;
    await fails('set_track', { project: snapshot, changes: { events: replacement } }, 'INVALID_ARGUMENT', /must use source/);
  }
  const transplanted = { ...wire.tracks[0].events[0], id: 'new-id' };
  await fails('set_track', { project: wire, changes: { events: [transplanted] } }, 'INVALID_ARGUMENT', /must use source/);
  await fails('add_track', { project: wire, track: wire.tracks[0] }, 'INVALID_ARGUMENT', /must use source/);

  fields = { leftFinger: 'middle' };
  const unverified = await plan(returned);
  assert.equal(unverified.status, 'conflict');
  assert.deepEqual(unverified.data.project, returned);
  assert.deepEqual(unverified.data.conflicts[0].remedies, ['edit-notation']);
  const claimed = structuredClone(original);
  claimed.tracks[0].events[0].guzheng.rightFinger.source = 'inferred';
  fields = { rightFinger: 'middle' };
  const selfReported = await plan(claimed);
  assert.equal(selfReported.status, 'conflict');
  assert.deepEqual(selfReported.data.project, claimed);
  assert.deepEqual(selfReported.data.conflicts[0].remedies, ['edit-notation']);
  await fails('compose_music', { project: claimed, performance: { scope, verifyInferred: true } });

  fields = { tremolo: { rateHz: 7 } };
  conflicts = [{ code: 'no-solution', trackIndex: 0, eventId: 'theme', beat: 0, string: 11,
    action: 'play', remedies: ['simplify-technique'] }];
  const unsolved = await plan(wire);
  assert.equal(unsolved.status, 'conflict');
  assert.deepEqual(unsolved.data.conflicts, conflicts);
  assert.deepEqual(unsolved.data.project, wire);
});

test('MCP revises only current-work inferences verified by the host after JSON roundtrip', async t => {
  const edit = (eventId, fields) => ({ trackIndex: 0, eventId, fields });
  let edits = [edit('theme', { rightFinger: 'thumb', leftFinger: 'index' }), edit('outside', { rightFinger: 'ring' })];
  let conflicts = [], record;
  const checks = [];
  const { create, setTrack, invoke } = await connect(t, {
    planGuzheng: () => ({ edits, conflicts }),
    verifyInferred(evidence, ctx) {
      assert.ok(ctx);
      assert.ok(Object.isFrozen(evidence.project.tracks[0].events[0].guzheng.rightFinger));
      checks.push(evidence);
      return isDeepStrictEqual(evidence, record);
    },
  });
  const theme = note('theme', 0, { pluck: marked('strong', 'score', false), hand: marked('right', 'user', false) });
  const score = await setTrack(await create(), { events: [theme, note('outside', 1), automation] });
  const generated = await invoke('compose_music', { project: score, performance: {} });
  assert.equal(generated.status, 'applied');
  assert.equal(checks.length, 0);
  const wire = JSON.parse(JSON.stringify(generated.data.project));
  const event = wire.tracks[0].events[0];
  record = { project: wire, revision: wire.revision, trackIndex: 0, eventId: event.id, field: 'rightFinger',
    beat: event.beat, dur: event.dur, note: event.note, vel: event.vel, ...event.guzheng.rightFinger };

  const noteScope = { kind: 'note', trackIndex: 0, eventId: 'theme' };
  const arrange = (project, scope = noteScope) => invoke('compose_music', {
    project, performance: { scope }, expectedRevision: project.revision,
  });
  edits = [edit('theme', { rightFinger: 'middle' })];
  for (const scope of [{ kind: 'section', trackIndex: 0, startBeat: 0, endBeat: 1 }, noteScope]) {
    const result = await arrange(wire, scope);
    assert.equal(result.status, 'applied');
    const expected = structuredClone(wire);
    expected.revision++;
    expected.tracks[0].events[0].guzheng.rightFinger.value = 'middle';
    assert.deepEqual(result.data.project, expected);
    assert.deepEqual(result.data.conflicts, []);
    assert.deepEqual(checks.at(-1), record);
  }
  assert.equal(checks.length, 2);

  async function blocked(project, codes) {
    const result = await arrange(project);
    assert.equal(result.status, 'conflict');
    assert.deepEqual(result.data.project, project);
    assert.deepEqual(result.data.conflicts.map(({ code }) => code), codes);
  }
  const tampered = structuredClone(wire);
  tampered.tracks[0].events[0].guzheng.rightFinger.value = 'index';
  await blocked(tampered, ['protected-field']);
  const retimed = structuredClone(wire);
  retimed.tracks[0].events[0].dur = 0.5;
  await blocked(retimed, ['protected-field']);
  await blocked({ ...wire, title: 'Different work with matching note metadata' }, ['protected-field']);
  assert.equal(checks.length, 5);

  const locked = structuredClone(wire);
  locked.tracks[0].events[0].guzheng.rightFinger.protected = true;
  await blocked(locked, ['protected-field']);
  edits = [edit('theme', { pluck: 'soft', hand: 'left' }), edit('outside', { rightFinger: 'middle' })];
  await blocked(wire, ['protected-field', 'protected-field', 'outside-scope']);
  assert.equal(checks.length, 5);

  edits = [edit('theme', { rightFinger: 'middle' })];
  conflicts = [{ code: 'no-solution', trackIndex: 0, eventId: 'theme', beat: 0, string: 11,
    action: 'play', remedies: ['simplify-technique'] }];
  await blocked(wire, ['no-solution']);
  assert.equal(checks.length, 6);
  assert.deepEqual(checks.at(-1), record);
});

test('the shared planner can revise a verified inference from its own output or a host record', async t => {
  const { create, setTrack } = await connect(t);
  const score = await setTrack(await create(), { events: [note('theme'), note('outside', 1)] });
  const scope = { kind: 'note', trackIndex: 0, eventId: 'theme' };
  const solver = value => () => ({ edits: [{ trackIndex: 0, eventId: 'theme', fields: { string: value } }], conflicts: [] });
  const generated = applyGuzhengPerformance(score, { scope }, { planGuzheng: solver(11) });
  assert.equal(generated.status, 'applied');
  const wire = JSON.parse(JSON.stringify(generated.project));
  const inProcess = applyGuzhengPerformance(generated.project, { scope }, { planGuzheng: solver(12) });
  assert.equal(inProcess.status, 'applied');
  assert.equal(inProcess.project.revision, generated.project.revision + 1);
  assert.deepEqual(inProcess.project.tracks[0].events[0].guzheng.string, marked(12, 'inferred', false));
  const serialized = applyGuzhengPerformance(wire, { scope }, { planGuzheng: solver(12) });
  assert.equal(serialized.status, 'conflict');
  assert.deepEqual(serialized.project, wire);

  const { beat, dur, note: pitch, vel, guzheng } = generated.project.tracks[0].events[0];
  const record = { revision: generated.project.revision, trackIndex: 0, eventId: 'theme', field: 'string',
    beat, dur, note: pitch, vel, value: guzheng.string.value };
  let evidenceChecks = 0;
  const verified = applyGuzhengPerformance(wire, { scope }, {
    planGuzheng: solver(12),
    verifyInferred(entry) {
      evidenceChecks++;
      assert.deepEqual(entry, record);
      return true;
    },
  });
  assert.equal(evidenceChecks, 1);
  assert.equal(verified.status, 'applied');
  assert.deepEqual(verified.project, inProcess.project);
  assert.deepEqual(verified.project.tracks[0].events[1], score.tracks[0].events[1]);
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
  await fails('compose_music', { project, performance: { intent: { kind: 'tremolo-pluck', pluck: 'soft' } } }, 'GUZHENG_PERFORMANCE_UNAVAILABLE');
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
