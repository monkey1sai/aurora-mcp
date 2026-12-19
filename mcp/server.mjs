import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import * as S from './schemas.mjs';
import * as P from '../src/creation/project.js';
import * as C from '../src/creation/compose.js';
import * as L from '../src/creation/library.js';
import * as TE from '../src/creation/timbre-engine.js';
import { GUZHENG_21, sameGuzhengValue, validateAuthoredGuzhengEvents, withGuzhengEventIds } from '../src/creation/guzheng/contract/score.js';
import { inspectTimbreStatic } from '../src/creation/timbre-analysis.js';
import { renderPlan } from '../src/creation/render.js';
import { GUZHENG_21_TUNING } from '../src/creation/guzheng/contract/score.js';
import { ARPEGGIO_STEP, buyerPlayback, buyerVoiceBudget } from '../src/creation/guzheng/performance/buyer-score.js';
import { DAMP_SECONDS, PREPRESS_SECONDS, RING_SECONDS } from '../src/creation/guzheng/performance/physical.js';
const obj = fields => z.object(fields).strict();
const reply = (status, data) => ({ content: [{ type: 'text', text: JSON.stringify({ status, data }) }], structuredContent: { status, data } });
const wrapProject = p => ({ project: p });
const hasGuzheng = project => project.tracks.some(track => track.instrument?.id === GUZHENG_21.id);
const hasGuzhengNote = track => track.events.some(event => event.type === 'on' && (event.id !== undefined || event.guzheng !== undefined));

function freezeSnapshot(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freezeSnapshot(child);
    Object.freeze(value);
  }
  return value;
}

function planWithIntent(planGuzheng, intent) {
  const request = freezeSnapshot(P.copy(intent));
  const { kind, ...requestedFields } = request;
  return plan => {
    const tremoloTargets = kind === 'tremolo-pluck' ? new Set(plan.tracks.flatMap(({ trackIndex, events }) =>
      events.filter(event => event.selected && event.fields.tremolo).map(event => trackIndex + ':' + event.id))) : undefined;
    const result = planGuzheng(plan, request);
    if (Array.isArray(result?.edits)) for (const edit of result.edits) {
      const fields = Object.entries(edit?.fields ?? {});
      if (!fields.length) continue;
      if (fields.some(([field, value]) =>
        !Object.hasOwn(requestedFields, field) || !sameGuzhengValue(requestedFields[field], value)) ||
        (tremoloTargets && !tremoloTargets.has(edit.trackIndex + ':' + edit.eventId))) {
        P.fail('INVALID_ARGUMENT', 'Performance solver proposed an edit outside the requested intent');
      }
    }
    return result;
  };
}

function setMcpTrack({ project, index, changes: { instrument, ...changes }, expectedRevision }) {
  const current = P.track(project, index);
  if (changes.events && (instrument || current.instrument)) validateAuthoredGuzhengEvents(changes.events, current.events);
  if (!instrument || current.instrument) return P.setTrack(project, index, changes, expectedRevision);
  if (!Object.keys(changes).length) return P.enableGuzheng(project, index, expectedRevision);
  // Opting in and supplying track changes is one revision, including an explicit replacement score.
  return P.edited(project, next => {
    const track = P.track(next, index);
    const supplied = P.copy(changes);
    Object.assign(track, supplied, {
      instrument: { ...GUZHENG_21 },
      events: supplied.events ?? withGuzhengEventIds(track.events),
    });
  }, expectedRevision);
}

async function composeMusic({ project, performance, scene, expectedRevision }, adapters, ctx) {
  if (performance && scene !== undefined) P.fail('INVALID_ARGUMENT', 'Choose either performance or scene');
  if (performance) {
    const { scope, intent } = performance;
    const solver = adapters.planGuzheng;
    let snapshot;
    // The shared contract asks only about changed, selected, unlocked inferred fields.
    const verifyInferred = typeof adapters.verifyInferred === 'function' ? entry => adapters.verifyInferred({
      ...entry, source: 'inferred', protected: false, project: snapshot ??= freezeSnapshot(P.copy(project)),
    }, ctx) : undefined;
    return C.applyGuzhengPerformance(project, { scope, expectedRevision }, {
      planGuzheng: intent && typeof solver === 'function' ? planWithIntent(solver, intent) : solver, verifyInferred,
    });
  }
  if (expectedRevision !== undefined && expectedRevision !== project.revision) {
    P.fail('REVISION_CONFLICT', 'Expected ' + expectedRevision + ', current ' + project.revision);
  }
  if (scene === undefined) return wrapProject(C.compose(project));
  const track = P.track(project);
  if (!track.instrument) P.fail('GUZHENG_NOT_ENABLED', 'Create a guzheng-21 project or enable guzheng-21 on the first track before composing from a scene');
  if (track.events.some(event => event.type === 'on')) {
    P.fail('GUZHENG_SCORE_EXISTS', 'Compose from a scene on an empty guzheng-21 score or create a separate project');
  }
  if (typeof adapters.composeGuzhengScene !== 'function') {
    P.fail('GUZHENG_COMPOSITION_UNAVAILABLE', 'The guzheng-21 scene composer is not installed; use the motif composer or supply an authored score');
  }
  // The adapter returns original notes. Only the host receives the brief and runtime context.
  const result = S.GuzhengSceneNotes.safeParse(await adapters.composeGuzhengScene({ scene, project: P.copy(project) }, ctx));
  if (!result.success || result.data.some(event => Object.values(event.guzheng ?? {}).some(entry => entry.source !== 'inferred' || entry.protected))) {
    P.fail('GUZHENG_COMPOSITION_INVALID', 'The guzheng-21 scene composer must return identified notes with inferred, unlocked techniques');
  }
  return wrapProject(P.setTrack(project, 0, { events: [...track.events, ...result.data] }, expectedRevision));
}

function toolRegistrar(server) {
  return (name, description, schema, run, readOnly = true) => server.registerTool(name, {
    description, inputSchema: schema, outputSchema: S.Output,
    annotations: { readOnlyHint: readOnly, destructiveHint: false, idempotentHint: readOnly, openWorldHint: !readOnly },
  }, async (args, ctx) => {
    try {
      if (args.project && (hasGuzheng(args.project) || args.project.tracks.some(hasGuzhengNote))) P.validateProject(args.project);
      const data = await run(args, ctx);
      return reply(data?.status || 'validated', data);
    }
    catch (error) { return { ...reply('error', { code: error.code || 'INVALID_ARGUMENT', message: error.message }), isError: true }; }
  });
}

function requireGuzhengScore(project) {
  if (project.kind !== 'music' || !project.tracks.every(track => track.instrument?.id === GUZHENG_21.id)) {
    P.fail('GUZHENG_NOT_ENABLED', 'The guzheng service requires a music score containing only guzheng-21 tracks');
  }
}

// The host owns caller resolution and transactions for guzhengWorks. Each operation receives the SDK context.
export function createGuzhengServer(adapters = {}) {
  const server = new McpServer({ name: 'guzheng-mcp', version: P.VERSION }, {
    capabilities: { tools: {} },
    instructions: 'Start with get_capabilities. Save workId. Use compose_music for notes and validate_project with readScore:true to recover the current project.',
  });
  const register = toolRegistrar(server);
  const works = adapters.guzhengWorks;
  const hasWorkMethod = name => typeof works?.[name] === 'function';
  const canRender = () => hasWorkMethod('current') && typeof adapters.renderGuzheng === 'function';
  const callWork = (name, input, ctx) => {
    if (input.project !== undefined) requireGuzhengScore(input.project);
    if (!hasWorkMethod(name)) P.fail('GUZHENG_WORKS_UNAVAILABLE', 'The guzheng work service is unavailable');
    return works[name](input, ctx);
  };
  const readWork = async (input, ctx) => {
    const work = await callWork('current', input, ctx);
    requireGuzhengScore(work.project);
    return work;
  };

  // Keep the shared Aurora schemas untouched. Only the dedicated tools advertise
  // opaque snapshots and a guzheng-specific description of optional patch values.
  const describeAs = (source, schema) => {
    const clone = source.clone(source.def);
    clone._zod.toJSONSchema = () => structuredClone(schema);
    return clone;
  };
  const project = describeAs(S.ProjectFull, { type: 'object', description: 'Unmodified project from create_project, compose_music, resize_project or validate_project.' });
  const create = S.GuzhengCreate.extend({ patch: S.Patch.extend({
    params: describeAs(S.PatchParams, { type: 'object', description: 'Optional synth parameters. Omit patch when writing guzheng.' }),
  }).optional() });
  const read = S.GuzhengWorkRead.extend({ project });
  const note = S.GuzhengSceneNotes.element.shape;
  const techniques = Object.fromEntries(Object.entries(note.guzheng.unwrap().shape)
    .map(([key, field]) => [key, field.unwrap().shape.value.nullable().optional()]));
  const edit = obj({ id: note.id, note: note.note.optional(), beat: note.beat.optional(),
    dur: note.dur.optional(), vel: note.vel.optional(), techniques: obj(techniques).optional(),
    notation: note.guzheng.describe('Initial score only. Preserve authored values and check unprotected inferred fingers against the solver.') });
  const noteSchema = z.toJSONSchema(edit);
  // Validate after merging with the stored note so errors can name the event
  // and duration-dependent bounds. The host verifies inferred fingers.
  const notes = z.array(describeAs(z.unknown(), noteSchema)).min(1).max(P.LIMITS.events);
  const compose = obj({ ...S.GuzhengWorkCompose.shape, project: project.optional(),
    notes: notes.optional(), restoreScore: z.literal(true).optional(),
    setExpandedArpeggios: S.ExpandedArpeggios.optional() })
    .refine(a => [a.notes, a.restoreScore, a.scene, a.performance].filter(x => x !== undefined).length === 1 &&
      (a.notes !== undefined || (a.project !== undefined && a.setExpandedArpeggios === undefined)) &&
      (!(a.notes || a.restoreScore) || a.expectedRevision !== undefined),
    'Choose notes, restoreScore, scene or performance. Supply expectedRevision for notes and restoreScore, and project except for notes.');
  const sameString = `A plucked string rings for ${RING_SECONDS} s, even after dur. If either of two notes on that string needs pressure (bend, vibrato or non-open pitch) during this time, set techniques.damp on the earlier note, e.g. {"offsetBeats":0.5,"hand":"left"}. Allow at least ${DAMP_SECONDS} s from damping to the next pluck or press, whichever comes first. A non-open pitch or bend starting at offset 0 needs pressure ${PREPRESS_SECONDS} s before the pluck. Measure offsetBeats from the earlier onset, within its dur. Convert seconds to beats with seconds × bpm / 60. If too close, space the notes out or change string.`;
  const sameStringExample = [
    { id: 'first', note: 62, beat: 0, dur: 0.6, vel: 0.7, techniques: { string: 11, damp: { offsetBeats: 0.5, hand: 'left' } } },
    { id: 'next', note: 62, beat: 2, dur: 1, vel: 0.7, techniques: { string: 11, bend: { points: [{ offsetBeats: 0.5, cents: 100 }] } } },
  ];
  const voicing = 'options.voicing: classic (default) uses recorded attacks and modeled decay. natural plays recorded tails with a fixed small hall, including background noise and occasional contact sounds. Allow tailSeconds 5–6 for natural.';
  const writing = {
    expandedArpeggios: 'With notes, setExpandedArpeggios replaces the whole list. Each {group,eventIds} names every member in order 0..n-1 with strictly increasing beats already spread. Omit to keep, [] to undo. Read expandedArpeggios with the work. Other groups still use order × 0.15 beats.',
    notation: 'On an empty work, use notes[].notation instead of techniques for {value,source,protected} fields. Inferred fingers must be unprotected and reproduced by the solver. Use techniques for later edits.',
    sameString, sameStringExample,
    create: { tool: 'create_project', arguments: { axes: { rhythm: { bpm: 60, bars: 8 } } } },
    write: { tool: 'compose_music', arguments: { workId: '<workId>', expectedRevision: 0,
      notes: [{ id: 'n1', note: 62, beat: 0, dur: 1, vel: 0.7, techniques: { string: 11, tremolo: { rateHz: 8 } } }] } },
    read: { tool: 'validate_project', arguments: { workId: '<workId>', readScore: true } },
    validate: 'validate_project and render_audio take {workId,project,options:{sampleRate,bitDepth,tailSeconds,voicing}}. Use the latest unchanged project. Fetch get_render_result with {id}, then GET downloadUrl with the same Authorization header.',
    legacy: 'GUZHENG_ORIGINAL_REQUIRED: older works stored only a digest. Call compose_music with workId, restoreScore:true, expectedRevision and the exact original project once. Without it recovery is impossible.',
    edit: 'Use project.revision as expectedRevision. New id requires note (MIDI integer), beat (zero-based), dur (beats), vel. beat + dur must fit project.lengthBeats. Existing id updates only supplied fields. null removes a technique. One atomic revision per batch. Read project.tracks[0].events, type on, guzheng entries {value,source:user,protected:true}.',
    stringsHighToLow: GUZHENG_21_TUNING,
    units: 'beat, dur and offsetBeats use quarter notes. vel is velocity 0.01..1. string is 1-based. hand plucks. damp stops the string. pluck:none is silent. voice labels melody/accompaniment. Use bend for 按滑, vibrato for 揉弦, tremolo for 搖指, glissando for 刮奏, arpeggio for 琶音 and harmonic for 泛音.',
    limits: 'Batch 1..8192 distinct ids. Up to 8192 total events. Rejected notes leave the score unchanged. A write costs one request, no render. Quotas reset at UTC midnight. Include tailSeconds (default 2, loop 0) in renderLimits. Stereo PCM 16 or 24 bit.',
    pitch: 'Strings 1..21. Ordinary MIDI 38..89. Press with left hand, pluck with right. Include string for bends and vibrato. Relative to open string, note plus bend cents ± vibrato depth must stay within 0..300 cents. All offsetBeats within 0..dur. Bend offsets strictly increase. Harmonic note = round(open MIDI + 12 log2(partial)), no bend or vibrato.',
    gestures: 'Glissando ascending goes to a smaller string number, descending to a larger one. Allow >=18 ms per string including endpoints. No tremolo or harmonic with glissando. Arpeggio: use the same beat and group, distinct order from 0. Delay = order × ' + ARPEGGIO_STEP + ' beats. Leave room for dur after delay.',
    voiceBudgets: 'compose_music notes are saved even if voiceBudgets warns about total voice frames at 24000 or 48000 Hz with a 2 s tail. Check validate_project.data.voiceBudget for your exact options. Add techniques.damp, reduce accompaniment or lower sampleRate if over budget.',
    noteSchema,
  };
  register('get_capabilities', 'Inspect writing examples, noteSchema, technique ranges, tuning, buyer quotas and render limits including tail. ' + voicing, obj({}), () => ({
    ...(hasWorkMethod('writeNotes') ? { writing } : {}),
    ...(adapters.buyerLimits ? { buyerLimits: adapters.buyerLimits } : {}),
    version: P.VERSION, axes: P.AXES, limits: P.LIMITS,
    render: canRender() ? adapters.renderMode || 'host' : 'unavailable',
    // A host that renders within tighter bounds than the project limits says so here.
    ...(adapters.renderLimits ? { renderLimits: adapters.renderLimits } : {}),
    guzheng: {
      instrument: GUZHENG_21,
      works: Object.fromEntries(['create', 'compose', 'arrange', 'resize', 'current'].map(name => [name, hasWorkMethod(name)])),
      render: canRender(), voicing,
    },
  }));
  register('create_project', 'Create an empty guzheng-21 work and return its workId and score.', create,
    (input, ctx) => callWork('create', { project: P.createProject({ ...input, instrument: GUZHENG_21 }) }, ctx), false);
  register('resize_project', 'Set the length in beats of the current guzheng work.', S.GuzhengWorkResize.extend({ project }),
    (input, ctx) => callWork('resize', input, ctx), false);
  function composeWork({ scene, performance, notes, restoreScore, ...work }, ctx) {
    if (notes) return callWork('writeNotes', { ...work, notes }, ctx);
    if (restoreScore) return callWork('restoreScore', work, ctx);
    if (!performance) return callWork('compose', { ...work, scene }, ctx);
    const { scope, intent } = performance;
    if (intent?.kind === 'note') {
      if (scope.trackIndex !== intent.trackIndex || scope.eventId !== intent.eventId) {
        P.fail('INVALID_ARGUMENT', 'Note intent must match the scoped track and event');
      }
      const track = P.track(work.project, scope.trackIndex);
      if (!track.events.some(event => event.type === 'on' && event.id === scope.eventId)) {
        P.fail('NOT_FOUND', 'Guzheng event not found on the selected track');
      }
    }
    return callWork('arrange', { ...work, scope, intent }, ctx);
  }
  // Keep data identical to readScore for strict tools that consume it.
  // The preview belongs to the reply, never to the stored project.
  server.registerTool('compose_music', {
    description: 'Write or patch notes by id with workId and expectedRevision. Check voiceBudgets even after a successful write. See get_capabilities.writing for technique constraints and legacy restoreScore. Alternatively send project with scene or performance. For note intent repeat trackIndex and eventId in scope and intent. ' +
      sameString + ' Example notes: ' + JSON.stringify(sameStringExample),
    inputSchema: compose,
    outputSchema: S.Output.extend({ voiceBudgets: z.array(z.record(z.string(), z.unknown())).optional() }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (args, ctx) => {
    let data;
    try {
      if (args.project) P.validateProject(args.project);
      data = await composeWork(args, ctx);
    } catch (error) {
      return { ...reply('error', { code: error.code || 'INVALID_ARGUMENT', message: error.message }), isError: true };
    }
    if (!args.notes) return reply(data.status || 'validated', data);
    let voiceBudgets;
    try {
      const playback = buyerPlayback(data.project, data.expandedArpeggios);
      voiceBudgets = [24000, 48000].map(sampleRate =>
        buyerVoiceBudget(playback, renderPlan(playback, { sampleRate })));
    } catch (error) {
      // An unavailable preview (e.g. music plus tail > 180 s) must not
      // turn an already stored edit into a failed write or invite retries.
      voiceBudgets = [{ fits: false, code: error.code || 'PREVIEW_UNAVAILABLE', message: 'Saved. Validate with the intended render options.' }];
    }
    const status = voiceBudgets.every(b => b.fits) ? 'validated' : 'saved-with-warning';
    const structuredContent = { status, data, voiceBudgets };
    return { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent };
  });
  register('validate_project', 'Read the current score with {workId,readScore:true}. For solver conflicts and render limits including tail, send {workId,project,options}.', read.extend({
    project: project.optional(), readScore: z.literal(true).optional(),
  }).refine(a => a.readScore ? !a.project && !a.options : !!a.project, 'Supply project or readScore:true without options.'),
    async ({ options, readScore, ...input }, ctx) => {
      if (readScore) return callWork('readScore', input, ctx);
      const work = await readWork(input, ctx);
      if (adapters.validateGuzheng) return { ...work, ...adapters.validateGuzheng(work.project, options, work.expandedArpeggios) };
      return { ...work, plan: renderPlan(work.project, options) };
    });
  register('render_audio', 'Render stereo WAV. Check get_capabilities.renderLimits including tail and buyerLimits for daily quota and retention. Download with the same key. ' + voicing, read,
    async ({ options, ...input }, ctx) => {
      const { project, expandedArpeggios } = await readWork(input, ctx);
      renderPlan(project, options);
      if (typeof adapters.renderGuzheng !== 'function') P.fail('GUZHENG_RENDER_UNAVAILABLE', 'This host has no guzheng-21 renderer');
      return adapters.renderGuzheng(project, options ?? {}, ctx, expandedArpeggios);
    }, false);
  register('get_render_result', 'Get the status of a guzheng render job.', obj({ id: z.string().min(1).max(100) }),
    ({ id }) => adapters.result ? adapters.result(id) : { status: 'unavailable' });
  return server;
}

// Host adapters may provide sync planGuzheng(plan, intent?) and composeGuzhengScene({ scene, project }, ctx)
// and renderGuzheng(project, options, ctx). Private sample providers live in the render worker.
// Optional synchronous verifyInferred({ project, revision, trackIndex, eventId, field, beat, dur,
// note, vel, value, source, protected }, ctx) must return true only for a matching trusted record
// scoped to the current work and caller. The frozen project snapshot is client input, not evidence.
export function createServer(adapters = {}) {
  const server = new McpServer({ name: 'aurora-mcp', version: P.VERSION }, { capabilities: { tools: {}, resources: {}, prompts: {} }, instructions: 'Compose music, sound and SFX with five Beethoven-inspired axes. Projects are client-owned immutable values: retain the returned project, pass it to the next tool, and save snapshots for undo/redo. No historical attribution is implied. First inspect get_capabilities and catalog. Rendered WAV is artifact-ready only after successful rendering; queued browser jobs need the user to open their render URL. No universal aesthetic or client compatibility guarantee.' });
  const register = toolRegistrar(server);
  const capabilities = () => ({ version: P.VERSION, protocol: ['2026-07-28', '2025-11-25', '2025-06-18'], axes: P.AXES, limits: P.LIMITS,
    render: adapters.renderMode || 'unavailable', renderLimits: adapters.renderLimits || P.LIMITS, browserControl: !!adapters.browserCommand,
    timbreInspection: adapters.timbreInspection || 'static',
    guzheng: { instrument: GUZHENG_21, performance: typeof adapters.planGuzheng === 'function',
      sceneComposition: typeof adapters.composeGuzhengScene === 'function', render: typeof adapters.renderGuzheng === 'function' },
    output: ['stereo PCM WAV 16/24-bit', 'versioned project JSON', 'synth preset JSON', 'metrics JSON'],
    usage: 'Standard MCP clients only. Public tools hold no user library or private browser state; manage_library returns a client-owned library value. Client-owned project snapshots support undo/redo. Project JSON preserves automation and seed.' });
  const morphB = a => {
    if ([a.preset, a.patch, a.random].filter(Boolean).length !== 1) P.fail('INVALID_ARGUMENT', 'Supply exactly one of preset, patch or random');
    if (a.random) { const name = C.randomPreset(a.seed ?? a.project.seed, [P.track(a.project, a.index).patch.name]); return { preset: name, name }; }
    return a.patch ? { patch: a.patch, name: a.patch.name || 'patch' } : { preset: a.preset, name: P.patchFromPreset(a.preset).name };
  };
  register('get_capabilities', 'Inspect actual rendering mode, limits and five creative axes before using tools.', obj({}), capabilities);
  register('get_catalog', 'List all factory presets, categories, demo songs, tours, moods, phrases, Jam styles and SFX recipes; details add preset tags, phrase metadata, mood examples, chords, scale notes and Jam style defaults.', obj({}), () => ({ ...C.catalog(), details: L.catalogDetails() }));
  register('get_parameter_schema', `Get all ${P.parameterSchema().length} native-unit parameter definitions, ranges, enums, globals and modulation destinations.`, obj({}), () => ({ parameters: P.parameterSchema() }));
  register('get_preset', 'Get an editable factory synth patch with macro definitions, or a user preset from a client-owned library.', obj({ name: z.string(), library: S.Library.optional() }), a => ({ patch: a.library ? L.userPatch(a.library, a.name) : P.patchFromPreset(a.name) }));
  register('create_project', 'Create a versioned music/sound/SFX project from five creative axes and optional custom patch or guzheng-21 instrument. Then compose_music or set_track to add notes.', S.Create, a => wrapProject(P.createProject(a)));
  register('compose_music', 'Develop the explicit motif through repetition, transposition, inversion, augmentation or fragmentation. For guzheng-21, set performance.scope for score, section or note arrangements (omit scope for the whole score). Optionally set performance.intent for tremolo pluck strength or explicit note techniques, or supply a scene to compose original notes on an empty first track.', S.Compose, (a, ctx) => composeMusic(a, adapters, ctx));
  register('design_sound_effect', 'Create impact, whoosh, riser, downer, ambience, UI tone, alarm, footstep or laser with editable notes and filter/pitch automation.', obj({ type: z.enum(C.SFX_TYPES), seconds: z.number().min(0.1).max(30).optional(), title: z.string().max(100).optional(), seed: z.number().int().min(1).max(4294967295).optional(), axes: S.Axes.optional() }), a => wrapProject(C.designSfx(a)));
  register('update_axes', 'Update selected creative axes. Recompose to apply motive/rhythm/harmony/expression to notes; use apply_timbre to map sound controls. Tempo is synchronized; bars change length only when explicitly supplied.', obj({ project: S.Project, axes: S.Axes, expectedRevision: z.number().int().optional() }), a => wrapProject(P.edited(a.project, p => { p.axes = P.axesWithDefaults(Object.fromEntries(Object.keys(P.AXES).map(k => [k, { ...p.axes[k], ...a.axes[k] }]))); if(a.axes.rhythm?.bpm!==undefined)p.globals['global.bpm']=p.axes.rhythm.bpm;if(a.axes.rhythm?.bars!==undefined)p.lengthBeats=p.axes.rhythm.bars*4; }, a.expectedRevision)));
  register('apply_timbre', 'Apply current brightness, attack, release, space and width to a track without replacing its engine or macro definitions.', obj({ project: S.Project, index: S.Index }), a => { const t = a.project.axes.timbre; return wrapProject(P.setParameters(a.project, { 'filter.cutoff': 120 * (16000 / 120) ** t.brightness, 'aenv.a': t.attack, 'aenv.r': t.release, 'reverb.on': t.space > 0, 'reverb.mix': t.space * 0.5, 'voice.spread': t.width }, a.index)); });
  register('set_parameters', 'Batch edit any native synth parameter, including all engines, envelopes, eight modulation routes, chord/arp, scale, tempo and FX. Global values are stored separately.', obj({ project: S.Project, values: S.Params, index: S.Index, expectedRevision: z.number().int().optional() }), a => wrapProject(P.setParameters(a.project, a.values, a.index, a.expectedRevision)));
  register('set_macros', 'Set four macro knob values. Macro mappings are edited through set_track.patch.', obj({ project: S.Project, values: z.array(z.number().min(0).max(1)).length(4), index: S.Index }), a => wrapProject(P.setParameters(a.project, Object.fromEntries(a.values.map((v, i) => ['macro' + (i + 1), v])), a.index)));
  register('set_track', 'Edit a track patch, notes, automation, gain, pan or mute. Set instrument to guzheng-21 to opt in. If events are supplied they replace the track events; give each guzheng note a unique ID and mark authored techniques with source user or score and the intended protected flag.', obj({ project: S.Project, index: S.Index, changes: S.Track.partial().strict(), expectedRevision: z.number().int().optional() }), a => wrapProject(setMcpTrack(a)));
  register('add_track', 'Add a synth/percussion/texture or explicit guzheng-21 track to the multi-part composition, up to eight tracks.', obj({ project: S.Project, track: S.Track }), a => {
    if (a.track.instrument) validateAuthoredGuzhengEvents(a.track.events);
    return wrapProject(P.addTrack(a.project, a.track));
  });
  register('remove_track', 'Remove one track from the returned copy; input project stays available for undo.', obj({ project: S.Project, index: S.Index }), a => wrapProject(P.edited(a.project, p => { P.track(p, a.index); p.tracks.splice(a.index, 1); })));
  register('resize_project', 'Explicitly set total beats; refuses notes beyond the new endpoint instead of silently truncating them.', obj({ project: S.Project, lengthBeats: z.number().min(0.05).max(720) }), a => wrapProject(P.edited(a.project, p => { p.lengthBeats = a.lengthBeats; })));
  register('apply_mood', 'Use all website magic moods or its Chinese/English mood parser, e.g. 更暗、再寬一點.', obj({ project: S.Project, moods: z.union([z.string().max(300), z.array(z.string()).min(1).max(8)]), amount: z.number().min(0.05).max(1).default(0.6), index: S.Index }), a => { const next = C.moodProject(a.project, a.moods, a.amount, a.index), before = P.track(a.project, a.index).patch.params, after = P.track(next, a.index).patch.params;
    return { project: next, changes: L.describePatchChanges(before, Object.fromEntries(Object.entries(after).filter(([id, v]) => before[id] !== v))) }; });
  register('morph_patch', 'Blend with any factory preset, a supplied patch B (user preset, another track) or a seeded website 🎲 random B, using the same normalized and macro-aware Morph math as the website.', obj({ project: S.Project, preset: z.string().optional(), patch: S.Patch.optional(), random: z.boolean().optional(), seed: z.number().int().min(1).max(4294967295).optional(), position: z.number().min(0).max(1), index: S.Index }), a => {
    const b = morphB(a); return { project: C.morphProject(a.project, b.patch || b.preset, a.position, a.index), b: b.name }; });
  register('auto_morph', 'Website auto-morph: sweep A ⇄ B with the website cosine motion over a 3-40 s period, written as replayable automation (effective macro-baked blend plus the engine duck around oscillator/physical-model switches). B is a factory preset, a patch or a seeded random preset.', obj({ project: S.Project, preset: z.string().optional(), patch: S.Patch.optional(), random: z.boolean().optional(), seed: z.number().int().min(1).max(4294967295).optional(), period: z.number().min(3).max(40).default(12), startBeat: z.number().min(0).max(720).optional(), endBeat: z.number().min(0).max(720).optional(), steps: z.number().int().min(4).max(128).default(24), start: z.number().min(0).max(1).default(0), index: S.Index }), a => {
    const b = morphB(a); return { project: C.autoMorphProject(a.project, b.patch || P.patchFromPreset(b.preset), a), b: b.name }; }, true);
  register('freeze_sound', 'Website ❄ Freeze / Keep: bake what the engine holds at a beat (parameter, macro and ramp automation such as evolve_sound or auto_morph) into the track patch; clear removes the automation so the frozen sound stays.', obj({ project: S.Project, beat: z.number().min(0).max(720), clear: z.boolean().default(true), index: S.Index }), a => wrapProject(C.freezeProject(a.project, a)));
  register('theater_program', 'Website theater mode: the playing order (all presets, one category or all demo songs; seeded shuffle) and per-item dwell from whole demo-phrase passes. medley returns a renderable project of the next presets (up to 8 within 180 s) with demo phrases, macro rides and the output dip between presets.', obj({ source: z.string().max(20).default('all'), secs: z.number().min(20).max(30).default(24), shuffle: z.boolean().default(false), seed: z.number().int().min(1).max(4294967295).optional(), medley: z.boolean().default(false), from: z.number().int().min(0).max(199).default(0), count: z.number().int().min(1).max(8).optional(), bpm: z.number().min(40).max(240).default(120) }), a => {
    const o = { source: a.source, secs: a.secs, shuffle: a.shuffle, seed: a.seed ?? 42 };
    return a.medley ? C.theaterMedley(o, { from: a.from, count: a.count, bpm: a.bpm }) : C.theaterProgram(o); });
  register('mutate_patch', 'Seeded subtle mutation or full random patch using the website sound-design generator; random category: "track" keeps the track category, "any" lets the generator choose (website with no browser filter), or a recipe id.', obj({ project: S.Project, amount: z.number().min(0).max(1).optional(), seed: z.number().int().min(1).max(4294967295).optional(), random: z.boolean().optional(), category: z.enum(['track', 'any', ...C.RANDOM_CATEGORIES]).optional(), index: S.Index }), a => wrapProject(C.mutateProject(a.project, a)));
  register('evolve_sound', 'Generate explicit automation drift; returning a project makes the evolution renderable and reproducible. algorithm "website" uses the website auto-evolve (curated macro/timbre/space targets, smooth drift noise, intensity and speed); "sine" keeps the original four-parameter drift.', obj({ project: S.Project, algorithm: z.enum(['sine', 'website']).default('sine'), amount: z.number().min(0).max(0.5).optional(), intensity: z.number().min(0).max(1).optional(), speed: z.number().min(0).max(1).optional(), groups: z.object({ macros: z.boolean(), timbre: z.boolean(), space: z.boolean() }).strict().optional(), steps: z.number().int().min(2).max(512).optional(), index: S.Index }), a => {
    if (a.algorithm === 'website') return wrapProject(C.evolveWebsiteProject(a.project, a));
    if (a.steps > 128) P.fail('INVALID_ARGUMENT', 'steps: sine drift supports 2..128'); return wrapProject(C.evolveProject(a.project, a)); });
  register('generate_jam', 'Generate a multi-part musical arrangement using any of the seven website Jam styles with the Jam panel options: variation (next endless-mode pass), lead preset and role, drums on/off, pad/bass/extra backing presets (null mutes one). Returns the website music-theory check.', obj({ title: z.string().max(100).optional(), style: z.enum(C.catalog().styles).optional(), seed: z.number().int().min(1).max(4294967295).optional(), axes: S.Axes.optional(), variation: z.number().int().min(0).max(9999).optional(), leadPreset: z.string().max(100).optional(), leadRole: z.string().max(20).optional(), drums: z.boolean().optional(), backing: z.object({ pad: z.string().max(100).nullable().optional(), bass: z.string().max(100).nullable().optional(), extra: z.string().max(100).nullable().optional() }).strict().optional() }), a => C.jamReport(a));
  register('load_demo_song', 'Load any of the six complete website demo songs as editable tracks, or explicitly choose an excerpt length in beats.', obj({ id: z.string(), excerptBeats: z.number().min(0.05).max(720).optional() }), a => wrapProject(C.loadSong(a.id, a.excerptBeats)));
  register('load_tour', 'Recreate one of six sound-design tours as its final patch or complete sampled parameter timeline.', obj({ id: z.string(), mode: z.enum(['final', 'timeline']).default('final') }), a => wrapProject(C.loadTour(a.id, a.mode)));
  register('apply_phrase', 'Load any website preset audition phrase into a track. phrase "auto" picks the website ▶ demo phrase for the patch; macroRides adds the demo macro-knob ramps (preset demoMacros or the automatic ride).', obj({ project: S.Project, phrase: z.string().default('auto'), index: S.Index, macroRides: z.boolean().default(false) }), a => wrapProject(C.applyPhrase(a.project, a.phrase, a.index, { macroRides: a.macroRides })));
  register('validate_project', 'Validate the project and planned memory/output budget without consuming a rendering job.', obj({ project: S.Project, options: S.RenderOptions.optional() }), a => ({ project: P.validateProject(a.project), plan: renderPlan(a.project, a.options) }));
  register('render_audio', 'Render a validated composition to downloadable WAV plus metrics. Inspect rendering mode and guzheng availability first: local Node renders directly; cloud browser mode queues a user-operated browser render. A hand-written project needs the complete axes and globals returned by create_project.', obj({ project: S.ProjectFull, options: S.RenderOptions.optional() }), async (a, ctx) => {
    renderPlan(a.project, a.options);
    if (hasGuzheng(a.project)) {
      if (typeof adapters.renderGuzheng !== 'function') P.fail('GUZHENG_RENDER_UNAVAILABLE', 'This host has no guzheng-21 renderer; use a host with guzheng.render enabled');
      return adapters.renderGuzheng(a.project, a.options || {}, ctx);
    }
    if (!adapters.render) P.fail('RENDER_UNAVAILABLE', 'No renderer configured');
    return adapters.render(a.project, a.options || {}, ctx);
  }, false);
  register('get_render_result', 'Get the current render job state and download locations. Node computes audio metrics; cloud metrics are browser-reported, with verified WAV header and received-byte SHA-256.', obj({ id: z.string().min(1).max(100) }), a => adapters.result ? adapters.result(a.id) : { status: 'unavailable' });
  register('export_project', 'Get complete project and selected-track preset JSON for reuse, saving, website import and client-side undo/redo.', obj({ project: S.Project, index: S.Index }), a => { P.validateProject(a.project); return { project: a.project, preset: P.track(a.project, a.index).patch, license: 'Synth engine MIT, copyright 2026 pixbvr; generated work rights depend on supplied material. Keep engine attribution with redistributed engine code.' }; });
  register('search_presets', 'Search factory and user presets like the website browser: category chip (all/fav/user/category), tag and multi-word query over name, description, tags and category; returns chip counts and tags.', obj({ query: z.string().max(200).optional(), category: z.string().max(40).optional(), tag: z.string().max(60).optional(), library: S.Library.optional(), limit: z.number().int().min(1).max(200).optional() }), a => L.searchPresets(a));
  register('step_preset', 'Previous or next preset inside the current browser filter, wrapping like the website ◀ ▶ buttons.', obj({ name: z.string().max(100), direction: z.union([z.literal(1), z.literal(-1)]).default(1), query: z.string().max(200).optional(), category: z.string().max(40).optional(), tag: z.string().max(60).optional(), library: S.Library.optional() }), a => L.stepPreset(a));
  register('import_preset', 'Validate website preset JSON (one preset, an array, or {presets}) with the website importer: unknown params dropped, values clamped, macros normalised. Optionally load the first preset into a project track.', obj({ data: S.PresetFile, project: S.Project.optional(), index: S.Index }), a => { const r = L.importPresets(a.data); return { ...r, ...(a.project ? { project: P.setTrack(a.project, a.index, { patch: r.presets[0].patch }) } : {}) }; });
  register('export_preset', 'Export a track patch as website preset JSON (format aurora-preset v1, non-default params, four macros, tags, description, demo phrase) for the website Import button.', obj({ project: S.Project, index: S.Index, tags: z.array(z.string().max(40)).max(12).optional(), description: z.string().max(300).optional(), demo: z.string().max(40).nullable().optional() }), a => ({ preset: L.exportPreset(P.track(a.project, a.index).patch, a) }));
  register('manage_library', 'Client-owned user preset library and favourites (website My presets / ★): list, save a patch or preset JSON (auto-renames duplicates unless overwrite), delete, toggle_favourite. Returns the new library; the server stores nothing.', obj({ library: S.Library.optional(), action: z.enum(['list', 'save', 'delete', 'toggle_favourite']), patch: S.Patch.optional(), preset: S.PresetFile.optional(), name: z.string().max(100).optional(), key: z.string().max(120).optional(), overwrite: z.boolean().optional() }), a => L.manageLibrary(a));
  register('get_parameter_help', 'Editor tooltips: labels, group, unit, range, default, bilingual explanation and formatted value per parameter; filter by ids or group, optionally formatted against a track patch.', obj({ ids: z.array(z.string().max(40)).min(1).max(P.parameterSchema().length).optional(), group: z.string().max(20).optional(), project: S.Project.optional(), index: S.Index }), a => L.parameterHelp({ ids: a.ids, group: a.group, values: a.project ? { ...P.track(a.project, a.index).patch.params, ...a.project.globals } : {} }));
  register('compare_patches', 'A/B compare two patches (factory preset names, user patches or project tracks): every changed parameter with formatted values, the website ranked change summary and macro differences.', obj({ a: z.union([z.string().max(100), S.Patch]), b: z.union([z.string().max(100), S.Patch]) }), a => L.comparePatches(typeof a.a === 'string' ? P.patchFromPreset(a.a) : a.a, typeof a.b === 'string' ? P.patchFromPreset(a.b) : a.b));
  register('get_song_info', 'Demo-song structure from the website songs view: sections with beats and seconds, parts with presets, roles, gain and pan, key and scale.', obj({ id: z.string().max(60) }), a => L.songInfo(a.id));
  register('get_tour_info', 'Sound-tour lesson text: every step with beat, seconds, bilingual caption, focused control and the parameter/macro changes it makes.', obj({ id: z.string().max(60) }), a => L.tourInfo(a.id));
  register('design_timbre', 'Design a 3-layer pop-ready timbre from 28 curated archetypes, 13 styles, and 7 qualitative sliders (warmth, air, punch, width, vintage, motion, space) with calibrated macros; writes onto an existing track or creates a playable audition project.', S.DesignTimbre, a => TE.designTimbre(a));
  register('layer_timbre', 'Add a semantic synth layer (air_shimmer, sub_anchor, attack_transient, velvet_pad, fm_bell_top, vocal_breath, analog_body, octave_sparkle) into an unused engine slot with automatic loudness compensation.', S.LayerTimbre, a => TE.layerTimbre(a));
  register('polish_timbre', 'Apply mix-engineer finishing (pop_gloss, warm_analog, intimate_ballad, club_punch, ethereal_wide): HPF cleanup, eq.bassmono phase lock, 2.5-5 kHz harshness trim, eq.air sheen, compression and loudness calibration.', S.PolishTimbre, (a, ctx) => TE.polishTimbre(a, adapters.calibrateTimbre ? (patch, opts) => adapters.calibrateTimbre(patch, opts, ctx) : undefined));
  register('inspect_timbre', 'Inspect synth timbre, mix hazards, spectral bands, LUFS/true peak and macro safety (acoustic on Node, static on Cloudflare Worker). Track event measurement is unavailable for guzheng-21. With useTrackEvents=false, inspect the stored synth patch.', S.InspectTimbre, async (a, ctx) => {
    const hasProject = a.project !== undefined, hasPatch = a.patch !== undefined;
    if (hasProject === hasPatch) P.fail('INVALID_ARGUMENT', 'Provide exactly one of project or patch');
    let targetPatch, events = null, globals = null, trackGain = 0, inferredRole;
    if (hasProject) {
      P.validateProject(a.project);
      const tr = P.track(a.project, a.index);
      if (a.useTrackEvents && tr.instrument?.id === GUZHENG_21.id) {
        P.fail('GUZHENG_TIMBRE_INSPECTION_UNAVAILABLE', 'Acoustic inspection of guzheng-21 track events requires a dedicated measurement backend. Set useTrackEvents=false to inspect the stored synth patch.');
      }
      targetPatch = tr.patch;
      events = tr.events;
      globals = a.project.globals;
      trackGain = tr.gain;
      inferredRole = targetPatch.category || tr.role;
    } else {
      targetPatch = a.patch;
      inferredRole = targetPatch.category;
    }
    const role = a.role || inferredRole;
    if (adapters.inspectTimbre) {
      return adapters.inspectTimbre(targetPatch, { role, phrase: a.phrase, sampleRate: a.sampleRate, events, globals, trackGain, useTrackEvents: a.useTrackEvents, checkMacros: a.checkMacros, seed: a.seed }, ctx);
    }
    return inspectTimbreStatic(targetPatch, { role });
  });
  if (adapters.browserCommand) register('browser_command', 'Operate an explicitly enabled browser studio room: apply_project, play_project or stop. Reports queued/applied states separately; audio playback needs a user gesture.', obj({ room: z.string().max(100), requestId: z.string().min(1).max(100), action: z.enum(['apply_project', 'play_project', 'stop']), project: S.Project.optional() }), a => adapters.browserCommand(a), false);
  for (const [name, uri, data] of [['creative-axes', 'aurora://axes', P.AXES], ['catalog', 'aurora://catalog', C.catalog()], ['parameters', 'aurora://parameters', P.parameterSchema()], ['capabilities', 'aurora://capabilities', capabilities()]]) {
    server.registerResource(name, uri, { mimeType: 'application/json', description: name }, async u => ({ contents: [{ uri: u.href, mimeType: 'application/json', text: JSON.stringify(data) }] }));
  }
  if (adapters.readArtifact) adapters.registerResources?.(server);
  server.registerPrompt('scene_sound', { description: 'Translate a scene into five creative axes, then create, revise and export music or sound effects.', argsSchema: obj({ scene: z.string().min(1).max(500), duration: z.string().optional() }) }, async a => ({ messages: [{ role: 'user', content: { type: 'text', text: 'Create a reusable sound for: ' + a.scene + '. Desired duration: ' + (a.duration || 'choose a bounded duration') + '. Inspect capabilities and catalog. Specify motive/development, rhythm/tension, harmony/pitch (atonal where appropriate), dynamics/expression, timbre/space. Use compose_music, generate_jam or design_sound_effect, then edit native parameters and automation. Validate and render. Report real artifact state, metrics and tail warnings. Retain project JSON and explain any user gesture needed.' } }] }));
  server.registerPrompt('pop_timbre', { description: 'Design, layer, inspect and mix-polish a pop-ready synth timbre.', argsSchema: obj({ description: z.string().min(1).max(500), style: z.enum(TE.TIMBRE_STYLE_IDS).optional(), role: z.enum(TE.TIMBRE_ROLES).optional() }) }, async a => ({ messages: [{ role: 'user', content: { type: 'text', text: 'Design a pop-ready synth timbre for: ' + a.description + (a.style ? '. Target style: ' + a.style : '') + (a.role ? '. Target role: ' + a.role : '') + '. First call get_capabilities (check timbreInspection acoustic vs static) and get_catalog (inspect timbreArchetypes, timbreStyles, timbreLayers, polishTargets). Call design_timbre to create the 3-layer base timbre, optionally add depth with layer_timbre, audit with inspect_timbre (paying attention to LUFS, true peak, harshness, air sheen and macroSafety), refine with polish_timbre / apply_mood / set_parameters, and finish with validate_project and render_audio.' } }] }));
  return server;
}
