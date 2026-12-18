import { z } from 'zod';
import { PARAMS, SCALES } from '../src/dsp/params.js';
import { AXES } from '../src/creation/project.js';
import {
  GUZHENG_21, GUZHENG_21_TUNING, GUZHENG_DIRECTIONS, GUZHENG_FIELD_SOURCES, GUZHENG_FINGERS,
  GUZHENG_HANDS, GUZHENG_PLUCKS, GUZHENG_VOICES,
} from '../src/creation/guzheng/contract/score.js';
import {
  TIMBRE_ARCHETYPE_IDS,
  TIMBRE_STYLE_IDS,
  TIMBRE_ROLES,
  TIMBRE_LAYER_IDS,
  POLISH_TARGET_IDS,
} from '../src/creation/timbre-engine.js';
const n = (min, max) => z.number().min(min).max(max);
const i = (min, max) => n(min, max).int();
const param = p => p.type === 'bool' ? z.boolean() : p.type === 'enum' ? z.enum(p.options) : p.type === 'int' ? i(p.min, p.max) : n(p.min, p.max);
// tools/list is loaded into the client's context, so schemas reused by dozens of tools advertise a short form. Validation stays full.
const advertise = (schema, json) => { schema._zod.toJSONSchema = () => ({ ...json }); return schema; };
const paramsJson = { type: 'object', additionalProperties: { type: ['boolean', 'number', 'string'] }, description: 'Native parameter id -> value, e.g. {"filter.cutoff":1200}. Ids and ranges: get_parameter_help.' };
export const Params = advertise(z.object(Object.fromEntries(PARAMS.map(p => [p.id, param(p).optional()]))).strict(), paramsJson);
export const PatchParams = advertise(z.object(Object.fromEntries(PARAMS.filter(p => p.scope !== 'global').map(p => [p.id, param(p).optional()]))).strict(), paramsJson);
export const GlobalParams = z.object(Object.fromEntries(PARAMS.filter(p => p.scope === 'global').map(p => [p.id, param(p).optional()]))).strict();
const Macro = z.object({ name: z.string().min(1).max(100), targets: z.array(z.object({ id: z.string(), amount: n(-1, 1) }).strict()).max(64) }).strict();
export const Patch = z.object({ name: z.string().max(100).optional(), category: z.string().max(100).nullable().optional(), params: PatchParams, macros: z.array(Macro).max(4) }).strict();
const axisShapes = {
  motive: z.object({ intervals: z.array(i(-24, 24)).min(1).max(32).optional(), durations: z.array(n(0.0625, 8)).min(1).max(32).optional(), development: z.enum(['repeat', 'transpose', 'invert', 'augment', 'fragment']).optional(), transpose: i(-12, 12).optional() }).strict(),
  rhythm: z.object({ bpm: n(40, 240).optional(), bars: i(1, 16).optional(), density: n(0, 1).optional(), rest: n(0, 1).optional(), swing: n(0, 0.6).optional(), tension: n(0, 1).optional() }).strict(),
  harmony: z.object({ root: i(0, 11).optional(), scale: z.enum(Object.keys(SCALES).filter(k => k !== 'off')).optional(), octave: i(1, 7).optional(), progression: z.array(i(0, 6)).min(1).max(16).optional(), atonal: z.boolean().optional() }).strict(),
  expression: z.object({ start: n(0, 1).optional(), end: n(0, 1).optional(), articulation: n(0.05, 1).optional(), humanize: n(0, 1).optional() }).strict(),
  timbre: z.object({ preset: z.string().min(1).max(100).optional(), brightness: n(0, 1).optional(), attack: n(0.001, 5).optional(), release: n(0.01, 8).optional(), space: n(0, 1).optional(), width: n(0, 1).optional() }).strict(),
};
export const Axes = z.object(Object.fromEntries(Object.entries(axisShapes).map(([k, v]) => [k, v.optional()]))).strict();
const beat = n(0, 720), value = z.union([z.boolean(), z.number(), z.string()]);
const GuzhengId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const GuzhengInstrument = z.object({
  id: z.literal(GUZHENG_21.id), version: z.literal(GUZHENG_21.version), tuning: z.literal(GUZHENG_21.tuning),
}).strict();
const stringNumber = i(1, GUZHENG_21_TUNING.length);
const hand = z.enum(GUZHENG_HANDS), finger = z.enum(GUZHENG_FINGERS);
const harmonic = z.object({ partial: i(2, 8) }).strict();
const technique = value => z.object({
  value, source: z.enum(GUZHENG_FIELD_SOURCES), protected: z.boolean(),
}).strict().optional();
const GuzhengFields = z.object({
  string: technique(stringNumber),
  hand: technique(hand),
  rightFinger: technique(finger),
  leftFinger: technique(finger),
  pluck: technique(z.enum(GUZHENG_PLUCKS)),
  damp: technique(z.object({ offsetBeats: beat, hand, finger: finger.optional() }).strict()),
  bend: technique(z.object({
    points: z.array(z.object({ offsetBeats: beat, cents: n(-300, 300) }).strict()).min(1).max(32),
  }).strict()),
  vibrato: technique(z.object({ offsetBeats: beat, depthCents: n(0, 200), rateHz: n(0.1, 16) }).strict()),
  tremolo: technique(z.object({ rateHz: n(1, 24) }).strict()),
  glissando: technique(z.object({ direction: z.enum(GUZHENG_DIRECTIONS), toString: stringNumber }).strict()),
  harmonic: technique(harmonic),
  arpeggio: technique(z.object({ group: GuzhengId, order: i(0, 127) }).strict()),
  voice: technique(z.enum(GUZHENG_VOICES)),
}).strict().describe('Each technique has an explicit value, source and protected flag. Performance planning preserves authored user and score values regardless of the protected flag.');
const NoteEvent = z.object({
  beat, type: z.literal('on'), note: i(0, 127), vel: n(0.01, 1), dur: n(0.001, 720),
  id: GuzhengId.optional(), guzheng: GuzhengFields.optional(),
}).strict();
export const Event = z.discriminatedUnion('type', [
  NoteEvent,
  z.object({ beat, type: z.literal('param'), id: z.string(), value }).strict(),
  z.object({ beat, type: z.literal('params'), values: PatchParams }).strict(),
  z.object({ beat, type: z.literal('macro'), index: i(0, 3), value: n(0, 1) }).strict(),
  z.object({ beat, type: z.literal('ramp-macro'), index: i(0, 3), to: n(0, 1), beats: n(0, 720) }).strict(),
  z.object({ beat, type: z.literal('ramp'), id: z.string(), to: z.number(), beats: n(0, 720) }).strict(),
  z.object({ beat, type: z.literal('ctrl'), kind: z.enum(['wheel', 'aftertouch', 'bend']), value: n(-1, 1) }).strict(),
]);
export const Track = z.object({ name: z.string().min(1).max(100), role: z.string().min(1).max(100), patch: Patch, gain: n(-60, 6), pan: n(-1, 1), mute: z.boolean(), events: z.array(Event).max(8192), instrument: GuzhengInstrument.optional() }).strict();
const projectObject = () => z.object({ version: z.literal('1.0.0'), title: z.string().min(1).max(100), kind: z.enum(['music', 'sound', 'sfx']), seed: i(1, 4294967295), axes: Axes, globals: GlobalParams, lengthBeats: n(0.05, 720), tracks: z.array(Track).min(1).max(8), revision: i(0, 1000000), provenance: z.object({ engine: z.string(), source: z.string() }).strict().optional() }).strict();
// ProjectFull spells out the structure once (render_audio); every other tool refers to it.
export const ProjectFull = projectObject();
export const Project = advertise(projectObject(), { type: 'object', description: 'Complete project value returned by the previous tool. Structure: see render_audio.' });
export const RenderOptions = z.object({ sampleRate: z.union([z.literal(16000), z.literal(24000), z.literal(44100), z.literal(48000)]).optional(), tailSeconds: n(0, 8).optional(), bitDepth: z.union([z.literal(16), z.literal(24)]).optional(), loop: z.boolean().optional().describe('Seamless loop: leave tailSeconds at 0.'), fadeSeconds: n(0, 0.2).optional(), normalize: z.boolean().optional().describe('Raise quiet output to a usable level. Default: on in cloud, off locally.') }).strict();
export const Create = z.object({ title: z.string().min(1).max(100).optional(), kind: z.enum(['music', 'sound', 'sfx']).optional(), seed: i(1, 4294967295).optional(), axes: Axes.optional(), patch: Patch.optional(), instrument: GuzhengInstrument.optional() }).strict();
export const ProjectInput = z.object({ project: Project }).strict();
export const Index = i(0, 7).default(0);
const noteTarget = { trackIndex: i(0, 7), eventId: GuzhengId };
const GuzhengScope = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('score') }).strict(),
  z.object({ kind: z.literal('section'), startBeat: beat, endBeat: beat, trackIndex: i(0, 7).optional() }).strict(),
  z.object({ kind: z.literal('note'), ...noteTarget }).strict(),
]);
const guzhengIntent = target => z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('tremolo-pluck'), pluck: z.enum(['soft', 'normal', 'strong']) }).strict()
    .describe('Change only the pluck strength of selected notes that already have tremolo. Works with score, section or note scope.'),
  z.object({
    kind: z.literal('note'), ...target, string: stringNumber.optional(), rightFinger: finger.optional(),
    leftFinger: finger.optional(), harmonic: harmonic.optional(),
  }).strict().refine(({ string, rightFinger, leftFinger, harmonic }) =>
    (string !== undefined || rightFinger !== undefined || leftFinger !== undefined || harmonic !== undefined) &&
    (harmonic === undefined || string !== undefined),
  'Specify at least one technique. Harmonic requires an explicit string.')
    .describe('Change only the specified techniques on an explicit note scope. Supply at least one technique and pair harmonic with string.'),
]);
const guzhengPerformance = target => z.object({ scope: GuzhengScope.optional(), intent: guzhengIntent(target).optional() }).strict()
  .refine(({ scope, intent }) => intent?.kind !== 'note' || scope?.kind === 'note', 'Note intent requires an explicit note scope.')
  .describe('Fill missing techniques or revise host-verified inferred techniques on a score, section or note. Use explicit notation edits to replace authored fields.');
const scene = z.string().min(1).max(500).refine(scene => scene.trim().length > 0);
const expectedRevision = i(0, 1000000).optional();
export const Compose = ProjectInput.extend({ performance: guzhengPerformance().optional(), scene: scene.optional(), expectedRevision });

export const GuzhengCreate = Create.extend({ kind: z.literal('music').optional() });
export const ExpandedArpeggios = z.array(z.object({
  group: GuzhengId, eventIds: z.array(GuzhengId).min(2).max(128),
}).strict()).max(4096);
const GuzhengWorkInput = ProjectInput.extend({
  expandedArpeggios: ExpandedArpeggios.optional().describe('Optional unchanged timing declarations from the stored work.'),
  workId: z.uuidv4().describe('Work ID returned with the current score. Locates a work and does not authorize access.'),
  expectedRevision,
});
export const GuzhengWorkCompose = GuzhengWorkInput.extend({ performance: guzhengPerformance(noteTarget).optional(), scene: scene.optional() })
  .refine(({ performance, scene }) => (performance === undefined) !== (scene === undefined), 'Supply either scene or performance.');
export const GuzhengWorkResize = GuzhengWorkInput.extend({ lengthBeats: n(0.05, 720) });
const GuzhengRenderOptions = RenderOptions.extend({ voicing: z.enum(['classic', 'natural']).optional() });
export const GuzhengWorkRead = GuzhengWorkInput.extend({ options: GuzhengRenderOptions.optional() });
export const GuzhengSceneNotes = z.array(NoteEvent.extend({ id: GuzhengId })).min(1).max(8192);
// Client-owned user preset library (website localStorage shape); contents are sanitised server-side like the website.
export const Library = z.object({ presets: z.array(z.record(z.string(), z.unknown())).max(500).default([]), favourites: z.array(z.string().max(120)).max(600).default([]) }).strict();
export const PresetFile = z.union([z.record(z.string(), z.unknown()), z.array(z.record(z.string(), z.unknown())).max(500)]);
export const Output = z.object({ status: z.string(), data: z.record(z.string(), z.unknown()) }).strict();
export const DesignTimbre = z.object({
  archetype: z.enum(TIMBRE_ARCHETYPE_IDS).optional(),
  role: z.enum(TIMBRE_ROLES).optional(),
  style: z.enum(TIMBRE_STYLE_IDS).optional(),
  warmth: n(0, 1).optional(),
  air: n(0, 1).optional(),
  punch: n(0, 1).optional(),
  width: n(0, 1).optional(),
  vintage: n(0, 1).optional(),
  motion: n(0, 1).optional(),
  space: n(0, 1).optional(),
  seed: i(1, 4294967295).optional(),
  title: z.string().min(1).max(100).optional(),
  project: Project.optional(),
  index: Index,
  expectedRevision: z.number().int().optional(),
}).strict();
export const LayerTimbre = z.object({
  project: Project.optional(),
  index: Index,
  patch: Patch.optional(),
  expectedRevision: z.number().int().optional(),
  layer: z.enum(TIMBRE_LAYER_IDS),
  amount: n(0, 1).default(0.5),
  overwrite: z.boolean().default(false),
}).strict();
export const PolishTimbre = z.object({
  project: Project.optional(),
  index: Index,
  patch: Patch.optional(),
  expectedRevision: z.number().int().optional(),
  role: z.enum(TIMBRE_ROLES).optional(),
  target: z.enum(POLISH_TARGET_IDS).default('pop_gloss'),
  amount: n(0, 1).default(0.7),
  calibrate: z.boolean().default(true),
}).strict();
export const InspectTimbre = z.object({
  project: Project.optional(),
  index: Index,
  patch: Patch.optional(),
  role: z.enum(TIMBRE_ROLES).optional(),
  phrase: z.string().min(1).max(40).default('auto'),
  useTrackEvents: z.boolean().default(false),
  checkMacros: z.boolean().default(true),
  sampleRate: z.union([z.literal(16000), z.literal(24000), z.literal(44100), z.literal(48000)]).default(24000),
  seed: i(1, 4294967295).default(42),
}).strict();
export const axisDescriptions = AXES;
