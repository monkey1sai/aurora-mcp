// Pure-JS Pop Timbre Design, Semantic Layering & Mix-Engineer Polishing Engine.
// Pure ES module: zero random globals, zero DOM globals, zero Node built-ins.
// Cloudflare isolation: NEVER imports or invokes Synth or offline audio renderers.

import { PARAMS, PARAM_BY_ID, DEFAULTS, toNorm, fromNorm } from '../dsp/params.js';
import { makeRng } from '../demo/generator.js';
import {
  copy,
  bounded,
  choice,
  bool,
  text,
  fail,
  CreationError,
  validatePatch,
  validateProject,
  createProject,
  edited,
  track,
} from './project.js';
import { applyPhrase } from './compose.js';
import { PHRASES, DEMO_FOR_CATEGORY } from '../../tools/phrases.mjs';
import { diffFromDefaults, sanitizeValue, normalizeMacros } from '../ui/app/store.js';

// ───────────────────────── Public Vocabularies ─────────────────────────

export const TIMBRE_STYLES = Object.freeze([
  // 6 modern pop styles
  { id: 'mandopop', zh: '華語流行', en: 'Mandopop' },
  { id: 'city_pop', zh: '都會流行', en: 'City Pop' },
  { id: 'kpop_future', zh: '韓流未來流行', en: 'K-Pop / Future Pop' },
  { id: 'rnb_soul', zh: '當代 R&B / Soul', en: 'R&B / Neo-Soul' },
  { id: 'dance_pop', zh: '舞曲流行', en: 'Dance Pop' },
  { id: 'indie_pop', zh: '獨立流行', en: 'Indie Pop' },
  // 7 native AURORA styles
  { id: 'synthwave', zh: '合成器浪潮', en: 'Synthwave' },
  { id: 'lofi', zh: '低傳真', en: 'Lo-Fi' },
  { id: 'house', zh: '浩室', en: 'House' },
  { id: 'cinematic', zh: '電影感', en: 'Cinematic' },
  { id: 'ambient', zh: '氛圍', en: 'Ambient' },
  { id: 'pentatonic', zh: '東方五聲', en: 'Pentatonic' },
  { id: 'chiptune', zh: '8-bit 電玩', en: 'Chiptune' },
].map(Object.freeze));

export const TIMBRE_STYLE_IDS = Object.freeze(TIMBRE_STYLES.map(s => s.id));

export const TIMBRE_ROLES = Object.freeze(['keys', 'pad', 'lead', 'pluck', 'bass', 'strings', 'bell', 'drum']);

export const TIMBRE_LAYERS = Object.freeze([
  {
    id: 'air_shimmer',
    zh: '空氣光澤層',
    en: 'Air Shimmer',
    slots: Object.freeze(['osc2', 'fm', 'noise']),
    description: 'High-octave airy choir/harmonic shimmer above 8 kHz for pop gloss and lift.',
  },
  {
    id: 'sub_anchor',
    zh: '次低頻錨點',
    en: 'Sub Anchor',
    slots: Object.freeze(['osc2', 'osc1', 'fm']),
    description: 'Centered sub-octave sine foundation with low-end mono lock.',
  },
  {
    id: 'attack_transient',
    zh: '起音瞬態層',
    en: 'Attack Transient',
    slots: Object.freeze(['noise', 'phys', 'fm']),
    description: 'Crisp percussive attack transient to help notes cut through dense mixes.',
  },
  {
    id: 'velvet_pad',
    zh: '絲絨鋪底層',
    en: 'Velvet Pad',
    slots: Object.freeze(['osc2', 'osc1', 'fm']),
    description: 'Warm detuned unison pad layer for lush harmonic sustain.',
  },
  {
    id: 'fm_bell_top',
    zh: 'FM 鐘鳴高層',
    en: 'FM Bell Top',
    slots: Object.freeze(['fm', 'osc2', 'phys']),
    description: 'Crystalline DX-style upper tine/bell harmonic layer.',
  },
  {
    id: 'vocal_breath',
    zh: '人聲氣息層',
    en: 'Vocal Breath',
    slots: Object.freeze(['noise', 'osc2', 'phys']),
    description: 'Intimate vocal air/breath texture for organic pop leads and pads.',
  },
  {
    id: 'analog_body',
    zh: '類比厚實主體',
    en: 'Analog Body',
    slots: Object.freeze(['osc1', 'osc2', 'fm']),
    description: 'Warm analog saw/pulse body with subtle drift and richness.',
  },
  {
    id: 'octave_sparkle',
    zh: '八度星光層',
    en: 'Octave Sparkle',
    slots: Object.freeze(['osc2', 'fm', 'phys']),
    description: 'Upper-octave sparkle layer for hooks, arps, and chorus lifts.',
  },
].map(Object.freeze));

export const TIMBRE_LAYER_IDS = Object.freeze(TIMBRE_LAYERS.map(l => l.id));

export const POLISH_TARGETS = Object.freeze([
  {
    id: 'pop_gloss',
    zh: '現代流行拋光',
    en: 'Pop Gloss',
    description: 'Clean sub-100 Hz HPF, tamed 3.4 kHz harshness, silky >10 kHz eq.air sheen, and glue compression.',
  },
  {
    id: 'warm_analog',
    zh: '類比暖厚',
    en: 'Warm Analog',
    description: 'Gentle tube warmth, softened upper highs, analog drift, and cohesive low-mid body.',
  },
  {
    id: 'intimate_ballad',
    zh: '抒情貼耳',
    en: 'Intimate Ballad',
    description: 'Expressive velocity dynamics, restrained harshness, natural room damp, and tender air.',
  },
  {
    id: 'club_punch',
    zh: '舞曲衝擊',
    en: 'Club Punch',
    description: 'Tight mono sub via eq.bassmono, firmer comp.amount glue, and crisp transient presence.',
  },
  {
    id: 'ethereal_wide',
    zh: '空靈寬廣',
    en: 'Ethereal Wide',
    description: 'Expansive stereo spread and shimmer reverb paired with clean mono low-end anchoring.',
  },
].map(Object.freeze));

export const POLISH_TARGET_IDS = Object.freeze(POLISH_TARGETS.map(t => t.id));

// ───────────────────────── Helpers ─────────────────────────

const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
const r4 = x => (typeof x === 'number' && Number.isFinite(x) ? Math.round(x * 10000) / 10000 : x);

function nudgeNorm(values, id, deltaNorm) {
  const p = PARAM_BY_ID[id];
  if (!p || p.type === 'enum' || p.type === 'bool') return;
  const cur = values[id] ?? p.def;
  const next = sanitizeValue(p, fromNorm(p, clamp(toNorm(p, cur) + deltaNorm, 0, 1)));
  values[id] = r4(next);
}

function setBounded(values, id, val) {
  const p = PARAM_BY_ID[id];
  if (!p) return;
  values[id] = sanitizeValue(p, val);
}

function fullParamsOf(patch) {
  return { ...DEFAULTS, ...(patch?.params || {}) };
}

function finalizePatch(name, category, rawValues, rawMacros) {
  const cleanValues = {};
  for (const p of PARAMS) {
    if (p.scope === 'global') continue;
    cleanValues[p.id] = sanitizeValue(p, rawValues[p.id] !== undefined ? rawValues[p.id] : p.def);
  }
  const params = diffFromDefaults(cleanValues);
  const macros = normalizeMacros(rawMacros);
  return validatePatch({ name: String(name).slice(0, 100), category, params, macros });
}

function isSlotActive(fullParams, slot) {
  return Boolean(fullParams[`${slot}.on`]) && Number(fullParams[`${slot}.level`]) > 0.01;
}

function inferRole(role, patch, proj, index) {
  if (role !== undefined) {
    return choice(role, TIMBRE_ROLES, 'role');
  }
  const cat = patch?.category;
  if (cat && (TIMBRE_ROLES.includes(cat) || cat === 'arp' || cat === 'fx')) return cat;
  const trRole = proj ? track(proj, index)?.role : null;
  if (trRole && (TIMBRE_ROLES.includes(trRole) || trRole === 'arp' || trRole === 'fx')) return trRole;
  return 'keys';
}

const SLOTS_BY_ENGINE = (() => {
  const map = { osc1: [], osc2: [], fm: [], phys: [], noise: [] };
  for (const p of PARAMS) {
    if (p.scope === 'global') continue;
    for (const slot of Object.keys(map)) {
      if (p.id.startsWith(`${slot}.`)) map[slot].push(p.id);
    }
  }
  return map;
})();

function resetEngineSlot(values, slot) {
  for (const id of SLOTS_BY_ENGINE[slot] || []) {
    values[id] = DEFAULTS[id];
  }
}

// ───────────────────────── 28 Curated Pop Archetypes ─────────────────────────
// Every archetype produces a 3-layer pop-ready patch (Body + Harmonic/Transient + Air/Space)
// with expressive mod matrix, 4 audible/safe macros, and calibrated -19 LUFS headroom.

function makeArch(meta, build) {
  return { meta: Object.freeze({ ...meta, styles: Object.freeze(meta.styles) }), build };
}

const ARCHETYPE_SPECS = [
  // ── KEYS (5) ──
  makeArch(
    {
      id: 'mandopop_grand',
      name: 'Mandopop Grand',
      zh: '華語抒情平台鋼琴',
      role: 'keys',
      styles: ['mandopop', 'indie_pop', 'cinematic'],
      demo: 'keys',
      description: '3-layer ballad grand piano: physical mallet body + warm modernSaw body + airChoir halo and silky air sheen.',
    },
    () => ({
      params: {
        'voice.poly': 12, 'voice.spread': 0.28,
        'osc1.on': true, 'osc1.mode': 'wavetable', 'osc1.table': 'modernSaw', 'osc1.shape': 0.14,
        'osc1.level': 0.24, 'osc1.unison': 2, 'osc1.detune': 0.1, 'osc1.spread': 0.55, 'osc1.drift': 0.16,
        'osc2.on': true, 'osc2.mode': 'wavetable', 'osc2.table': 'airChoir', 'osc2.shape': 0.35,
        'osc2.level': 0.2, 'osc2.oct': 1, 'osc2.unison': 2, 'osc2.detune': 0.12, 'osc2.spread': 0.75, 'osc2.drift': 0.2, 'osc2.filt': 0.5,
        'phys.on': true, 'phys.level': 0.9, 'phys.model': 'string', 'phys.exciter': 'mallet',
        'phys.hardness': 0.44, 'phys.position': 0.14, 'phys.decay': 7.5, 'phys.brightness': 0.56, 'phys.inharm': 0.22,
        'phys.body': 0.42, 'phys.damp': 0.75, 'phys.spread': 0.4, 'phys.filt': 1,
        'noise.on': true, 'noise.level': 0.08, 'noise.color': -0.25, 'noise.decay': 0.04, 'noise.filt': 0.4,
        'filter.on': true, 'filter.type': 'lp', 'filter.cutoff': 5200, 'filter.res': 0.08, 'filter.key': 0.45, 'filter.vel': 0.25, 'filter.env': 0.12,
        'filter2.type': 'hp', 'filter2.cutoff': 75, 'filter2.res': 0.05,
        'fenv.a': 0.002, 'fenv.d': 1.8, 'fenv.s': 0.35, 'fenv.r': 1.2,
        'aenv.a': 0.002, 'aenv.d': 8, 'aenv.s': 0.85, 'aenv.r': 1.8,
        'amp.vel': 0.65, 'amp.level': -2.0,
        'lfo1.rate': 0.25, 'lfo1.mode': 'mono',
        'mod1.src': 'note', 'mod1.dst': 'phys.decay', 'mod1.amt': -0.14,
        'mod2.src': 'velocity', 'mod2.dst': 'phys.brightness', 'mod2.amt': 0.18,
        'mod3.src': 'lfo1', 'mod3.dst': 'osc2.shape', 'mod3.amt': 0.12,
        'mod4.src': 'note', 'mod4.dst': 'amp.level', 'mod4.amt': -0.06,
        'chorus.on': true, 'chorus.rate': 0.35, 'chorus.depth': 0.28, 'chorus.mix': 0.16,
        'reverb.on': true, 'reverb.size': 0.72, 'reverb.decay': 2.8, 'reverb.predelay': 0.022, 'reverb.damp': 0.48, 'reverb.mix': 0.22,
        'eq.low': -1.0, 'eq.mid': -1.2, 'eq.midfreq': 3400, 'eq.high': 1.8, 'eq.air': 0.46, 'eq.bassmono': 0.6, 'comp.amount': 0.22,
      },
      macros: [
        { name: '觸鍵 Touch', targets: [{ id: 'phys.hardness', amount: 0.28 }, { id: 'filter.cutoff', amount: 0.16 }, { id: 'phys.brightness', amount: 0.2 }] },
        { name: '氣韻 Air', targets: [{ id: 'osc2.level', amount: 0.22 }, { id: 'eq.air', amount: 0.45 }, { id: 'amp.level', amount: -0.03 }] },
        { name: '共鳴 Body', targets: [{ id: 'osc1.level', amount: 0.22 }, { id: 'phys.body', amount: 0.35 }, { id: 'amp.level', amount: -0.03 }] },
        { name: '殘響 Hall', targets: [{ id: 'reverb.mix', amount: 0.3 }, { id: 'reverb.decay', amount: 0.14 }, { id: 'aenv.r', amount: 0.15 }] },
      ],
    }),
  ),

  makeArch(
    {
      id: 'felt_ballad_piano',
      name: 'Felt Ballad Piano',
      zh: '毛氈抒情鋼琴',
      role: 'keys',
      styles: ['mandopop', 'indie_pop', 'lofi', 'ambient'],
      demo: 'keys',
      description: 'Intimate upright felt piano layered with warm silkBell overtones and soft hammer mechanics.',
    },
    () => ({
      params: {
        'voice.poly': 12, 'voice.spread': 0.22,
        'osc1.on': true, 'osc1.mode': 'wavetable', 'osc1.table': 'silkBell', 'osc1.shape': 0.16,
        'osc1.level': 0.26, 'osc1.drift': 0.22, 'osc1.unison': 2, 'osc1.detune': 0.08, 'osc1.spread': 0.5,
        'phys.on': true, 'phys.level': 0.88, 'phys.model': 'string', 'phys.exciter': 'mallet',
        'phys.hardness': 0.2, 'phys.position': 0.2, 'phys.decay': 6.0, 'phys.brightness': 0.36, 'phys.inharm': 0.24,
        'phys.body': 0.5, 'phys.damp': 0.72, 'phys.spread': 0.32, 'phys.filt': 1,
        'noise.on': true, 'noise.level': 0.16, 'noise.color': -0.35, 'noise.decay': 0.07, 'noise.width': 0.35, 'noise.filt': 0.4,
        'filter.on': true, 'filter.type': 'lp', 'filter.cutoff': 2400, 'filter.res': 0.08, 'filter.key': 0.4, 'filter.vel': 0.24,
        'filter2.type': 'hp', 'filter2.cutoff': 70, 'filter2.res': 0.05,
        'aenv.a': 0.003, 'aenv.d': 7.5, 'aenv.s': 0.8, 'aenv.r': 1.4,
        'amp.vel': 0.62, 'amp.level': -3.6,
        'lfo1.rate': 0.3, 'lfo1.mode': 'mono',
        'mod1.src': 'note', 'mod1.dst': 'phys.decay', 'mod1.amt': -0.12,
        'mod2.src': 'velocity', 'mod2.dst': 'filter.cutoff', 'mod2.amt': 0.18,
        'mod3.src': 'lfo1', 'mod3.dst': 'osc1.shape', 'mod3.amt': 0.1,
        'reverb.on': true, 'reverb.size': 0.42, 'reverb.decay': 1.6, 'reverb.predelay': 0.012, 'reverb.damp': 0.68, 'reverb.mix': 0.2,
        'eq.low': 1.0, 'eq.mid': -1.5, 'eq.midfreq': 3200, 'eq.high': 0.8, 'eq.air': 0.36, 'eq.bassmono': 0.55, 'comp.amount': 0.26,
      },
      macros: [
        { name: '毛氈 Felt', targets: [{ id: 'filter.cutoff', amount: -0.2 }, { id: 'phys.hardness', amount: -0.14 }, { id: 'eq.high', amount: -0.15 }] },
        { name: '清晰 Clarity', targets: [{ id: 'filter.cutoff', amount: 0.22 }, { id: 'eq.air', amount: 0.45 }, { id: 'phys.brightness', amount: 0.25 }] },
        { name: '機械 FeltNoise', targets: [{ id: 'noise.level', amount: 0.35 }, { id: 'osc1.level', amount: 0.18 }] },
        { name: '房間 Room', targets: [{ id: 'reverb.mix', amount: 0.32 }, { id: 'reverb.size', amount: 0.3 }, { id: 'reverb.decay', amount: 0.16 }] },
      ],
    }),
  ),

  makeArch(
    {
      id: 'city_pop_ep',
      name: 'City Pop EP',
      zh: 'City Pop 晶亮電鋼琴',
      role: 'keys',
      styles: ['city_pop', 'rnb_soul', 'synthwave', 'dance_pop'],
      demo: 'keys',
      description: 'Glossy 80s Japanese City Pop electric piano: DX twin-pair tine + silkBell shimmer + ensemble chorus.',
    },
    () => ({
      params: {
        'voice.poly': 12, 'voice.spread': 0.32,
        'osc1.on': true, 'osc1.mode': 'wavetable', 'osc1.table': 'silkBell', 'osc1.shape': 0.42,
        'osc1.level': 0.32, 'osc1.unison': 3, 'osc1.detune': 0.14, 'osc1.spread': 0.75, 'osc1.drift': 0.2,
        'osc2.on': true, 'osc2.mode': 'wavetable', 'osc2.table': 'airChoir', 'osc2.shape': 0.4,
        'osc2.level': 0.14, 'osc2.oct': 1, 'osc2.spread': 0.8, 'osc2.drift': 0.18,
        'fm.on': true, 'fm.level': 0.78, 'fm.algo': 3, 'fm.feedback': 0.12, 'fm.filt': 0.4,
        'fm.op1.level': 0.92, 'fm.op1.d': 4.2, 'fm.op1.s': 0.05, 'fm.op1.r': 0.5, 'fm.op1.vel': 0.35, 'fm.op1.kscale': -0.15,
        'fm.op2.ratio': 1, 'fm.op2.level': 0.32, 'fm.op2.d': 1.4, 'fm.op2.s': 0.1, 'fm.op2.r': 0.4, 'fm.op2.vel': 0.8, 'fm.op2.kscale': -0.35,
        'fm.op3.detune': 6, 'fm.op3.level': 0.55, 'fm.op3.d': 2.6, 'fm.op3.s': 0, 'fm.op3.r': 0.4, 'fm.op3.vel': 0.5,
        'fm.op4.ratio': 14, 'fm.op4.level': 0.32, 'fm.op4.d': 0.36, 'fm.op4.s': 0, 'fm.op4.r': 0.2, 'fm.op4.vel': 0.75, 'fm.op4.kscale': -0.5,
        'filter.on': true, 'filter.type': 'lp', 'filter.cutoff': 5600, 'filter.res': 0.1, 'filter.key': 0.45,
        'filter2.type': 'hp', 'filter2.cutoff': 80, 'filter2.res': 0.05,
        'aenv.a': 0.001, 'aenv.d': 8, 'aenv.s': 0.9, 'aenv.r': 0.75,
        'amp.vel': 0.55, 'amp.level': -0.5,
        'lfo1.rate': 4.0, 'lfo1.mode': 'mono',
        'mod1.src': 'lfo1', 'mod1.dst': 'amp.pan', 'mod1.amt': 0.14,
        'mod2.src': 'velocity', 'mod2.dst': 'fm.op2.level', 'mod2.amt': 0.22,
        'mod3.src': 'note', 'mod3.dst': 'filter.cutoff', 'mod3.amt': -0.1,
        'chorus.on': true, 'chorus.mode': 'ensemble', 'chorus.rate': 0.55, 'chorus.depth': 0.48, 'chorus.mix': 0.34,
        'delay.on': true, 'delay.sync': '1/8D', 'delay.feedback': 0.26, 'delay.pingpong': 0.82, 'delay.tone': 0.45, 'delay.mix': 0.14,
        'reverb.on': true, 'reverb.size': 0.62, 'reverb.decay': 2.4, 'reverb.damp': 0.42, 'reverb.mix': 0.22,
        'eq.low': -1.0, 'eq.mid': -1.2, 'eq.midfreq': 3500, 'eq.high': 1.5, 'eq.air': 0.46, 'eq.bassmono': 0.65, 'comp.amount': 0.25,
      },
      macros: [
        { name: '叮噹 Tine', targets: [{ id: 'fm.op4.level', amount: 0.25 }, { id: 'fm.op2.level', amount: 0.2 }, { id: 'eq.air', amount: 0.3 }] },
        { name: '合唱 Chorus', targets: [{ id: 'chorus.mix', amount: 0.35 }, { id: 'chorus.depth', amount: 0.3 }, { id: 'voice.spread', amount: 0.3 }] },
        { name: '顫音 Tremolo', targets: [{ id: 'mod1.amt', amount: 0.22 }, { id: 'lfo1.rate', amount: 0.08 }] },
        { name: '空間 Space', targets: [{ id: 'reverb.mix', amount: 0.28 }, { id: 'delay.mix', amount: 0.22 }] },
      ],
    }),
  ),

  makeArch(
    {
      id: 'rnb_suitcase_ep',
      name: 'R&B Suitcase EP',
      zh: 'R&B 絲絨皮箱電鋼琴',
      role: 'keys',
      styles: ['rnb_soul', 'lofi', 'mandopop', 'indie_pop'],
      demo: 'keys',
      description: 'Neo-soul Rhodes suitcase with warm FM bark, slow stereo auto-pan tremolo, and velvety airChoir pad swell.',
    },
    () => ({
      params: {
        'voice.poly': 12, 'voice.spread': 0.3,
        'osc1.on': true, 'osc1.mode': 'wavetable', 'osc1.table': 'airChoir', 'osc1.shape': 0.28,
        'osc1.level': 0.22, 'osc1.unison': 3, 'osc1.detune': 0.16, 'osc1.spread': 0.8, 'osc1.drift': 0.22,
        'fm.on': true, 'fm.level': 0.86, 'fm.algo': 3, 'fm.feedback': 0.08, 'fm.filt': 0.6,
        'fm.op1.level': 0.95, 'fm.op1.d': 5.2, 'fm.op1.s': 0.04, 'fm.op1.r': 0.5, 'fm.op1.vel': 0.35, 'fm.op1.kscale': -0.15,
        'fm.op2.ratio': 1, 'fm.op2.level': 0.34, 'fm.op2.d': 1.6, 'fm.op2.s': 0.12, 'fm.op2.r': 0.45, 'fm.op2.vel': 0.85, 'fm.op2.kscale': -0.35,
        'fm.op3.detune': 3.5, 'fm.op3.level': 0.52, 'fm.op3.d': 2.5, 'fm.op3.s': 0, 'fm.op3.r': 0.35, 'fm.op3.vel': 0.45,
        'fm.op4.ratio': 7, 'fm.op4.level': 0.22, 'fm.op4.d': 0.28, 'fm.op4.s': 0, 'fm.op4.r': 0.2, 'fm.op4.vel': 0.7, 'fm.op4.kscale': -0.45,
        'filter.on': true, 'filter.type': 'lp', 'filter.cutoff': 2800, 'filter.res': 0.12, 'filter.key': 0.45, 'filter.vel': 0.25,
        'filter2.type': 'hp', 'filter2.cutoff': 75, 'filter2.res': 0.05,
        'aenv.a': 0.002, 'aenv.d': 9, 'aenv.s': 0.9, 'aenv.r': 0.65,
        'amp.vel': 0.6, 'amp.level': 1.5,
        'lfo1.rate': 3.6, 'lfo1.mode': 'mono',
        'mod1.src': 'lfo1', 'mod1.dst': 'amp.pan', 'mod1.amt': 0.2,
        'mod2.src': 'velocity', 'mod2.dst': 'fm.op2.level', 'mod2.amt': 0.2,
        'mod3.src': 'note', 'mod3.dst': 'filter.cutoff', 'mod3.amt': 0.08,
        'drive.on': true, 'drive.type': 'tube', 'drive.amount': 0.14, 'drive.tone': 0.4, 'drive.mix': 0.4,
        'chorus.on': true, 'chorus.rate': 0.35, 'chorus.depth': 0.35, 'chorus.mix': 0.24,
        'reverb.on': true, 'reverb.size': 0.55, 'reverb.decay': 2.2, 'reverb.damp': 0.52, 'reverb.mix': 0.2,
        'eq.low': 0.8, 'eq.mid': -1.4, 'eq.midfreq': 3200, 'eq.high': 1.0, 'eq.air': 0.38, 'eq.bassmono': 0.65, 'comp.amount': 0.28,
      },
      macros: [
        { name: '咆哮 Bark', targets: [{ id: 'fm.op2.level', amount: 0.28 }, { id: 'drive.amount', amount: 0.22 }, { id: 'filter.cutoff', amount: 0.14 }] },
        { name: '搖曳 Tremolo', targets: [{ id: 'mod1.amt', amount: 0.25 }, { id: 'lfo1.rate', amount: 0.1 }] },
        { name: '絲絨 Velvet', targets: [{ id: 'osc1.level', amount: 0.24 }, { id: 'chorus.mix', amount: 0.25 }, { id: 'amp.level', amount: -0.03 }] },
        { name: '空間 Space', targets: [{ id: 'reverb.mix', amount: 0.3 }, { id: 'reverb.decay', amount: 0.15 }, { id: 'eq.air', amount: 0.3 }] },
      ],
    }),
  ),

  makeArch(
    {
      id: 'glossy_pop_fm_keys',
      name: 'Glossy Pop FM Keys',
      zh: '流行亮澤 FM 鍵盤',
      role: 'keys',
      styles: ['kpop_future', 'dance_pop', 'house', 'city_pop'],
      demo: 'keys',
      description: 'Punchy radio-pop FM/wavetable hybrid chord keys with snappy transient, modernSaw body, and crisp top.',
    },
    () => ({
      params: {
        'voice.poly': 12, 'voice.spread': 0.34,
        'osc1.on': true, 'osc1.mode': 'wavetable', 'osc1.table': 'modernSaw', 'osc1.shape': 0.38,
        'osc1.level': 0.36, 'osc1.unison': 3, 'osc1.detune': 0.16, 'osc1.spread': 0.78, 'osc1.drift': 0.14,
        'osc2.on': true, 'osc2.mode': 'wavetable', 'osc2.table': 'silkBell', 'osc2.shape': 0.52,
        'osc2.level': 0.28, 'osc2.oct': 1, 'osc2.spread': 0.65, 'osc2.drift': 0.12,
        'fm.on': true, 'fm.level': 0.62, 'fm.algo': 3, 'fm.feedback': 0.18, 'fm.filt': 1,
        'fm.op1.level': 0.9, 'fm.op1.d': 1.4, 'fm.op1.s': 0.15, 'fm.op1.r': 0.4,
        'fm.op2.ratio': 2, 'fm.op2.level': 0.42, 'fm.op2.d': 0.45, 'fm.op2.s': 0.05, 'fm.op2.r': 0.25, 'fm.op2.vel': 0.75,
        'fm.op3.level': 0.5, 'fm.op3.d': 0.9, 'fm.op3.s': 0,
        'fm.op4.ratio': 7, 'fm.op4.level': 0.26, 'fm.op4.d': 0.18, 'fm.op4.s': 0,
        'filter.on': true, 'filter.type': 'lp', 'filter.cutoff': 3600, 'filter.res': 0.16, 'filter.key': 0.42, 'filter.env': 0.28, 'filter.vel': 0.22,
        'filter2.type': 'hp', 'filter2.cutoff': 95, 'filter2.res': 0.05,
        'fenv.a': 0.001, 'fenv.d': 0.45, 'fenv.s': 0.22, 'fenv.r': 0.35,
        'aenv.a': 0.001, 'aenv.d': 1.8, 'aenv.s': 0.45, 'aenv.r': 0.45,
        'amp.vel': 0.5, 'amp.level': 1.5,
        'lfo1.rate': 0.45, 'lfo1.mode': 'mono',
        'mod1.src': 'lfo1', 'mod1.dst': 'osc1.shape', 'mod1.amt': 0.12,
        'mod2.src': 'velocity', 'mod2.dst': 'filter.cutoff', 'mod2.amt': 0.2,
        'mod3.src': 'note', 'mod3.dst': 'amp.level', 'mod3.amt': -0.05,
        'chorus.on': true, 'chorus.rate': 0.5, 'chorus.depth': 0.35, 'chorus.mix': 0.22,
        'delay.on': true, 'delay.sync': '1/8D', 'delay.feedback': 0.24, 'delay.pingpong': 0.75, 'delay.mix': 0.12,
        'reverb.on': true, 'reverb.size': 0.55, 'reverb.decay': 1.8, 'reverb.damp': 0.45, 'reverb.mix': 0.18,
        'eq.low': -1.5, 'eq.mid': -1.8, 'eq.midfreq': 3500, 'eq.high': 1.5, 'eq.air': 0.48, 'eq.bassmono': 0.75, 'comp.amount': 0.32,
      },
      macros: [
        { name: '明亮度 Bright', targets: [{ id: 'filter.cutoff', amount: 0.34 }, { id: 'osc1.shape', amount: 0.35 }, { id: 'eq.high', amount: 0.2 }, { id: 'eq.air', amount: 0.32 }] },
        { name: '彈性 Punch', targets: [{ id: 'fenv.d', amount: -0.18 }, { id: 'comp.amount', amount: 0.25 }, { id: 'fm.op2.level', amount: 0.2 }] },
        { name: '寬度 Wide', targets: [{ id: 'chorus.mix', amount: 0.35 }, { id: 'voice.spread', amount: 0.32 }, { id: 'osc1.detune', amount: 0.16 }] },
        { name: '空間 Space', targets: [{ id: 'reverb.mix', amount: 0.28 }, { id: 'delay.mix', amount: 0.22 }] },
      ],
    }),
  ),

  // ── PAD (4) ──
  makeArch(
    {
      id: 'silk_air_pad',
      name: 'Silk Air Pad',
      zh: '絲綢空氣鋪底',
      role: 'pad',
      styles: ['mandopop', 'kpop_future', 'ambient', 'indie_pop'],
      demo: 'pad',
      description: 'Silky modernSaw warmth blended with evolving airChoir formants and delicate high shimmer.',
    },
    () => ({
      params: {
        'voice.poly': 12, 'voice.spread': 0.42,
        'osc1.on': true, 'osc1.mode': 'wavetable', 'osc1.table': 'modernSaw', 'osc1.shape': 0.22,
        'osc1.level': 0.52, 'osc1.unison': 5, 'osc1.detune': 0.22, 'osc1.spread': 0.88, 'osc1.drift': 0.24,
        'osc2.on': true, 'osc2.mode': 'wavetable', 'osc2.table': 'airChoir', 'osc2.shape': 0.48,
        'osc2.level': 0.44, 'osc2.unison': 3, 'osc2.detune': 0.16, 'osc2.spread': 0.95, 'osc2.drift': 0.22,
        'noise.on': true, 'noise.level': 0.06, 'noise.color': 0.45, 'noise.width': 0.8, 'noise.filt': 0.6,
        'filter.on': true, 'filter.type': 'lp', 'filter.cutoff': 2400, 'filter.res': 0.12, 'filter.key': 0.35, 'filter.env': 0.16,
        'filter2.type': 'hp', 'filter2.cutoff': 95, 'filter2.res': 0.05,
        'fenv.a': 0.5, 'fenv.d': 2.4, 'fenv.s': 0.5, 'fenv.r': 1.8,
        'aenv.a': 0.22, 'aenv.d': 1.8, 'aenv.s': 0.88, 'aenv.r': 2.0,
        'amp.vel': 0.32, 'amp.level': -3.0,
        'lfo1.rate': 0.18, 'lfo1.mode': 'mono',
        'lfo2.shape': 'smooth', 'lfo2.rate': 0.35,
        'mod1.src': 'lfo1', 'mod1.dst': 'osc2.shape', 'mod1.amt': 0.2,
        'mod2.src': 'lfo2', 'mod2.dst': 'filter.cutoff', 'mod2.amt': 0.08,
        'mod3.src': 'velocity', 'mod3.dst': 'filter.cutoff', 'mod3.amt': 0.14,
        'mod4.src': 'note', 'mod4.dst': 'amp.level', 'mod4.amt': -0.05,
        'chorus.on': true, 'chorus.mode': 'ensemble', 'chorus.rate': 0.35, 'chorus.depth': 0.5, 'chorus.mix': 0.32,
        'reverb.on': true, 'reverb.size': 0.82, 'reverb.decay': 4.0, 'reverb.predelay': 0.028, 'reverb.damp': 0.42, 'reverb.shimmer': 0.14, 'reverb.mix': 0.34,
        'eq.low': -1.0, 'eq.mid': -1.2, 'eq.midfreq': 3400, 'eq.high': 1.5, 'eq.air': 0.4, 'eq.bassmono': 0.72, 'comp.amount': 0.22,
      },
      macros: [
        { name: '光澤 Sheen', targets: [{ id: 'filter.cutoff', amount: 0.2 }, { id: 'eq.air', amount: 0.4 }, { id: 'reverb.shimmer', amount: 0.28 }] },
        { name: '人聲 Choir', targets: [{ id: 'osc2.level', amount: 0.25 }, { id: 'osc2.shape', amount: 0.35 }, { id: 'amp.level', amount: -0.03 }] },
        { name: '流動 Motion', targets: [{ id: 'mod1.amt', amount: 0.22 }, { id: 'chorus.depth', amount: 0.3 }, { id: 'lfo2.rate', amount: 0.14 }] },
        { name: '空間 Space', targets: [{ id: 'reverb.mix', amount: 0.28 }, { id: 'reverb.decay', amount: 0.18 }, { id: 'aenv.a', amount: 0.22 }] },
      ],
    }),
  ),

  makeArch(
    {
      id: 'rnb_velvet_choir',
      name: 'R&B Velvet Choir',
      zh: 'R&B 絲絨人聲鋪底',
      role: 'pad',
      styles: ['rnb_soul', 'mandopop', 'lofi', 'ambient'],
      demo: 'pad',
      description: 'Warm neo-soul vocal pad: airChoir main voice + gentle sine sub-bed + breath texture + slow chorus.',
    },
    () => ({
      params: {
        'voice.poly': 12, 'voice.spread': 0.38,
        'osc1.on': true, 'osc1.mode': 'wavetable', 'osc1.table': 'airChoir', 'osc1.shape': 0.32,
        'osc1.level': 0.62, 'osc1.unison': 5, 'osc1.detune': 0.18, 'osc1.spread': 0.85, 'osc1.drift': 0.25,
        'osc2.on': true, 'osc2.mode': 'classic', 'osc2.shape': 0.12,
        'osc2.level': 0.3, 'osc2.unison': 2, 'osc2.detune': 0.1, 'osc2.spread': 0.4, 'osc2.drift': 0.18,
        'noise.on': true, 'noise.level': 0.08, 'noise.color': 0.25, 'noise.width': 0.7, 'noise.filt': 0.5,
        'filter.on': true, 'filter.type': 'lp', 'filter.cutoff': 2100, 'filter.res': 0.14, 'filter.key': 0.35, 'filter.env': 0.14,
        'filter2.type': 'hp', 'filter2.cutoff': 90, 'filter2.res': 0.05,
        'fenv.a': 0.35, 'fenv.d': 2.0, 'fenv.s': 0.5, 'fenv.r': 1.5,
        'aenv.a': 0.18, 'aenv.d': 1.5, 'aenv.s': 0.9, 'aenv.r': 1.6,
        'amp.vel': 0.35, 'amp.level': -2.0,
        'vib.depth': 6, 'vib.rate': 4.8, 'vib.delay': 0.5,
        'lfo1.rate': 0.22, 'lfo1.mode': 'mono',
        'mod1.src': 'lfo1', 'mod1.dst': 'osc1.shape', 'mod1.amt': 0.18,
        'mod2.src': 'velocity', 'mod2.dst': 'filter.cutoff', 'mod2.amt': 0.16,
        'mod3.src': 'note', 'mod3.dst': 'amp.level', 'mod3.amt': -0.04,
        'chorus.on': true, 'chorus.mode': 'ensemble', 'chorus.rate': 0.3, 'chorus.depth': 0.45, 'chorus.mix': 0.3,
        'reverb.on': true, 'reverb.size': 0.74, 'reverb.decay': 3.4, 'reverb.damp': 0.48, 'reverb.mix': 0.3,
        'eq.low': 0.5, 'eq.mid': -1.6, 'eq.midfreq': 3200, 'eq.high': 0.8, 'eq.air': 0.32, 'eq.bassmono': 0.75, 'comp.amount': 0.24,
      },
      macros: [
        { name: '母音 Formant', targets: [{ id: 'osc1.shape', amount: 0.45 }, { id: 'filter.cutoff', amount: 0.16 }] },
        { name: '氣息 Breath', targets: [{ id: 'noise.level', amount: 0.28 }, { id: 'eq.air', amount: 0.4 }] },
        { name: '厚度 Warmth', targets: [{ id: 'osc2.level', amount: 0.25 }, { id: 'eq.low', amount: 0.18 }, { id: 'amp.level', amount: -0.03 }] },
        { name: '起音 Swell', targets: [{ id: 'aenv.a', amount: 0.3 }, { id: 'reverb.mix', amount: 0.25 }, { id: 'chorus.mix', amount: 0.2 }] },
      ],
    }),
  ),

  makeArch(
    {
      id: 'future_pop_warm_pad',
      name: 'Future Pop Warm Pad',
      zh: '未來流行暖色鋪底',
      role: 'pad',
      styles: ['kpop_future', 'dance_pop', 'synthwave', 'house'],
      demo: 'pad',
      description: 'Lush detuned modernSaw supersaw pad paired with popBrass warmth and sidechain-ready compression.',
    },
    () => ({
      params: {
        'voice.poly': 12, 'voice.spread': 0.44,
        'osc1.on': true, 'osc1.mode': 'wavetable', 'osc1.table': 'modernSaw', 'osc1.shape': 0.34,
        'osc1.level': 0.58, 'osc1.unison': 7, 'osc1.detune': 0.28, 'osc1.spread': 0.92, 'osc1.drift': 0.22,
        'osc2.on': true, 'osc2.mode': 'wavetable', 'osc2.table': 'popBrass', 'osc2.shape': 0.3,
        'osc2.level': 0.34, 'osc2.unison': 3, 'osc2.detune': 0.18, 'osc2.spread': 0.85, 'osc2.drift': 0.2,
        'fm.on': true, 'fm.level': 0.2, 'fm.algo': 5, 'fm.oct': 1, 'fm.op4.level': 0.15,
        'filter.on': true, 'filter.type': 'lp', 'filter.cutoff': 2200, 'filter.res': 0.14, 'filter.key': 0.38, 'filter.env': 0.2,
        'filter2.type': 'hp', 'filter2.cutoff': 100, 'filter2.res': 0.05,
        'fenv.a': 0.25, 'fenv.d': 1.8, 'fenv.s': 0.45, 'fenv.r': 1.2,
        'aenv.a': 0.14, 'aenv.d': 1.6, 'aenv.s': 0.88, 'aenv.r': 1.6,
        'amp.vel': 0.3, 'amp.level': -4.3,
        'lfo1.rate': 0.25, 'lfo1.mode': 'mono',
        'mod1.src': 'lfo1', 'mod1.dst': 'filter.cutoff', 'mod1.amt': 0.08,
        'mod2.src': 'lfo1', 'mod2.dst': 'osc1.shape', 'mod2.amt': 0.12,
        'mod3.src': 'velocity', 'mod3.dst': 'filter.cutoff', 'mod3.amt': 0.16,
        'chorus.on': true, 'chorus.rate': 0.4, 'chorus.depth': 0.45, 'chorus.mix': 0.28,
        'reverb.on': true, 'reverb.size': 0.78, 'reverb.decay': 3.5, 'reverb.damp': 0.45, 'reverb.mix': 0.28,
        'eq.low': -1.5, 'eq.mid': -1.6, 'eq.midfreq': 3500, 'eq.high': 1.6, 'eq.air': 0.46, 'eq.bassmono': 0.8, 'comp.amount': 0.3,
      },
      macros: [
        { name: '張力 Filter', targets: [{ id: 'filter.cutoff', amount: 0.26 }, { id: 'osc1.shape', amount: 0.3 }, { id: 'amp.level', amount: -0.04 }] },
        { name: '寬廣 Wide', targets: [{ id: 'osc1.detune', amount: 0.25 }, { id: 'chorus.mix', amount: 0.32 }, { id: 'voice.spread', amount: 0.35 }] },
        { name: '空氣 Air', targets: [{ id: 'eq.air', amount: 0.45 }, { id: 'fm.level', amount: 0.22 }] },
        { name: '釋放 Release', targets: [{ id: 'aenv.r', amount: 0.25 }, { id: 'reverb.mix', amount: 0.28 }] },
      ],
    }),
  ),

  makeArch(
    {
      id: 'cinematic_halo_pad',
      name: 'Cinematic Halo Pad',
      zh: '電影感聖光鋪底',
      role: 'pad',
      styles: ['cinematic', 'ambient', 'mandopop', 'pentatonic'],
      demo: 'pad',
      description: 'Expansive widescreen pad combining strings wavetable, octave airChoir, and shimmer FM halo.',
    },
    () => ({
      params: {
        'voice.poly': 12, 'voice.spread': 0.48,
        'osc1.on': true, 'osc1.mode': 'wavetable', 'osc1.table': 'strings', 'osc1.shape': 0.36,
        'osc1.level': 0.56, 'osc1.unison': 5, 'osc1.detune': 0.2, 'osc1.spread': 0.9, 'osc1.drift': 0.26,
        'osc2.on': true, 'osc2.mode': 'wavetable', 'osc2.table': 'airChoir', 'osc2.shape': 0.55,
        'osc2.level': 0.34, 'osc2.oct': 1, 'osc2.unison': 3, 'osc2.detune': 0.16, 'osc2.spread': 0.95, 'osc2.drift': 0.24,
        'fm.on': true, 'fm.level': 0.34, 'fm.algo': 5, 'fm.oct': 1, 'fm.filt': 0,
        'fm.op1.a': 0.3, 'fm.op1.d': 3.5, 'fm.op1.s': 0.6, 'fm.op1.r': 2.2,
        'fm.op4.ratio': 2, 'fm.op4.level': 0.22,
        'filter.on': true, 'filter.type': 'lp', 'filter.cutoff': 2500, 'filter.res': 0.1, 'filter.key': 0.32, 'filter.env': 0.16,
        'filter2.type': 'hp', 'filter2.cutoff': 95, 'filter2.res': 0.05,
        'fenv.a': 0.6, 'fenv.d': 3.0, 'fenv.s': 0.5, 'fenv.r': 2.2,
        'aenv.a': 0.32, 'aenv.d': 2.0, 'aenv.s': 0.9, 'aenv.r': 2.4,
        'amp.vel': 0.35, 'amp.level': -3.5,
        'lfo1.rate': 0.14, 'lfo1.mode': 'mono',
        'mod1.src': 'lfo1', 'mod1.dst': 'osc2.shape', 'mod1.amt': 0.22,
        'mod2.src': 'lfo1', 'mod2.dst': 'filter.cutoff', 'mod2.amt': 0.08,
        'mod3.src': 'note', 'mod3.dst': 'amp.level', 'mod3.amt': -0.05,
        'chorus.on': true, 'chorus.mode': 'ensemble', 'chorus.rate': 0.3, 'chorus.depth': 0.5, 'chorus.mix': 0.32,
        'reverb.on': true, 'reverb.size': 0.9, 'reverb.decay': 5.2, 'reverb.predelay': 0.032, 'reverb.damp': 0.4, 'reverb.shimmer': 0.22, 'reverb.mix': 0.38,
        'eq.low': -1.5, 'eq.mid': -1.2, 'eq.midfreq': 3400, 'eq.high': 1.6, 'eq.air': 0.48, 'eq.bassmono': 0.78, 'comp.amount': 0.22,
      },
      macros: [
        { name: '極光 Halo', targets: [{ id: 'fm.level', amount: 0.22 }, { id: 'reverb.shimmer', amount: 0.35 }, { id: 'eq.air', amount: 0.35 }, { id: 'amp.level', amount: -0.05 }] },
        { name: '明暗 Glow', targets: [{ id: 'filter.cutoff', amount: 0.22 }, { id: 'osc1.shape', amount: 0.25 }] },
        { name: '慢湧 Swell', targets: [{ id: 'aenv.a', amount: 0.12 }, { id: 'chorus.depth', amount: 0.28 }, { id: 'osc2.shape', amount: 0.25 }] },
        { name: '空間 Vast', targets: [{ id: 'reverb.mix', amount: 0.28 }, { id: 'reverb.decay', amount: 0.2 }, { id: 'chorus.mix', amount: 0.2 }] },
      ],
    }),
  ),

  // ── LEAD (4) ──
  makeArch(
    {
      id: 'breathy_vocal_lead',
      name: 'Breathy Vocal Lead',
      zh: '氣息感人聲主奏',
      role: 'lead',
      styles: ['kpop_future', 'mandopop', 'rnb_soul', 'indie_pop'],
      demo: 'lead',
      description: 'Expressive pop vocal-chop lead: airChoir formant core + silkBell shimmer + breath transient and legato glide.',
    },
    () => ({
      params: {
        'voice.mode': 'legato', 'voice.glide': 0.055, 'voice.spread': 0.28,
        'vib.depth': 11, 'vib.rate': 5.2, 'vib.delay': 0.35, 'vib.wheel': 35,
        'osc1.on': true, 'osc1.mode': 'wavetable', 'osc1.table': 'airChoir', 'osc1.shape': 0.48,
        'osc1.level': 0.72, 'osc1.unison': 3, 'osc1.detune': 0.14, 'osc1.spread': 0.65, 'osc1.drift': 0.18,
        'osc2.on': true, 'osc2.mode': 'wavetable', 'osc2.table': 'silkBell', 'osc2.shape': 0.35,
        'osc2.level': 0.24, 'osc2.unison': 2, 'osc2.detune': 0.1, 'osc2.spread': 0.5,
        'noise.on': true, 'noise.level': 0.1, 'noise.color': 0.45, 'noise.decay': 0.09, 'noise.width': 0.6, 'noise.filt': 0.6,
        'filter.on': true, 'filter.type': 'lp', 'filter.cutoff': 4400, 'filter.res': 0.16, 'filter.key': 0.42, 'filter.vel': 0.22, 'filter.env': 0.15,
        'filter2.type': 'hp', 'filter2.cutoff': 115, 'filter2.res': 0.05,
        'fenv.a': 0.015, 'fenv.d': 0.5, 'fenv.s': 0.55, 'fenv.r': 0.3,
        'aenv.a': 0.012, 'aenv.d': 0.6, 'aenv.s': 0.88, 'aenv.r': 0.32,
        'amp.vel': 0.42, 'amp.level': 4.0,
        'lfo1.rate': 0.4, 'lfo1.mode': 'mono',
        'mod1.src': 'lfo1', 'mod1.dst': 'osc1.shape', 'mod1.amt': 0.14,
        'mod2.src': 'velocity', 'mod2.dst': 'filter.cutoff', 'mod2.amt': 0.18,
        'mod3.src': 'note', 'mod3.dst': 'amp.level', 'mod3.amt': -0.05,
        'chorus.on': true, 'chorus.rate': 0.45, 'chorus.depth': 0.3, 'chorus.mix': 0.22,
        'delay.on': true, 'delay.sync': '1/8D', 'delay.feedback': 0.28, 'delay.pingpong': 0.78, 'delay.tone': 0.45, 'delay.mix': 0.16,
        'reverb.on': true, 'reverb.size': 0.68, 'reverb.decay': 2.6, 'reverb.damp': 0.45, 'reverb.mix': 0.22,
        'eq.low': -1.5, 'eq.mid': -1.8, 'eq.midfreq': 3400, 'eq.high': 1.6, 'eq.air': 0.48, 'eq.bassmono': 0.7, 'comp.amount': 0.28,
      },
      macros: [
        { name: '母音 Formant', targets: [{ id: 'osc1.shape', amount: 0.4 }, { id: 'filter.cutoff', amount: 0.16 }] },
        { name: '氣息 Breath', targets: [{ id: 'noise.level', amount: 0.28 }, { id: 'eq.air', amount: 0.4 }] },
        { name: '顫音 Vibrato', targets: [{ id: 'vib.depth', amount: 0.3 }, { id: 'voice.glide', amount: 0.2 }] },
        { name: '空間 Space', targets: [{ id: 'delay.mix', amount: 0.26 }, { id: 'reverb.mix', amount: 0.25 }] },
      ],
    }),
  ),

  makeArch(
    {
      id: 'kpop_gloss_lead',
      name: 'K-Pop Gloss Lead',
      zh: 'K-Pop 晶亮現代主奏',
      role: 'lead',
      styles: ['kpop_future', 'dance_pop', 'house', 'synthwave'],
      demo: 'lead',
      description: 'Hyper-polished pop lead: sculpted modernSaw unison + octave silkBell + surgical air sheen and punch.',
    },
    () => ({
      params: {
        'voice.mode': 'legato', 'voice.glide': 0.035, 'voice.spread': 0.34,
        'vib.depth': 8, 'vib.rate': 5.6, 'vib.delay': 0.3, 'vib.wheel': 30,
        'osc1.on': true, 'osc1.mode': 'wavetable', 'osc1.table': 'modernSaw', 'osc1.shape': 0.56,
        'osc1.level': 0.68, 'osc1.unison': 5, 'osc1.detune': 0.22, 'osc1.spread': 0.8, 'osc1.drift': 0.14,
        'osc2.on': true, 'osc2.mode': 'wavetable', 'osc2.table': 'silkBell', 'osc2.shape': 0.45,
        'osc2.level': 0.28, 'osc2.oct': 1, 'osc2.unison': 2, 'osc2.detune': 0.1, 'osc2.spread': 0.65,
        'noise.on': true, 'noise.level': 0.07, 'noise.color': 0.4, 'noise.decay': 0.02,
        'filter.on': true, 'filter.type': 'lp', 'filter.cutoff': 4800, 'filter.res': 0.18, 'filter.key': 0.45, 'filter.env': 0.24, 'filter.vel': 0.2,
        'filter2.type': 'hp', 'filter2.cutoff': 125, 'filter2.res': 0.05,
        'fenv.a': 0.002, 'fenv.d': 0.42, 'fenv.s': 0.42, 'fenv.r': 0.25,
        'aenv.a': 0.003, 'aenv.d': 0.5, 'aenv.s': 0.9, 'aenv.r': 0.28,
        'amp.vel': 0.35, 'amp.level': 1.4,
        'lfo1.rate': 0.5, 'lfo1.mode': 'mono',
        'mod1.src': 'lfo1', 'mod1.dst': 'osc1.shape', 'mod1.amt': 0.12,
        'mod2.src': 'velocity', 'mod2.dst': 'filter.cutoff', 'mod2.amt': 0.18,
        'mod3.src': 'note', 'mod3.dst': 'amp.level', 'mod3.amt': -0.05,
        'chorus.on': true, 'chorus.rate': 0.5, 'chorus.depth': 0.32, 'chorus.mix': 0.22,
        'delay.on': true, 'delay.sync': '1/8D', 'delay.feedback': 0.3, 'delay.pingpong': 0.85, 'delay.tone': 0.48, 'delay.mix': 0.18,
        'reverb.on': true, 'reverb.size': 0.65, 'reverb.decay': 2.2, 'reverb.damp': 0.45, 'reverb.mix': 0.2,
        'eq.low': -2.0, 'eq.mid': -2.2, 'eq.midfreq': 3500, 'eq.high': 1.8, 'eq.air': 0.5, 'eq.bassmono': 0.8, 'comp.amount': 0.34,
      },
      macros: [
        { name: '銳利 Edge', targets: [{ id: 'osc1.shape', amount: 0.32 }, { id: 'filter.cutoff', amount: 0.22 }, { id: 'eq.air', amount: 0.3 }] },
        { name: '齊奏 Width', targets: [{ id: 'osc1.detune', amount: 0.25 }, { id: 'chorus.mix', amount: 0.3 }, { id: 'voice.spread', amount: 0.3 }] },
        { name: '晶光 Sparkle', targets: [{ id: 'osc2.level', amount: 0.28 }, { id: 'amp.level', amount: -0.04 }] },
        { name: '空間 Space', targets: [{ id: 'delay.mix', amount: 0.26 }, { id: 'reverb.mix', amount: 0.24 }] },
      ],
    }),
  ),

  makeArch(
    {
      id: 'city_pop_brass_lead',
      name: 'City Pop Brass Lead',
      zh: 'City Pop 銅管主奏',
      role: 'lead',
      styles: ['city_pop', 'synthwave', 'dance_pop', 'mandopop'],
      demo: 'lead',
      description: 'Velvety Japanese City Pop poly-brass synth lead: popBrass swell + analog saw layer + chorus shimmer.',
    },
    () => ({
      params: {
        'voice.poly': 8, 'voice.glide': 0.03, 'voice.spread': 0.32,
        'vib.depth': 7, 'vib.rate': 5.0, 'vib.delay': 0.38, 'vib.wheel': 28,
        'osc1.on': true, 'osc1.mode': 'wavetable', 'osc1.table': 'popBrass', 'osc1.shape': 0.42,
        'osc1.level': 0.72, 'osc1.unison': 3, 'osc1.detune': 0.16, 'osc1.spread': 0.75, 'osc1.drift': 0.24,
        'osc2.on': true, 'osc2.mode': 'wavetable', 'osc2.table': 'modernSaw', 'osc2.shape': 0.25,
        'osc2.level': 0.3, 'osc2.fine': 6, 'osc2.unison': 2, 'osc2.detune': 0.12, 'osc2.spread': 0.65, 'osc2.drift': 0.22,
        'filter.on': true, 'filter.type': 'ladder24', 'filter.cutoff': 2400, 'filter.res': 0.16, 'filter.drive': 0.15,
        'filter.key': 0.45, 'filter.env': 0.32, 'filter.vel': 0.24,
        'filter2.type': 'hp', 'filter2.cutoff': 105, 'filter2.res': 0.05,
        'fenv.a': 0.025, 'fenv.d': 0.65, 'fenv.s': 0.45, 'fenv.r': 0.3,
        'aenv.a': 0.018, 'aenv.d': 0.6, 'aenv.s': 0.88, 'aenv.r': 0.3,
        'amp.vel': 0.42, 'amp.level': 2.0,
        'lfo1.rate': 0.35, 'lfo1.mode': 'mono',
        'mod1.src': 'fenv', 'mod1.dst': 'osc1.shape', 'mod1.amt': 0.24,
        'mod2.src': 'lfo1', 'mod2.dst': 'osc1.shape', 'mod2.amt': 0.08,
        'mod3.src': 'velocity', 'mod3.dst': 'filter.cutoff', 'mod3.amt': 0.18,
        'drive.on': true, 'drive.type': 'tube', 'drive.amount': 0.14, 'drive.tone': 0.45, 'drive.mix': 0.45,
        'chorus.on': true, 'chorus.mode': 'ensemble', 'chorus.rate': 0.45, 'chorus.depth': 0.42, 'chorus.mix': 0.28,
        'delay.on': true, 'delay.sync': '1/8D', 'delay.feedback': 0.24, 'delay.pingpong': 0.72, 'delay.mix': 0.12,
        'reverb.on': true, 'reverb.size': 0.62, 'reverb.decay': 2.3, 'reverb.damp': 0.48, 'reverb.mix': 0.2,
        'eq.low': -1.0, 'eq.mid': -1.5, 'eq.midfreq': 3300, 'eq.high': 1.6, 'eq.air': 0.46, 'eq.bassmono': 0.72, 'comp.amount': 0.26,
      },
      macros: [
        { name: '號角 Brass', targets: [{ id: 'osc1.shape', amount: 0.35 }, { id: 'filter.cutoff', amount: 0.2 }, { id: 'filter.env', amount: 0.2 }] },
        { name: '氣勢 Swell', targets: [{ id: 'fenv.a', amount: 0.18 }, { id: 'aenv.a', amount: 0.15 }, { id: 'drive.amount', amount: 0.25 }] },
        { name: '合唱 Chorus', targets: [{ id: 'chorus.mix', amount: 0.35 }, { id: 'voice.spread', amount: 0.3 }] },
        { name: '空氣 Air', targets: [{ id: 'eq.air', amount: 0.42 }, { id: 'reverb.mix', amount: 0.26 }] },
      ],
    }),
  ),

  makeArch(
    {
      id: 'analog_pop_hook_lead',
      name: 'Analog Pop Hook Lead',
      zh: '類比流行 Hook 主奏',
      role: 'lead',
      styles: ['synthwave', 'indie_pop', 'dance_pop', 'city_pop'],
      demo: 'lead',
      description: 'Warm Juno/Prophet-inspired pop hook lead: dual drifted saws + subtle FM bite + ping-pong delay.',
    },
    () => ({
      params: {
        'voice.mode': 'legato', 'voice.glide': 0.05, 'voice.spread': 0.3,
        'vib.depth': 9, 'vib.rate': 5.3, 'vib.delay': 0.35, 'vib.wheel': 35,
        'osc1.on': true, 'osc1.mode': 'classic', 'osc1.shape': 0.67,
        'osc1.level': 0.65, 'osc1.unison': 3, 'osc1.detune': 0.16, 'osc1.spread': 0.7, 'osc1.drift': 0.26,
        'osc2.on': true, 'osc2.mode': 'wavetable', 'osc2.table': 'modernSaw', 'osc2.shape': 0.38,
        'osc2.level': 0.38, 'osc2.fine': 8, 'osc2.unison': 2, 'osc2.detune': 0.12, 'osc2.spread': 0.65, 'osc2.drift': 0.24,
        'fm.on': true, 'fm.level': 0.22, 'fm.algo': 3, 'fm.oct': 1, 'fm.op2.level': 0.28, 'fm.op2.d': 0.3, 'fm.op4.level': 0.2,
        'filter.on': true, 'filter.type': 'ladder24', 'filter.cutoff': 2800, 'filter.res': 0.22, 'filter.drive': 0.18,
        'filter.key': 0.5, 'filter.env': 0.28, 'filter.vel': 0.2,
        'filter2.type': 'hp', 'filter2.cutoff': 100, 'filter2.res': 0.05,
        'fenv.a': 0.003, 'fenv.d': 0.5, 'fenv.s': 0.38, 'fenv.r': 0.28,
        'aenv.a': 0.003, 'aenv.d': 0.5, 'aenv.s': 0.9, 'aenv.r': 0.26,
        'amp.vel': 0.35, 'amp.level': 2.3,
        'lfo1.rate': 0.4, 'lfo1.mode': 'mono',
        'mod1.src': 'lfo1', 'mod1.dst': 'osc2.shape', 'mod1.amt': 0.14,
        'mod2.src': 'velocity', 'mod2.dst': 'filter.cutoff', 'mod2.amt': 0.16,
        'mod3.src': 'note', 'mod3.dst': 'amp.level', 'mod3.amt': -0.05,
        'drive.on': true, 'drive.type': 'tube', 'drive.amount': 0.16, 'drive.tone': 0.45, 'drive.mix': 0.45,
        'chorus.on': true, 'chorus.rate': 0.45, 'chorus.depth': 0.38, 'chorus.mix': 0.26,
        'delay.on': true, 'delay.sync': '1/8D', 'delay.feedback': 0.26, 'delay.pingpong': 0.8, 'delay.mix': 0.14,
        'reverb.on': true, 'reverb.size': 0.6, 'reverb.decay': 2.1, 'reverb.damp': 0.48, 'reverb.mix': 0.18,
        'eq.low': -1.2, 'eq.mid': -1.6, 'eq.midfreq': 3300, 'eq.high': 1.5, 'eq.air': 0.44, 'eq.bassmono': 0.72, 'comp.amount': 0.26,
      },
      macros: [
        { name: '亮度 Bright', targets: [{ id: 'filter.cutoff', amount: 0.32 }, { id: 'osc2.shape', amount: 0.3 }, { id: 'eq.air', amount: 0.25 }] },
        { name: '咬合 Bite', targets: [{ id: 'fm.level', amount: 0.28 }, { id: 'drive.amount', amount: 0.28 }, { id: 'filter.res', amount: 0.15 }] },
        { name: '滑音 Glide', targets: [{ id: 'voice.glide', amount: 0.24 }, { id: 'vib.depth', amount: 0.22 }] },
        { name: '空間 Space', targets: [{ id: 'delay.mix', amount: 0.25 }, { id: 'reverb.mix', amount: 0.25 }, { id: 'eq.air', amount: 0.32 }] },
      ],
    }),
  ),

  // ── PLUCK (4) ──
  makeArch(
    {
      id: 'kpop_crystal_pluck',
      name: 'K-Pop Crystal Pluck',
      zh: 'K-Pop 水晶撥弦',
      role: 'pluck',
      styles: ['kpop_future', 'dance_pop', 'house', 'city_pop'],
      demo: 'pluck',
      description: 'Glassy modern K-Pop arp pluck: silkBell harmonics + FM transient snap + crisp ping-pong stereo delay.',
    },
    () => ({
      params: {
        'voice.poly': 14, 'voice.spread': 0.34,
        'osc1.on': true, 'osc1.mode': 'wavetable', 'osc1.table': 'silkBell', 'osc1.shape': 0.44,
        'osc1.level': 0.78, 'osc1.unison': 3, 'osc1.detune': 0.14, 'osc1.spread': 0.75, 'osc1.drift': 0.12,
        'osc2.on': true, 'osc2.mode': 'wavetable', 'osc2.table': 'modernSaw', 'osc2.shape': 0.25,
        'osc2.level': 0.36, 'osc2.unison': 2, 'osc2.detune': 0.12, 'osc2.spread': 0.6,
        'fm.on': true, 'fm.level': 0.55, 'fm.algo': 3, 'fm.filt': 1,
        'fm.op1.d': 0.55, 'fm.op1.s': 0.04, 'fm.op1.r': 0.35,
        'fm.op2.ratio': 2, 'fm.op2.level': 0.36, 'fm.op2.d': 0.22, 'fm.op2.s': 0, 'fm.op2.vel': 0.75,
        'fm.op4.ratio': 5, 'fm.op4.level': 0.22, 'fm.op4.d': 0.1, 'fm.op4.s': 0,
        'filter.on': true, 'filter.type': 'lp', 'filter.cutoff': 3200, 'filter.res': 0.14, 'filter.key': 0.45, 'filter.env': 0.35, 'filter.vel': 0.22,
        'filter2.type': 'hp', 'filter2.cutoff': 110, 'filter2.res': 0.05,
        'fenv.a': 0.001, 'fenv.d': 0.34, 'fenv.s': 0.12, 'fenv.r': 0.28,
        'aenv.a': 0.001, 'aenv.d': 0.75, 'aenv.s': 0.18, 'aenv.r': 0.38,
        'amp.vel': 0.48, 'amp.level': 4.0,
        'lfo1.rate': 0.5, 'lfo1.mode': 'mono',
        'mod1.src': 'lfo1', 'mod1.dst': 'osc1.shape', 'mod1.amt': 0.1,
        'mod2.src': 'velocity', 'mod2.dst': 'filter.cutoff', 'mod2.amt': 0.2,
        'mod3.src': 'note', 'mod3.dst': 'amp.level', 'mod3.amt': -0.05,
        'chorus.on': true, 'chorus.rate': 0.5, 'chorus.depth': 0.3, 'chorus.mix': 0.2,
        'delay.on': true, 'delay.sync': '1/8D', 'delay.feedback': 0.32, 'delay.pingpong': 0.85, 'delay.tone': 0.5, 'delay.mix': 0.18,
        'reverb.on': true, 'reverb.size': 0.62, 'reverb.decay': 2.2, 'reverb.damp': 0.42, 'reverb.mix': 0.2,
        'eq.low': -1.5, 'eq.mid': -1.8, 'eq.midfreq': 3500, 'eq.high': 1.6, 'eq.air': 0.5, 'eq.bassmono': 0.78, 'comp.amount': 0.28,
      },
      macros: [
        { name: '晶瑩 Crystal', targets: [{ id: 'filter.cutoff', amount: 0.22 }, { id: 'fm.level', amount: 0.2 }, { id: 'eq.air', amount: 0.32 }, { id: 'amp.level', amount: -0.06 }] },
        { name: '延音 Decay', targets: [{ id: 'aenv.d', amount: 0.14 }, { id: 'fenv.d', amount: 0.14 }, { id: 'aenv.r', amount: 0.12 }, { id: 'amp.level', amount: -0.03 }] },
        { name: '寬度 Wide', targets: [{ id: 'chorus.mix', amount: 0.3 }, { id: 'voice.spread', amount: 0.32 }] },
        { name: '回聲 Echo', targets: [{ id: 'delay.mix', amount: 0.3 }, { id: 'reverb.mix', amount: 0.25 }] },
      ],
    }),
  ),

  makeArch(
    {
      id: 'tropical_pop_pluck',
      name: 'Tropical Pop Pluck',
      zh: '熱帶流行木琴撥弦',
      role: 'pluck',
      styles: ['dance_pop', 'house', 'kpop_future', 'indie_pop'],
      demo: 'pluck',
      description: 'Marimba/tropical-house pop pluck: physical bar body + warm modernSaw harmonic + snappy mallet click.',
    },
    () => ({
      params: {
        'voice.poly': 12, 'voice.spread': 0.28,
        'osc1.on': true, 'osc1.mode': 'wavetable', 'osc1.table': 'modernSaw', 'osc1.shape': 0.18,
        'osc1.level': 0.42, 'osc1.unison': 3, 'osc1.detune': 0.12, 'osc1.spread': 0.6, 'osc1.drift': 0.14,
        'phys.on': true, 'phys.level': 0.78, 'phys.model': 'bar', 'phys.exciter': 'mallet',
        'phys.hardness': 0.48, 'phys.position': 0.85, 'phys.decay': 1.6, 'phys.brightness': 0.42, 'phys.inharm': 0.08,
        'phys.body': 0.62, 'phys.damp': 0.5, 'phys.spread': 0.45, 'phys.filt': 1,
        'noise.on': true, 'noise.level': 0.09, 'noise.color': 0.15, 'noise.decay': 0.015, 'noise.filt': 0.5,
        'filter.on': true, 'filter.type': 'lp', 'filter.cutoff': 2800, 'filter.res': 0.12, 'filter.key': 0.45, 'filter.env': 0.32, 'filter.vel': 0.22,
        'filter2.type': 'hp', 'filter2.cutoff': 105, 'filter2.res': 0.05,
        'fenv.a': 0.001, 'fenv.d': 0.28, 'fenv.s': 0.1, 'fenv.r': 0.22,
        'aenv.a': 0.001, 'aenv.d': 0.85, 'aenv.s': 0.15, 'aenv.r': 0.35,
        'amp.vel': 0.55, 'amp.level': 0.2,
        'lfo1.rate': 0.4, 'lfo1.mode': 'mono',
        'mod1.src': 'note', 'mod1.dst': 'amp.pan', 'mod1.amt': 0.35,
        'mod2.src': 'velocity', 'mod2.dst': 'phys.brightness', 'mod2.amt': 0.2,
        'mod3.src': 'lfo1', 'mod3.dst': 'osc1.shape', 'mod3.amt': 0.1,
        'delay.on': true, 'delay.sync': '1/8D', 'delay.feedback': 0.28, 'delay.pingpong': 0.8, 'delay.tone': 0.5, 'delay.mix': 0.16,
        'reverb.on': true, 'reverb.size': 0.55, 'reverb.decay': 1.9, 'reverb.damp': 0.48, 'reverb.mix': 0.18,
        'eq.low': -1.0, 'eq.mid': -1.5, 'eq.midfreq': 3400, 'eq.high': 1.4, 'eq.air': 0.46, 'eq.bassmono': 0.72, 'comp.amount': 0.28,
      },
      macros: [
        { name: '木槌 Mallet', targets: [{ id: 'phys.hardness', amount: 0.26 }, { id: 'filter.cutoff', amount: 0.18 }, { id: 'phys.brightness', amount: 0.22 }, { id: 'amp.level', amount: -0.05 }] },
        { name: '共鳴 Body', targets: [{ id: 'phys.body', amount: 0.35 }, { id: 'osc1.level', amount: 0.22 }, { id: 'amp.level', amount: -0.03 }] },
        { name: '延音 Decay', targets: [{ id: 'phys.decay', amount: 0.14 }, { id: 'aenv.d', amount: 0.14 }, { id: 'amp.level', amount: -0.03 }] },
        { name: '空間 Space', targets: [{ id: 'delay.mix', amount: 0.28 }, { id: 'reverb.mix', amount: 0.24 }, { id: 'eq.air', amount: 0.3 }] },
      ],
    }),
  ),

  makeArch(
    {
      id: 'acoustic_pop_guitar',
      name: 'Acoustic Pop Guitar',
      zh: '流行原聲木吉他',
      role: 'pluck',
      styles: ['mandopop', 'indie_pop', 'rnb_soul', 'lofi'],
      demo: 'pluck',
      description: 'Double-tracked pop acoustic guitar: physical plucked string + finger-pick transient + subtle airChoir room bloom.',
    },
    () => ({
      params: {
        'voice.poly': 12, 'voice.spread': 0.28,
        'osc1.on': true, 'osc1.mode': 'wavetable', 'osc1.table': 'airChoir', 'osc1.shape': 0.22,
        'osc1.level': 0.14, 'osc1.unison': 2, 'osc1.detune': 0.1, 'osc1.spread': 0.65,
        'phys.on': true, 'phys.level': 0.92, 'phys.model': 'string', 'phys.exciter': 'pluck',
        'phys.hardness': 0.42, 'phys.position': 0.22, 'phys.decay': 3.6, 'phys.brightness': 0.52, 'phys.inharm': 0.04,
        'phys.body': 0.56, 'phys.damp': 0.35, 'phys.spread': 0.42, 'phys.filt': 1,
        'noise.on': true, 'noise.level': 0.1, 'noise.color': 0.2, 'noise.decay': 0.014, 'noise.width': 0.4, 'noise.filt': 0.5,
        'filter.on': true, 'filter.type': 'lp', 'filter.cutoff': 5200, 'filter.res': 0.08, 'filter.key': 0.45, 'filter.vel': 0.22,
        'filter2.type': 'hp', 'filter2.cutoff': 95, 'filter2.res': 0.05,
        'aenv.a': 0.001, 'aenv.d': 6, 'aenv.s': 0.8, 'aenv.r': 1.2,
        'amp.vel': 0.6, 'amp.level': 2.0,
        'lfo1.rate': 0.35, 'lfo1.mode': 'mono',
        'mod1.src': 'note', 'mod1.dst': 'phys.decay', 'mod1.amt': -0.1,
        'mod2.src': 'velocity', 'mod2.dst': 'phys.brightness', 'mod2.amt': 0.22,
        'mod3.src': 'lfo1', 'mod3.dst': 'osc1.shape', 'mod3.amt': 0.08,
        'drive.on': true, 'drive.amount': 0.04, 'drive.mix': 0.35,
        'chorus.on': true, 'chorus.rate': 0.35, 'chorus.depth': 0.22, 'chorus.mix': 0.14,
        'reverb.on': true, 'reverb.size': 0.48, 'reverb.decay': 1.8, 'reverb.damp': 0.5, 'reverb.mix': 0.2,
        'eq.low': -1.0, 'eq.mid': -1.2, 'eq.midfreq': 3200, 'eq.high': 1.6, 'eq.air': 0.46, 'eq.bassmono': 0.6, 'comp.amount': 0.24,
      },
      macros: [
        { name: '撥片 Pick', targets: [{ id: 'phys.hardness', amount: 0.3 }, { id: 'phys.brightness', amount: 0.25 }, { id: 'noise.level', amount: 0.2 }] },
        { name: '琴箱 Body', targets: [{ id: 'phys.body', amount: 0.35 }, { id: 'eq.low', amount: 0.16 }] },
        { name: '雙軌 Double', targets: [{ id: 'chorus.mix', amount: 0.35 }, { id: 'voice.spread', amount: 0.35 }, { id: 'osc1.level', amount: 0.16 }] },
        { name: '空間 Room', targets: [{ id: 'reverb.mix', amount: 0.28 }, { id: 'reverb.decay', amount: 0.15 }, { id: 'eq.air', amount: 0.32 }] },
      ],
    }),
  ),

  makeArch(
    {
      id: 'guzheng_pop_pluck',
      name: 'Guzheng Pop Pluck',
      zh: '國風流行古箏撥弦',
      role: 'pluck',
      styles: ['mandopop', 'pentatonic', 'cinematic', 'rnb_soul'],
      demo: 'pluck',
      description: 'C-Pop / Guofeng hybrid guzheng: crystalline physical plucked string + silkBell overtone shimmer + pitch grace bend.',
    },
    () => ({
      params: {
        'voice.poly': 12, 'voice.spread': 0.3,
        'osc1.on': true, 'osc1.mode': 'wavetable', 'osc1.table': 'silkBell', 'osc1.shape': 0.32,
        'osc1.level': 0.22, 'osc1.oct': 1, 'osc1.unison': 2, 'osc1.detune': 0.1, 'osc1.spread': 0.6,
        'phys.on': true, 'phys.level': 0.92, 'phys.model': 'string', 'phys.exciter': 'pluck',
        'phys.hardness': 0.58, 'phys.position': 0.12, 'phys.decay': 4.2, 'phys.brightness': 0.64, 'phys.inharm': 0.12,
        'phys.body': 0.38, 'phys.damp': 0.45, 'phys.spread': 0.38, 'phys.filt': 1,
        'noise.on': true, 'noise.level': 0.08, 'noise.color': 0.45, 'noise.decay': 0.012, 'noise.filt': 0.5,
        'filter.on': true, 'filter.type': 'lp', 'filter.cutoff': 5600, 'filter.res': 0.1, 'filter.key': 0.4, 'filter.vel': 0.22,
        'filter2.type': 'hp', 'filter2.cutoff': 110, 'filter2.res': 0.05,
        'aenv.a': 0.001, 'aenv.d': 6, 'aenv.s': 0.82, 'aenv.r': 1.4,
        'menv.a': 0, 'menv.d': 0.16, 'menv.r': 0.1,
        'vib.depth': 7, 'vib.rate': 5.0, 'vib.delay': 0.35, 'vib.wheel': 35,
        'amp.vel': 0.55, 'amp.level': 1.5,
        'mod1.src': 'menv', 'mod1.dst': 'voice.pitch', 'mod1.amt': -0.005,
        'mod2.src': 'note', 'mod2.dst': 'phys.decay', 'mod2.amt': -0.1,
        'mod3.src': 'velocity', 'mod3.dst': 'phys.brightness', 'mod3.amt': 0.2,
        'drive.on': true, 'drive.amount': 0.05, 'drive.mix': 0.4,
        'delay.on': true, 'delay.sync': '1/8D', 'delay.feedback': 0.26, 'delay.pingpong': 0.72, 'delay.tone': 0.48, 'delay.mix': 0.14,
        'reverb.on': true, 'reverb.size': 0.7, 'reverb.decay': 2.8, 'reverb.damp': 0.44, 'reverb.mix': 0.24,
        'eq.low': -1.2, 'eq.mid': -1.4, 'eq.midfreq': 3500, 'eq.high': 1.5, 'eq.air': 0.48, 'eq.bassmono': 0.68, 'comp.amount': 0.24,
      },
      macros: [
        { name: '指甲 Nail', targets: [{ id: 'phys.hardness', amount: 0.28 }, { id: 'phys.brightness', amount: 0.24 }, { id: 'osc1.level', amount: 0.18 }] },
        { name: '滑音 Glide', targets: [{ id: 'mod1.amt', amount: -0.012 }, { id: 'menv.d', amount: 0.15 }] },
        { name: '揉弦 Vibrato', targets: [{ id: 'vib.depth', amount: 0.3 }, { id: 'vib.delay', amount: -0.2 }] },
        { name: '意境 Space', targets: [{ id: 'reverb.mix', amount: 0.3 }, { id: 'delay.mix', amount: 0.24 }, { id: 'eq.air', amount: 0.3 }] },
      ],
    }),
  ),

  // ── BASS (4) ──
  makeArch(
    {
      id: 'modern_pop_808',
      name: 'Modern Pop 808',
      zh: '現代流行 808 貝斯',
      role: 'bass',
      styles: ['kpop_future', 'rnb_soul', 'mandopop', 'dance_pop'],
      demo: 'bass',
      description: 'Clean-yet-punchy modern pop 808 sub bass: pure sine core + subtle pitch-drop transient + tube upper harmonics.',
    },
    () => ({
      params: {
        'voice.mode': 'legato', 'voice.glide': 0.045, 'voice.spread': 0,
        'osc1.on': true, 'osc1.mode': 'classic', 'osc1.shape': 0.0,
        'osc1.level': 0.88, 'osc1.phase': 'reset', 'osc1.drift': 0.08, 'osc1.filt': 0,
        'osc2.on': true, 'osc2.mode': 'wavetable', 'osc2.table': 'modernSaw', 'osc2.shape': 0.08,
        'osc2.level': 0.28, 'osc2.phase': 'reset', 'osc2.drift': 0.1, 'osc2.filt': 1,
        'noise.on': true, 'noise.level': 0.08, 'noise.color': -0.2, 'noise.decay': 0.012, 'noise.width': 0, 'noise.filt': 1,
        'filter.on': true, 'filter.type': 'ladder24', 'filter.cutoff': 520, 'filter.res': 0.14, 'filter.drive': 0.25,
        'filter.key': 0.45, 'filter.env': 0.26, 'filter.vel': 0.15,
        'fenv.a': 0.001, 'fenv.d': 0.18, 'fenv.s': 0.08, 'fenv.r': 0.12,
        'aenv.a': 0.001, 'aenv.d': 1.2, 'aenv.s': 0.65, 'aenv.r': 0.14,
        'menv.a': 0, 'menv.d': 0.055, 'menv.s': 0, 'menv.r': 0.05, 'menv.curve': 0.2,
        'amp.vel': 0.35, 'amp.level': -0.5,
        'mod1.src': 'menv', 'mod1.dst': 'voice.pitch', 'mod1.amt': 0.28,
        'mod2.src': 'velocity', 'mod2.dst': 'filter.cutoff', 'mod2.amt': 0.14,
        'mod3.src': 'note', 'mod3.dst': 'amp.level', 'mod3.amt': -0.04,
        'drive.on': true, 'drive.type': 'tube', 'drive.amount': 0.28, 'drive.tone': 0.42, 'drive.mix': 0.6,
        'eq.low': 1.5, 'eq.mid': -1.5, 'eq.midfreq': 3200, 'eq.bassmono': 1.0, 'comp.amount': 0.36,
      },
      macros: [
        { name: '飽和 Growl', targets: [{ id: 'drive.amount', amount: 0.42 }, { id: 'osc2.level', amount: 0.25 }, { id: 'filter.cutoff', amount: 0.14 }] },
        { name: '衝擊 Punch', targets: [{ id: 'mod1.amt', amount: 0.2 }, { id: 'noise.level', amount: 0.25 }, { id: 'filter.cutoff', amount: 0.16 }, { id: 'drive.amount', amount: 0.2 }] },
        { name: '延音 Sustain', targets: [{ id: 'aenv.d', amount: 0.22 }, { id: 'aenv.s', amount: 0.25 }, { id: 'aenv.r', amount: 0.14 }] },
        { name: '滑音與音色 GlideTone', targets: [{ id: 'voice.glide', amount: 0.35 }, { id: 'osc2.shape', amount: 0.28 }, { id: 'filter.cutoff', amount: -0.14 }] },
      ],
    }),
  ),

  makeArch(
    {
      id: 'moog_pop_sub_bass',
      name: 'Moog Pop Sub Bass',
      zh: 'Moog 流行低音貝斯',
      role: 'bass',
      styles: ['dance_pop', 'synthwave', 'house', 'city_pop'],
      demo: 'bass',
      description: 'Fat analog mono Moog bass: modernSaw warm low-tilt + sub sine anchor + ladder24 filter envelope pluck.',
    },
    () => ({
      params: {
        'voice.mode': 'mono', 'voice.glide': 0.025, 'voice.spread': 0,
        'osc1.on': true, 'osc1.mode': 'wavetable', 'osc1.table': 'modernSaw', 'osc1.shape': 0.16,
        'osc1.level': 0.72, 'osc1.phase': 'reset', 'osc1.drift': 0.2,
        'osc2.on': true, 'osc2.mode': 'classic', 'osc2.shape': 0.0,
        'osc2.level': 0.46, 'osc2.phase': 'reset', 'osc2.drift': 0.12, 'osc2.filt': 0,
        'filter.on': true, 'filter.type': 'ladder24', 'filter.cutoff': 360, 'filter.res': 0.24, 'filter.drive': 0.28,
        'filter.key': 0.5, 'filter.env': 0.4, 'filter.vel': 0.22,
        'fenv.a': 0.001, 'fenv.d': 0.24, 'fenv.s': 0.16, 'fenv.r': 0.14, 'fenv.curve': 0.35,
        'aenv.a': 0.001, 'aenv.d': 0.6, 'aenv.s': 0.85, 'aenv.r': 0.1,
        'amp.vel': 0.4, 'amp.level': 0.0,
        'mod1.src': 'velocity', 'mod1.dst': 'filter.env', 'mod1.amt': 0.16,
        'mod2.src': 'note', 'mod2.dst': 'filter.cutoff', 'mod2.amt': 0.1,
        'mod3.src': 'note', 'mod3.dst': 'amp.level', 'mod3.amt': -0.04,
        'drive.on': true, 'drive.type': 'tube', 'drive.amount': 0.2, 'drive.tone': 0.45, 'drive.mix': 0.55,
        'eq.low': 1.2, 'eq.mid': -1.2, 'eq.midfreq': 3200, 'eq.bassmono': 1.0, 'comp.amount': 0.34,
      },
      macros: [
        { name: '截止 Cutoff', targets: [{ id: 'filter.cutoff', amount: 0.28 }, { id: 'osc1.shape', amount: 0.22 }] },
        { name: '衝擊 Snap', targets: [{ id: 'filter.env', amount: 0.28 }, { id: 'fenv.d', amount: 0.12 }] },
        { name: '失真 Drive', targets: [{ id: 'drive.amount', amount: 0.45 }, { id: 'filter.drive', amount: 0.35 }] },
        { name: '滑音與厚度 GlideFat', targets: [{ id: 'voice.glide', amount: 0.32 }, { id: 'osc1.shape', amount: 0.24 }, { id: 'eq.low', amount: 0.14 }] },
      ],
    }),
  ),

  makeArch(
    {
      id: 'city_pop_slap_bass',
      name: 'City Pop Slap Bass',
      zh: 'City Pop 放克打弦貝斯',
      role: 'bass',
      styles: ['city_pop', 'rnb_soul', 'dance_pop', 'house'],
      demo: 'bass',
      description: 'Snappy 80s funk-pop slap bass: FM slap transient + physical string twang + sub sine anchor.',
    },
    () => ({
      params: {
        'voice.mode': 'mono', 'voice.glide': 0.018, 'voice.spread': 0,
        'osc1.on': true, 'osc1.mode': 'classic', 'osc1.shape': 0.0,
        'osc1.level': 0.45, 'osc1.phase': 'reset', 'osc1.filt': 0,
        'fm.on': true, 'fm.level': 0.78, 'fm.algo': 2, 'fm.feedback': 0.24, 'fm.filt': 1,
        'fm.op1.level': 0.9, 'fm.op1.d': 0.75, 'fm.op1.s': 0.25, 'fm.op1.r': 0.14, 'fm.op1.vel': 0.4,
        'fm.op2.ratio': 1, 'fm.op2.level': 0.48, 'fm.op2.d': 0.28, 'fm.op2.s': 0.06, 'fm.op2.vel': 0.8,
        'fm.op3.ratio': 2, 'fm.op3.level': 0.35, 'fm.op3.d': 0.12, 'fm.op3.s': 0, 'fm.op3.vel': 0.7,
        'fm.op4.ratio': 4, 'fm.op4.level': 0.28, 'fm.op4.d': 0.08, 'fm.op4.s': 0,
        'noise.on': true, 'noise.level': 0.12, 'noise.color': 0.35, 'noise.decay': 0.012, 'noise.width': 0,
        'filter.on': true, 'filter.type': 'lp', 'filter.cutoff': 1800, 'filter.res': 0.22, 'filter.key': 0.45, 'filter.env': 0.32, 'filter.vel': 0.25,
        'fenv.a': 0.001, 'fenv.d': 0.16, 'fenv.s': 0.15, 'fenv.r': 0.12,
        'aenv.a': 0.001, 'aenv.d': 0.55, 'aenv.s': 0.78, 'aenv.r': 0.12,
        'amp.vel': 0.48, 'amp.level': 4.5,
        'mod1.src': 'velocity', 'mod1.dst': 'fm.op2.level', 'mod1.amt': 0.22,
        'mod2.src': 'note', 'mod2.dst': 'filter.cutoff', 'mod2.amt': 0.1,
        'mod3.src': 'note', 'mod3.dst': 'amp.level', 'mod3.amt': -0.04,
        'drive.on': true, 'drive.type': 'tube', 'drive.amount': 0.16, 'drive.tone': 0.5, 'drive.mix': 0.5,
        'eq.low': 1.2, 'eq.mid': -1.5, 'eq.midfreq': 3200, 'eq.high': 0.8, 'eq.bassmono': 1.0, 'comp.amount': 0.38,
      },
      macros: [
        { name: '打弦 Slap', targets: [{ id: 'fm.op2.level', amount: 0.28 }, { id: 'fm.op4.level', amount: 0.25 }, { id: 'noise.level', amount: 0.2 }] },
        { name: '明亮度 Pop', targets: [{ id: 'filter.cutoff', amount: 0.26 }, { id: 'filter.env', amount: 0.22 }] },
        { name: '低頻 Sub', targets: [{ id: 'osc1.level', amount: 0.28 }, { id: 'eq.low', amount: 0.15 }] },
        { name: '飽和 Drive', targets: [{ id: 'drive.amount', amount: 0.38 }, { id: 'comp.amount', amount: 0.2 }] },
      ],
    }),
  ),

  makeArch(
    {
      id: 'future_reese_bass',
      name: 'Future Reese Bass',
      zh: '未來流行寬廣 Reese 貝斯',
      role: 'bass',
      styles: ['kpop_future', 'rnb_soul', 'dance_pop', 'synthwave'],
      demo: 'bass',
      description: 'Wide stereo future-pop Reese bass: detuned modernSaw top + centered FM sub anchor + eq.bassmono phase-lock.',
    },
    () => ({
      params: {
        'voice.mode': 'legato', 'voice.glide': 0.05, 'voice.spread': 0.25,
        'osc1.on': true, 'osc1.mode': 'wavetable', 'osc1.table': 'modernSaw', 'osc1.shape': 0.32,
        'osc1.level': 0.78, 'osc1.unison': 3, 'osc1.detune': 0.22, 'osc1.spread': 0.65, 'osc1.drift': 0.24,
        'osc2.on': true, 'osc2.mode': 'wavetable', 'osc2.table': 'modernSaw', 'osc2.shape': 0.26,
        'osc2.level': 0.48, 'osc2.unison': 5, 'osc2.detune': 0.34, 'osc2.spread': 0.88, 'osc2.drift': 0.24,
        'fm.on': true, 'fm.level': 0.68, 'fm.filt': 0, 'fm.op1.level': 0.9, 'fm.op2.level': 0, 'fm.op3.level': 0, 'fm.op4.level': 0,
        'filter.on': true, 'filter.type': 'ladder24', 'filter.cutoff': 1400, 'filter.res': 0.2, 'filter.drive': 0.25,
        'filter.key': 0.38, 'filter.env': 0.16,
        'filter2.type': 'hp', 'filter2.cutoff': 115, 'filter2.res': 0.05,
        'fenv.a': 0.005, 'fenv.d': 0.5, 'fenv.s': 0.4, 'fenv.r': 0.2,
        'aenv.a': 0.004, 'aenv.d': 0.6, 'aenv.s': 0.92, 'aenv.r': 0.15,
        'amp.vel': 0.3, 'amp.level': 3.5,
        'lfo1.rate': 0.25, 'lfo1.mode': 'mono',
        'lfo2.shape': 'smooth', 'lfo2.rate': 0.45, 'lfo2.mode': 'mono',
        'mod1.src': 'lfo1', 'mod1.dst': 'filter.cutoff', 'mod1.amt': 0.08,
        'mod2.src': 'lfo2', 'mod2.dst': 'osc2.detune', 'mod2.amt': 0.12,
        'mod3.src': 'velocity', 'mod3.dst': 'filter.cutoff', 'mod3.amt': 0.14,
        'drive.on': true, 'drive.type': 'tube', 'drive.amount': 0.22, 'drive.tone': 0.45, 'drive.mix': 0.55,
        'eq.low': 0.5, 'eq.mid': -1.4, 'eq.midfreq': 3200, 'eq.bassmono': 1.0, 'comp.amount': 0.36,
      },
      macros: [
        { name: '失諧 Tear', targets: [{ id: 'osc2.detune', amount: 0.35 }, { id: 'osc1.detune', amount: 0.25 }, { id: 'drive.amount', amount: 0.25 }] },
        { name: '截止 Cutoff', targets: [{ id: 'filter.cutoff', amount: 0.25 }, { id: 'osc1.shape', amount: 0.25 }] },
        { name: '流動 Motion', targets: [{ id: 'mod1.amt', amount: 0.14 }, { id: 'lfo1.rate', amount: 0.16 }] },
        { name: '次低音 Sub', targets: [{ id: 'fm.level', amount: 0.28 }, { id: 'amp.level', amount: -0.04 }] },
      ],
    }),
  ),

  // ── STRINGS (3) ──
  makeArch(
    {
      id: 'mandopop_lush_strings',
      name: 'Mandopop Lush Strings',
      zh: '華語流行磅礡弦樂',
      role: 'strings',
      styles: ['mandopop', 'cinematic', 'rnb_soul', 'ambient'],
      demo: 'strings',
      description: 'Sweeping Mandopop chorus strings: unison strings wavetable + bowed physical core + octave airChoir halo.',
    },
    () => ({
      params: {
        'voice.poly': 12, 'voice.spread': 0.42,
        'vib.depth': 10, 'vib.rate': 5.1, 'vib.delay': 0.65, 'vib.wheel': 24,
        'osc1.on': true, 'osc1.mode': 'wavetable', 'osc1.table': 'strings', 'osc1.shape': 0.42,
        'osc1.level': 0.6, 'osc1.unison': 5, 'osc1.detune': 0.18, 'osc1.spread': 0.92, 'osc1.drift': 0.26,
        'osc2.on': true, 'osc2.mode': 'wavetable', 'osc2.table': 'airChoir', 'osc2.shape': 0.45,
        'osc2.level': 0.24, 'osc2.oct': 1, 'osc2.unison': 3, 'osc2.detune': 0.14, 'osc2.spread': 0.88, 'osc2.drift': 0.22,
        'phys.on': true, 'phys.level': 0.26, 'phys.model': 'string', 'phys.exciter': 'bow',
        'phys.hardness': 0.45, 'phys.decay': 2.4, 'phys.brightness': 0.52, 'phys.inharm': 0.03,
        'phys.pressure': 0.58, 'phys.body': 0.5, 'phys.spread': 0.2, 'phys.filt': 1,
        'filter.on': true, 'filter.type': 'lp', 'filter.cutoff': 2800, 'filter.res': 0.12, 'filter.key': 0.35, 'filter.env': 0.14, 'filter.vel': 0.25,
        'filter2.type': 'hp', 'filter2.cutoff': 85, 'filter2.res': 0.05,
        'fenv.a': 0.35, 'fenv.d': 1.6, 'fenv.s': 0.6, 'fenv.r': 1.1,
        'aenv.a': 0.24, 'aenv.d': 1.2, 'aenv.s': 0.95, 'aenv.r': 1.1,
        'amp.vel': 0.5, 'amp.level': -1.8,
        'lfo2.shape': 'smooth', 'lfo2.rate': 0.18,
        'mod1.src': 'lfo2', 'mod1.dst': 'osc1.shape', 'mod1.amt': 0.1,
        'mod2.src': 'velocity', 'mod2.dst': 'filter.cutoff', 'mod2.amt': 0.16,
        'mod3.src': 'note', 'mod3.dst': 'amp.level', 'mod3.amt': -0.05,
        'chorus.on': true, 'chorus.mode': 'ensemble', 'chorus.rate': 0.42, 'chorus.depth': 0.48, 'chorus.mix': 0.28,
        'reverb.on': true, 'reverb.size': 0.82, 'reverb.decay': 3.8, 'reverb.predelay': 0.03, 'reverb.damp': 0.44, 'reverb.mix': 0.3,
        'eq.low': -1.2, 'eq.mid': -1.5, 'eq.midfreq': 3300, 'eq.high': 1.6, 'eq.air': 0.48, 'eq.bassmono': 0.72, 'comp.amount': 0.24,
      },
      macros: [
        { name: '張力 Swell', targets: [{ id: 'filter.cutoff', amount: 0.2 }, { id: 'osc1.shape', amount: 0.28 }, { id: 'amp.level', amount: 0.04 }] },
        { name: '運弓 Attack', targets: [{ id: 'aenv.a', amount: -0.22 }, { id: 'fenv.a', amount: -0.22 }, { id: 'phys.hardness', amount: 0.3 }] },
        { name: '合奏 Ensemble', targets: [{ id: 'chorus.mix', amount: 0.32 }, { id: 'osc1.detune', amount: 0.18 }, { id: 'voice.spread', amount: 0.32 }] },
        { name: '仙氣 Halo', targets: [{ id: 'osc2.level', amount: 0.22 }, { id: 'reverb.mix', amount: 0.28 }, { id: 'eq.air', amount: 0.35 }] },
      ],
    }),
  ),

  makeArch(
    {
      id: 'intimate_pop_cello',
      name: 'Intimate Pop Cello',
      zh: '貼耳流行大提琴',
      role: 'strings',
      styles: ['mandopop', 'indie_pop', 'cinematic', 'rnb_soul'],
      demo: 'strings',
      description: 'Close-mic solo-to-chamber cello: bowed physical string + warm modernSaw body + gentle vibrato.',
    },
    () => ({
      params: {
        'voice.poly': 8, 'voice.spread': 0.24,
        'vib.depth': 14, 'vib.rate': 5.2, 'vib.delay': 0.4, 'vib.wheel': 25,
        'osc1.on': true, 'osc1.mode': 'wavetable', 'osc1.table': 'strings', 'osc1.shape': 0.28,
        'osc1.level': 0.32, 'osc1.unison': 3, 'osc1.detune': 0.12, 'osc1.spread': 0.65, 'osc1.drift': 0.22,
        'osc2.on': true, 'osc2.mode': 'wavetable', 'osc2.table': 'modernSaw', 'osc2.shape': 0.12,
        'osc2.level': 0.16, 'osc2.drift': 0.18, 'osc2.spread': 0.4,
        'phys.on': true, 'phys.level': 0.78, 'phys.model': 'string', 'phys.exciter': 'bow',
        'phys.hardness': 0.42, 'phys.position': 0.46, 'phys.decay': 2.5, 'phys.brightness': 0.52, 'phys.inharm': 0.03,
        'phys.pressure': 0.58, 'phys.body': 0.6, 'phys.damp': 0.6, 'phys.spread': 0.25, 'phys.filt': 1,
        'filter.on': true, 'filter.type': 'lp', 'filter.cutoff': 2900, 'filter.res': 0.14, 'filter.key': 0.32, 'filter.vel': 0.24,
        'filter2.type': 'hp', 'filter2.cutoff': 75, 'filter2.res': 0.05,
        'aenv.a': 0.04, 'aenv.d': 1.0, 'aenv.s': 0.95, 'aenv.r': 0.85,
        'amp.vel': 0.5, 'amp.level': -5.5,
        'mod1.src': 'velocity', 'mod1.dst': 'phys.brightness', 'mod1.amt': 0.2,
        'mod2.src': 'aftertouch', 'mod2.dst': 'phys.pressure', 'mod2.amt': 0.25,
        'mod3.src': 'note', 'mod3.dst': 'amp.level', 'mod3.amt': -0.05,
        'chorus.on': true, 'chorus.mode': 'ensemble', 'chorus.rate': 0.35, 'chorus.depth': 0.3, 'chorus.mix': 0.14,
        'reverb.on': true, 'reverb.size': 0.58, 'reverb.decay': 2.3, 'reverb.damp': 0.52, 'reverb.mix': 0.22,
        'eq.low': 0.5, 'eq.mid': -1.8, 'eq.midfreq': 3200, 'eq.high': 1.2, 'eq.air': 0.42, 'eq.bassmono': 0.65, 'comp.amount': 0.22,
      },
      macros: [
        { name: '弓壓 Bow', targets: [{ id: 'phys.pressure', amount: 0.32 }, { id: 'phys.brightness', amount: 0.24 }, { id: 'filter.cutoff', amount: 0.16 }] },
        { name: '揉弦 Vibrato', targets: [{ id: 'vib.depth', amount: 0.3 }, { id: 'vib.delay', amount: -0.25 }] },
        { name: '聲部 Section', targets: [{ id: 'osc1.level', amount: 0.3 }, { id: 'chorus.mix', amount: 0.32 }, { id: 'amp.level', amount: -0.04 }] },
        { name: '空間 Room', targets: [{ id: 'reverb.mix', amount: 0.3 }, { id: 'eq.air', amount: 0.32 }] },
      ],
    }),
  ),

  makeArch(
    {
      id: 'vintage_string_ensemble',
      name: 'Vintage String Ensemble',
      zh: '復古 Solina 弦樂合奏',
      role: 'strings',
      styles: ['city_pop', 'synthwave', 'lofi', 'indie_pop'],
      demo: 'strings',
      description: '70s/80s Solina string-machine shimmer: popBrass + strings wavetables through deep ensemble chorus.',
    },
    () => ({
      params: {
        'voice.poly': 12, 'voice.spread': 0.4,
        'vib.depth': 6, 'vib.rate': 5.4, 'vib.delay': 0.4,
        'osc1.on': true, 'osc1.mode': 'wavetable', 'osc1.table': 'strings', 'osc1.shape': 0.48,
        'osc1.level': 0.56, 'osc1.unison': 4, 'osc1.detune': 0.2, 'osc1.spread': 0.85, 'osc1.drift': 0.28,
        'osc2.on': true, 'osc2.mode': 'wavetable', 'osc2.table': 'popBrass', 'osc2.shape': 0.28,
        'osc2.level': 0.34, 'osc2.oct': 1, 'osc2.unison': 3, 'osc2.detune': 0.16, 'osc2.spread': 0.85, 'osc2.drift': 0.26,
        'filter.on': true, 'filter.type': 'lp', 'filter.cutoff': 3100, 'filter.res': 0.14, 'filter.key': 0.35, 'filter.env': 0.12,
        'filter2.type': 'hp', 'filter2.cutoff': 105, 'filter2.res': 0.05,
        'fenv.a': 0.28, 'fenv.d': 1.4, 'fenv.s': 0.65, 'fenv.r': 1.0,
        'aenv.a': 0.2, 'aenv.d': 1.0, 'aenv.s': 0.92, 'aenv.r': 1.0,
        'amp.vel': 0.32, 'amp.level': 0.1,
        'lfo1.rate': 0.55, 'lfo1.mode': 'mono',
        'mod1.src': 'lfo1', 'mod1.dst': 'osc1.shape', 'mod1.amt': 0.12,
        'mod2.src': 'velocity', 'mod2.dst': 'filter.cutoff', 'mod2.amt': 0.14,
        'mod3.src': 'note', 'mod3.dst': 'amp.level', 'mod3.amt': -0.05,
        'chorus.on': true, 'chorus.mode': 'ensemble', 'chorus.rate': 0.6, 'chorus.depth': 0.65, 'chorus.mix': 0.46,
        'phaser.on': true, 'phaser.rate': 0.22, 'phaser.depth': 0.45, 'phaser.feedback': 0.25, 'phaser.mix': 0.16,
        'reverb.on': true, 'reverb.size': 0.7, 'reverb.decay': 2.8, 'reverb.damp': 0.46, 'reverb.mix': 0.24,
        'eq.low': -1.2, 'eq.mid': -1.6, 'eq.midfreq': 3300, 'eq.high': 1.5, 'eq.air': 0.44, 'eq.bassmono': 0.72, 'comp.amount': 0.24,
      },
      macros: [
        { name: '合唱 Ensemble', targets: [{ id: 'chorus.mix', amount: 0.35 }, { id: 'chorus.depth', amount: 0.28 }, { id: 'osc1.detune', amount: 0.16 }] },
        { name: '相位 Phaser', targets: [{ id: 'phaser.mix', amount: 0.38 }, { id: 'phaser.depth', amount: 0.25 }] },
        { name: '明暗 Tone', targets: [{ id: 'filter.cutoff', amount: 0.24 }, { id: 'osc2.shape', amount: 0.25 }] },
        { name: '空間 Space', targets: [{ id: 'reverb.mix', amount: 0.3 }, { id: 'eq.air', amount: 0.34 }] },
      ],
    }),
  ),

  // ── BELL (2) ──
  makeArch(
    {
      id: 'silk_pop_bell',
      name: 'Silk Pop Bell',
      zh: '絲光流行鐘琴',
      role: 'bell',
      styles: ['kpop_future', 'mandopop', 'city_pop', 'ambient'],
      demo: 'bell',
      description: 'Silky modern pop bell: silkBell wavetable + crystalline FM harmonic pair + shimmer air tail.',
    },
    () => ({
      params: {
        'voice.poly': 12, 'voice.spread': 0.34,
        'osc1.on': true, 'osc1.mode': 'wavetable', 'osc1.table': 'silkBell', 'osc1.shape': 0.45,
        'osc1.level': 0.78, 'osc1.unison': 3, 'osc1.detune': 0.12, 'osc1.spread': 0.75, 'osc1.drift': 0.14,
        'osc2.on': true, 'osc2.mode': 'wavetable', 'osc2.table': 'airChoir', 'osc2.shape': 0.5,
        'osc2.level': 0.28, 'osc2.oct': 1, 'osc2.unison': 2, 'osc2.detune': 0.12, 'osc2.spread': 0.8,
        'fm.on': true, 'fm.level': 0.68, 'fm.algo': 3, 'fm.filt': 1,
        'fm.op1.d': 2.6, 'fm.op1.s': 0.04, 'fm.op1.r': 1.2,
        'fm.op2.ratio': 3.5, 'fm.op2.level': 0.28, 'fm.op2.d': 1.1, 'fm.op2.s': 0, 'fm.op2.vel': 0.7,
        'fm.op3.level': 0.45, 'fm.op3.d': 1.8, 'fm.op3.s': 0,
        'fm.op4.ratio': 7, 'fm.op4.level': 0.22, 'fm.op4.d': 0.3, 'fm.op4.s': 0,
        'filter.on': true, 'filter.type': 'lp', 'filter.cutoff': 5400, 'filter.res': 0.1, 'filter.key': 0.4, 'filter.vel': 0.2,
        'filter2.type': 'hp', 'filter2.cutoff': 115, 'filter2.res': 0.05,
        'aenv.a': 0.001, 'aenv.d': 3.2, 'aenv.s': 0.2, 'aenv.r': 1.4,
        'amp.vel': 0.55, 'amp.level': 3.2,
        'lfo1.rate': 0.4, 'lfo1.mode': 'mono',
        'mod1.src': 'lfo1', 'mod1.dst': 'osc1.shape', 'mod1.amt': 0.12,
        'mod2.src': 'velocity', 'mod2.dst': 'filter.cutoff', 'mod2.amt': 0.18,
        'mod3.src': 'note', 'mod3.dst': 'amp.level', 'mod3.amt': -0.06,
        'chorus.on': true, 'chorus.rate': 0.4, 'chorus.depth': 0.35, 'chorus.mix': 0.22,
        'delay.on': true, 'delay.sync': '1/8D', 'delay.feedback': 0.3, 'delay.pingpong': 0.85, 'delay.tone': 0.5, 'delay.mix': 0.18,
        'reverb.on': true, 'reverb.size': 0.75, 'reverb.decay': 3.2, 'reverb.damp': 0.42, 'reverb.shimmer': 0.18, 'reverb.mix': 0.26,
        'eq.low': -1.5, 'eq.mid': -1.8, 'eq.midfreq': 3600, 'eq.high': 1.6, 'eq.air': 0.5, 'eq.bassmono': 0.72, 'comp.amount': 0.24,
      },
      macros: [
        { name: '晶光 Bell', targets: [{ id: 'fm.level', amount: 0.28 }, { id: 'osc1.shape', amount: 0.3 }, { id: 'amp.level', amount: -0.03 }] },
        { name: '空氣 Air', targets: [{ id: 'osc2.level', amount: 0.24 }, { id: 'eq.air', amount: 0.4 }, { id: 'reverb.shimmer', amount: 0.25 }] },
        { name: '餘韻 Decay', targets: [{ id: 'aenv.d', amount: 0.25 }, { id: 'aenv.r', amount: 0.2 }, { id: 'fm.op1.d', amount: 0.2 }] },
        { name: '空間 Space', targets: [{ id: 'reverb.mix', amount: 0.3 }, { id: 'delay.mix', amount: 0.26 }] },
      ],
    }),
  ),

  makeArch(
    {
      id: 'dreamy_pop_vibes',
      name: 'Dreamy Pop Vibes',
      zh: '夢幻流行顫音琴',
      role: 'bell',
      styles: ['rnb_soul', 'lofi', 'indie_pop', 'city_pop'],
      demo: 'bell',
      description: 'Dreamy pop vibraphone: physical bar model + soft silkBell sustain + classic stereo motor tremolo.',
    },
    () => ({
      params: {
        'voice.poly': 12, 'voice.spread': 0.32,
        'osc1.on': true, 'osc1.mode': 'wavetable', 'osc1.table': 'silkBell', 'osc1.shape': 0.26,
        'osc1.level': 0.36, 'osc1.unison': 2, 'osc1.detune': 0.1, 'osc1.spread': 0.65, 'osc1.drift': 0.16,
        'phys.on': true, 'phys.level': 0.72, 'phys.model': 'bar', 'phys.exciter': 'mallet',
        'phys.hardness': 0.45, 'phys.position': 0.84, 'phys.decay': 4.8, 'phys.brightness': 0.5, 'phys.inharm': 0.04,
        'phys.body': 0.42, 'phys.damp': 0.68, 'phys.spread': 0.48, 'phys.filt': 1,
        'filter.on': true, 'filter.type': 'lp', 'filter.cutoff': 4200, 'filter.res': 0.08, 'filter.key': 0.35, 'filter.vel': 0.2,
        'filter2.type': 'hp', 'filter2.cutoff': 95, 'filter2.res': 0.05,
        'aenv.a': 0.002, 'aenv.d': 6, 'aenv.s': 0.65, 'aenv.r': 1.2,
        'amp.vel': 0.58, 'amp.level': -0.5,
        'lfo1.rate': 4.6, 'lfo1.mode': 'mono',
        'mod1.src': 'lfo1', 'mod1.dst': 'phys.level', 'mod1.amt': 0.14,
        'mod2.src': 'lfo1', 'mod2.dst': 'amp.pan', 'mod2.amt': 0.12,
        'mod3.src': 'velocity', 'mod3.dst': 'phys.brightness', 'mod3.amt': 0.2,
        'mod4.src': 'note', 'mod4.dst': 'amp.level', 'mod4.amt': -0.05,
        'chorus.on': true, 'chorus.rate': 0.35, 'chorus.depth': 0.28, 'chorus.mix': 0.2,
        'reverb.on': true, 'reverb.size': 0.62, 'reverb.decay': 2.6, 'reverb.damp': 0.48, 'reverb.mix': 0.24,
        'eq.low': -0.5, 'eq.mid': -1.4, 'eq.midfreq': 3400, 'eq.high': 1.4, 'eq.air': 0.44, 'eq.bassmono': 0.65, 'comp.amount': 0.22,
      },
      macros: [
        { name: '馬達 Tremolo', targets: [{ id: 'mod1.amt', amount: 0.18 }, { id: 'mod2.amt', amount: 0.14 }, { id: 'lfo1.rate', amount: 0.08 }] },
        { name: '琴槌 Mallet', targets: [{ id: 'phys.hardness', amount: 0.32 }, { id: 'phys.brightness', amount: 0.25 }, { id: 'filter.cutoff', amount: 0.15 }] },
        { name: '光澤 Silk', targets: [{ id: 'osc1.level', amount: 0.24 }, { id: 'eq.air', amount: 0.38 }, { id: 'amp.level', amount: -0.03 }] },
        { name: '空間 Space', targets: [{ id: 'reverb.mix', amount: 0.3 }, { id: 'reverb.decay', amount: 0.16 }, { id: 'aenv.r', amount: 0.16 }] },
      ],
    }),
  ),

  // ── DRUM (2) ──
  makeArch(
    {
      id: 'tight_pop_kick',
      name: 'Tight Pop Kick',
      zh: '緊實流行大鼓',
      role: 'drum',
      styles: ['dance_pop', 'house', 'kpop_future', 'city_pop'],
      demo: 'drum',
      description: 'Punchy commercial pop kick: fast pitch-envelope sine + membrane thump + crisp click transient tuned for PHRASES.drum.',
    },
    () => ({
      params: {
        'voice.mode': 'mono', 'voice.pitch': -14, 'voice.spread': 0,
        'osc1.on': true, 'osc1.mode': 'classic', 'osc1.shape': 0.0,
        'osc1.level': 1.0, 'osc1.semi': -4, 'osc1.phase': 'reset', 'osc1.drift': 0, 'osc1.filt': 0,
        'phys.on': true, 'phys.level': 0.85, 'phys.model': 'membrane', 'phys.exciter': 'mallet',
        'phys.hardness': 0.65, 'phys.position': 0.82, 'phys.decay': 0.26, 'phys.brightness': 0.32,
        'phys.inharm': 0.85, 'phys.body': 0.6, 'phys.damp': 0.2, 'phys.spread': 0.15, 'phys.filt': 1,
        'noise.on': true, 'noise.level': 0.42, 'noise.color': 0.25, 'noise.decay': 0.008, 'noise.width': 0.1,
        'filter.on': true, 'filter.type': 'lp', 'filter.cutoff': 3200, 'filter.res': 0.18, 'filter.key': 0, 'filter.vel': 0.25,
        'aenv.a': 0, 'aenv.d': 0.34, 'aenv.s': 0, 'aenv.r': 0.34, 'aenv.curve': 0.38,
        'menv.a': 0, 'menv.d': 0.055, 'menv.s': 0, 'menv.r': 0.055, 'menv.curve': 0.15,
        'mod1.src': 'menv', 'mod1.dst': 'voice.pitch', 'mod1.amt': 0.44,
        'mod2.src': 'note', 'mod2.dst': 'voice.pitch', 'mod2.amt': -0.82,
        'mod3.src': 'velocity', 'mod3.dst': 'noise.level', 'mod3.amt': 0.25,
        'amp.vel': 0.55, 'amp.level': 5.0,
        'drive.on': true, 'drive.type': 'tube', 'drive.amount': 0.22, 'drive.tone': 0.45, 'drive.mix': 0.65,
        'eq.low': 2.0, 'eq.mid': -1.5, 'eq.midfreq': 320, 'eq.bassmono': 1.0, 'comp.amount': 0.38,
      },
      macros: [
        { name: '衝擊 Punch', targets: [{ id: 'mod1.amt', amount: 0.18 }, { id: 'noise.level', amount: 0.28 }, { id: 'filter.cutoff', amount: 0.15 }] },
        { name: '尾音 Decay', targets: [{ id: 'aenv.d', amount: 0.14 }, { id: 'aenv.r', amount: 0.14 }, { id: 'phys.decay', amount: 0.16 }] },
        { name: '飽和 Drive', targets: [{ id: 'drive.amount', amount: 0.42 }, { id: 'eq.low', amount: 0.15 }] },
        { name: '音高 Tune', targets: [{ id: 'voice.pitch', amount: 0.1 }] },
      ],
    }),
  ),

  makeArch(
    {
      id: 'crisp_pop_snare',
      name: 'Crisp Pop Snare',
      zh: '清脆流行小鼓',
      role: 'drum',
      styles: ['dance_pop', 'kpop_future', 'city_pop', 'indie_pop'],
      demo: 'drum',
      description: 'Crisp layered pop snare: resonant membrane shell + fundamental tone + tight snare wire noise + short room.',
    },
    () => ({
      params: {
        'voice.poly': 8, 'voice.pitch': -1, 'voice.spread': 0.22,
        'osc1.on': true, 'osc1.mode': 'classic', 'osc1.shape': 0.14,
        'osc1.level': 0.72, 'osc1.phase': 'reset', 'osc1.drift': 0, 'osc1.filt': 0,
        'phys.on': true, 'phys.level': 1.0, 'phys.model': 'membrane', 'phys.exciter': 'mallet',
        'phys.hardness': 0.74, 'phys.position': 0.44, 'phys.decay': 0.32, 'phys.brightness': 0.56,
        'phys.inharm': 0.9, 'phys.body': 0.42, 'phys.damp': 0.3, 'phys.spread': 0.35, 'phys.filt': 1,
        'noise.on': true, 'noise.level': 0.9, 'noise.color': -0.25, 'noise.decay': 0.2, 'noise.width': 0.65,
        'filter.on': true, 'filter.type': 'hp', 'filter.cutoff': 950, 'filter.res': 0.12, 'filter.key': 0, 'filter.vel': 0.2,
        'filter2.type': 'lp', 'filter2.cutoff': 8800, 'filter2.res': 0.05,
        'aenv.a': 0, 'aenv.d': 0.36, 'aenv.s': 0, 'aenv.r': 0.36, 'aenv.curve': 0.35,
        'menv.a': 0, 'menv.d': 0.045, 'menv.s': 0, 'menv.r': 0.045, 'menv.curve': 0.2,
        'mod1.src': 'menv', 'mod1.dst': 'voice.pitch', 'mod1.amt': 0.12,
        'mod2.src': 'note', 'mod2.dst': 'voice.pitch', 'mod2.amt': -0.78,
        'mod3.src': 'velocity', 'mod3.dst': 'noise.level', 'mod3.amt': 0.25,
        'amp.vel': 0.72, 'amp.level': 5.0,
        'drive.on': true, 'drive.type': 'soft', 'drive.amount': 0.28, 'drive.tone': 0.5, 'drive.mix': 0.65,
        'reverb.on': true, 'reverb.size': 0.38, 'reverb.decay': 1.0, 'reverb.predelay': 0.008, 'reverb.damp': 0.48, 'reverb.mix': 0.14,
        'eq.mid': 1.5, 'eq.midfreq': 220, 'eq.high': 1.8, 'eq.air': 0.32, 'eq.bassmono': 0.75, 'comp.amount': 0.45,
      },
      macros: [
        { name: '響線 Snares', targets: [{ id: 'noise.level', amount: 0.25 }, { id: 'noise.decay', amount: 0.14 }, { id: 'eq.air', amount: 0.35 }] },
        { name: '音高 Tune', targets: [{ id: 'voice.pitch', amount: 0.12 }] },
        { name: '厚度 Body', targets: [{ id: 'osc1.level', amount: 0.25 }, { id: 'phys.decay', amount: 0.14 }, { id: 'aenv.d', amount: 0.06 }] },
        { name: '空間 Room', targets: [{ id: 'reverb.mix', amount: 0.3 }, { id: 'reverb.decay', amount: 0.14 }] },
      ],
    }),
  ),
];

export const TIMBRE_ARCHETYPES = Object.freeze(ARCHETYPE_SPECS.map(s => s.meta));
export const TIMBRE_ARCHETYPE_IDS = Object.freeze(TIMBRE_ARCHETYPES.map(a => a.id));
const ARCHETYPE_BY_ID = new Map(ARCHETYPE_SPECS.map(s => [s.meta.id, s]));

// ───────────────────────── Style & Slider Shaping ─────────────────────────

const STYLE_COLORATION = {
  mandopop: { warmth: 0.56, air: 0.62, space: 0.62, width: 0.55 },
  city_pop: { warmth: 0.52, air: 0.65, width: 0.64, vintage: 0.58 },
  kpop_future: { warmth: 0.38, air: 0.72, punch: 0.7, width: 0.66 },
  rnb_soul: { warmth: 0.72, air: 0.48, vintage: 0.62, space: 0.52 },
  dance_pop: { warmth: 0.42, air: 0.66, punch: 0.75, width: 0.62 },
  indie_pop: { warmth: 0.62, air: 0.52, vintage: 0.66, space: 0.56 },
  synthwave: { warmth: 0.58, vintage: 0.74, width: 0.66, motion: 0.6 },
  lofi: { warmth: 0.78, air: 0.32, vintage: 0.82, space: 0.54 },
  house: { warmth: 0.46, punch: 0.74, width: 0.6, motion: 0.58 },
  cinematic: { warmth: 0.55, air: 0.58, space: 0.78, width: 0.72 },
  ambient: { warmth: 0.56, air: 0.6, space: 0.82, motion: 0.66 },
  pentatonic: { warmth: 0.56, air: 0.62, space: 0.65, motion: 0.55 },
  chiptune: { warmth: 0.34, punch: 0.72, air: 0.45, width: 0.42 },
};

function applyQualitativeSliders(values, role, sliders) {
  const isBass = role === 'bass';
  const isDrum = role === 'drum';

  if (sliders.warmth !== undefined) {
    const d = sliders.warmth - 0.5; // -0.5..+0.5
    nudgeNorm(values, 'eq.low', d * 0.25);
    if (values['filter.on'] && !isDrum) nudgeNorm(values, 'filter.cutoff', -d * 0.24);
    nudgeNorm(values, 'eq.high', -d * 0.14);
    if (values['drive.on']) nudgeNorm(values, 'drive.amount', d * 0.14);
  }

  if (sliders.air !== undefined) {
    const d = sliders.air - 0.5;
    if (!isBass) {
      setBounded(values, 'eq.air', clamp((values['eq.air'] ?? 0) + d * 0.65, 0, 0.85));
      nudgeNorm(values, 'eq.high', d * 0.22);
      if (values['filter.on'] && !isDrum) nudgeNorm(values, 'filter.cutoff', d * 0.22);
      if (values['reverb.on']) setBounded(values, 'reverb.shimmer', clamp((values['reverb.shimmer'] ?? 0) + d * 0.22, 0, 0.5));
    } else {
      setBounded(values, 'eq.air', clamp((values['eq.air'] ?? 0) + Math.max(0, d) * 0.2, 0, 0.25));
    }
  }

  if (sliders.punch !== undefined) {
    const d = sliders.punch - 0.5;
    setBounded(values, 'comp.amount', clamp((values['comp.amount'] ?? 0.2) + d * 0.38, 0, 0.75));
    if (values['filter.on']) nudgeNorm(values, 'filter.env', d * 0.26);
    if (!isDrum) {
      nudgeNorm(values, 'aenv.a', -d * 0.22);
      setBounded(values, 'amp.vel', clamp((values['amp.vel'] ?? 0.4) + d * 0.25, 0.12, 0.95));
    }
  }

  if (sliders.width !== undefined) {
    const d = sliders.width - 0.5;
    if (!isBass && !isDrum) {
      setBounded(values, 'voice.spread', clamp((values['voice.spread'] ?? 0.25) + d * 0.5, 0, 0.9));
      if (values['osc1.on']) setBounded(values, 'osc1.spread', clamp((values['osc1.spread'] ?? 0.6) + d * 0.45, 0.05, 1));
      if (values['osc2.on']) setBounded(values, 'osc2.spread', clamp((values['osc2.spread'] ?? 0.6) + d * 0.45, 0.05, 1));
      if (values['chorus.on']) setBounded(values, 'chorus.mix', clamp((values['chorus.mix'] ?? 0.2) + d * 0.28, 0, 0.65));
      if (values['reverb.on']) setBounded(values, 'reverb.width', clamp((values['reverb.width'] ?? 0.8) + d * 0.35, 0.2, 1));
    } else if (isBass) {
      // Keep sub phase-safe via eq.bassmono whenever width is raised on bass
      setBounded(values, 'voice.spread', clamp((values['voice.spread'] ?? 0) + Math.max(0, d) * 0.3, 0, 0.4));
      setBounded(values, 'eq.bassmono', Math.max(values['eq.bassmono'] ?? 0, 0.95));
    }
  }

  if (sliders.vintage !== undefined) {
    const d = sliders.vintage - 0.5;
    if (values['osc1.on']) setBounded(values, 'osc1.drift', clamp((values['osc1.drift'] ?? 0.15) + d * 0.36, 0, 0.65));
    if (values['osc2.on']) setBounded(values, 'osc2.drift', clamp((values['osc2.drift'] ?? 0.15) + d * 0.36, 0, 0.65));
    if (values['delay.on']) setBounded(values, 'delay.wobble', clamp((values['delay.wobble'] ?? 0.1) + d * 0.35, 0, 0.65));
    if (d > 0.1) {
      values['drive.on'] = true;
      setBounded(values, 'drive.amount', clamp((values['drive.amount'] ?? 0.1) + d * 0.2, 0, 0.45));
      setBounded(values, 'drive.mix', clamp(values['drive.mix'] ?? 0.45, 0.25, 0.65));
    }
    nudgeNorm(values, 'eq.high', -d * 0.16);
  }

  if (sliders.motion !== undefined) {
    const d = sliders.motion - 0.5;
    nudgeNorm(values, 'lfo1.rate', d * 0.18);
    if (values['chorus.on']) setBounded(values, 'chorus.depth', clamp((values['chorus.depth'] ?? 0.3) + d * 0.32, 0.05, 0.85));
    if (values['reverb.on']) setBounded(values, 'reverb.mod', clamp((values['reverb.mod'] ?? 0.3) + d * 0.35, 0.05, 0.85));
    if (values['mod1.src'] === 'lfo1' || values['mod1.src'] === 'lfo2') {
      setBounded(values, 'mod1.amt', clamp((values['mod1.amt'] ?? 0.1) + d * 0.1, -0.7, 0.7));
    }
  }

  if (sliders.space !== undefined) {
    const d = sliders.space - 0.5;
    if (!isBass && (!isDrum || values['reverb.on'] === true)) {
      values['reverb.on'] = sliders.space > 0.02;
      setBounded(values, 'reverb.mix', clamp((values['reverb.mix'] ?? 0.2) + d * 0.4, 0, 0.6));
      nudgeNorm(values, 'reverb.decay', d * 0.22);
      setBounded(values, 'reverb.size', clamp((values['reverb.size'] ?? 0.6) + d * 0.35, 0.15, 0.95));
      if (values['delay.on']) {
        setBounded(values, 'delay.mix', clamp((values['delay.mix'] ?? 0.12) + d * 0.25, 0, 0.45));
      }
    }
  }
}

function selectArchetype(archetype, role, style, seed) {
  if (archetype !== undefined) {
    return ARCHETYPE_BY_ID.get(archetype);
  }
  const rng = makeRng(seed);
  let pool = TIMBRE_ARCHETYPES;
  if (role && style) {
    const both = pool.filter(a => a.role === role && a.styles.includes(style));
    if (both.length) pool = both;
    else {
      const byRole = pool.filter(a => a.role === role);
      pool = byRole.length ? byRole : pool.filter(a => a.styles.includes(style));
    }
  } else if (role) {
    pool = pool.filter(a => a.role === role);
  } else if (style) {
    const byStyle = pool.filter(a => a.styles.includes(style));
    if (byStyle.length) pool = byStyle;
  }
  if (!pool.length) pool = TIMBRE_ARCHETYPES;
  return ARCHETYPE_BY_ID.get(pool[rng.int(0, pool.length - 1)].id);
}

// ───────────────────────── Public: designTimbre ─────────────────────────

export function designTimbre({
  archetype,
  role,
  style,
  warmth,
  air,
  punch,
  width,
  vintage,
  motion,
  space,
  seed = 42,
  title,
  project,
  index = 0,
  expectedRevision,
} = {}) {
  if (archetype !== undefined) choice(archetype, TIMBRE_ARCHETYPE_IDS, 'archetype');
  if (role !== undefined) choice(role, TIMBRE_ROLES, 'role');
  if (style !== undefined) choice(style, TIMBRE_STYLE_IDS, 'style');
  const sliderInput = { warmth, air, punch, width, vintage, motion, space };
  for (const [k, v] of Object.entries(sliderInput)) {
    if (v !== undefined) bounded(v, 0, 1, k);
  }
  bounded(seed, 1, 4294967295, 'seed', true);
  if (title !== undefined) text(title, 'title');
  bounded(index, 0, 7, 'index', true);

  const spec = selectArchetype(archetype, role, style, seed);
  const meta = spec.meta;
  const built = spec.build();
  const values = { ...DEFAULTS, ...(built.params || {}) };
  const rng = makeRng(seed);

  // Subtle style coloration (blended gently with explicit user sliders)
  const stylePreset = style ? STYLE_COLORATION[style] : null;
  const effectiveSliders = {};
  for (const key of Object.keys(sliderInput)) {
    if (sliderInput[key] !== undefined) effectiveSliders[key] = sliderInput[key];
    else if (stylePreset && stylePreset[key] !== undefined) {
      effectiveSliders[key] = 0.5 + (stylePreset[key] - 0.5) * 0.45;
    }
  }
  applyQualitativeSliders(values, meta.role, effectiveSliders);

  // Gentle seeded micro-variation that preserves LUFS / headroom / macro safety
  const micro = (amt) => rng.tri() * amt;
  if (values['osc1.on'] && meta.role !== 'drum') {
    nudgeNorm(values, 'osc1.shape', micro(0.025));
    setBounded(values, 'osc1.fine', clamp((values['osc1.fine'] ?? 0) + micro(2.5), -20, 20));
  }
  if (values['filter.on'] && meta.role !== 'drum') {
    nudgeNorm(values, 'filter.cutoff', micro(0.02));
  }
  if (values['reverb.on']) {
    setBounded(values, 'reverb.mix', clamp((values['reverb.mix'] ?? 0.2) + micro(0.015), 0, 0.7));
  }

  const patch = finalizePatch(title || meta.name, meta.role, values, built.macros);

  let updatedProject;
  if (project !== undefined) {
    updatedProject = edited(
      project,
      p => {
        const t = track(p, index);
        t.patch = copy(patch);
      },
      expectedRevision,
    );
  } else {
    const p = createProject({ title: title || meta.name, kind: 'sound', seed, patch });
    p.tracks[0].role = meta.role;
    updatedProject = applyPhrase(p, meta.demo || DEMO_FOR_CATEGORY[meta.role] || 'keys', 0, { macroRides: true });
  }

  const summary = `Designed "${meta.name}" (${meta.zh}, role=${meta.role}${style ? `, style=${style}` : ''}) with 3-layer architecture and 4 calibrated macros.`;
  return {
    project: updatedProject,
    patch,
    archetype: {
      id: meta.id,
      name: meta.name,
      zh: meta.zh,
      role: meta.role,
      styles: [...meta.styles],
      description: meta.description,
      demo: meta.demo,
    },
    summary,
  };
}

// ───────────────────────── Semantic Layering Recipes ─────────────────────────

function applyLayerRecipe(values, layer, slot, amount, role) {
  const a = clamp(amount, 0, 1);
  const lvl = (base, span) => r4(clamp(base + a * span, 0.05, 0.95));

  resetEngineSlot(values, slot);
  values[`${slot}.on`] = true;

  if (layer === 'air_shimmer') {
    if (slot === 'osc2') {
      Object.assign(values, {
        'osc2.mode': 'wavetable', 'osc2.table': 'airChoir', 'osc2.shape': r4(0.38 + a * 0.25),
        'osc2.oct': 1, 'osc2.unison': 3, 'osc2.detune': 0.14, 'osc2.spread': 0.85, 'osc2.drift': 0.2,
        'osc2.filt': 0.45, 'osc2.level': lvl(0.14, 0.28),
      });
    } else if (slot === 'fm') {
      Object.assign(values, {
        'fm.algo': 5, 'fm.oct': 1, 'fm.filt': 0.3, 'fm.level': lvl(0.16, 0.26),
        'fm.op1.level': 0.85, 'fm.op1.a': 0.08, 'fm.op1.d': 3.5, 'fm.op1.s': 0.65, 'fm.op1.r': 1.2,
        'fm.op2.ratio': 2, 'fm.op2.level': 0.25, 'fm.op3.ratio': 3, 'fm.op3.level': 0.2,
        'fm.op4.ratio': 5, 'fm.op4.level': r4(0.15 + a * 0.2),
      });
    } else {
      Object.assign(values, {
        'noise.color': 0.65, 'noise.decay': 0, 'noise.width': 0.85, 'noise.filt': 0.4,
        'noise.level': lvl(0.04, 0.12),
      });
    }
    setBounded(values, 'eq.air', Math.max(values['eq.air'] ?? 0, r4(0.18 + a * 0.28)));
  } else if (layer === 'sub_anchor') {
    if (slot === 'osc2' || slot === 'osc1') {
      Object.assign(values, {
        [`${slot}.mode`]: 'classic', [`${slot}.shape`]: 0.0, [`${slot}.oct`]: -1,
        [`${slot}.unison`]: 1, [`${slot}.pan`]: 0, [`${slot}.phase`]: 'reset',
        [`${slot}.drift`]: 0.05, [`${slot}.filt`]: 0, [`${slot}.level`]: lvl(0.22, 0.36),
      });
    } else {
      Object.assign(values, {
        'fm.algo': 1, 'fm.oct': -1, 'fm.filt': 0, 'fm.pan': 0, 'fm.level': lvl(0.24, 0.34),
        'fm.op1.level': 1.0, 'fm.op2.level': 0.08, 'fm.op3.level': 0, 'fm.op4.level': 0,
      });
    }
    setBounded(values, 'eq.bassmono', Math.max(values['eq.bassmono'] ?? 0, 0.85));
  } else if (layer === 'attack_transient') {
    if (slot === 'noise') {
      Object.assign(values, {
        'noise.color': 0.28, 'noise.decay': r4(0.012 + a * 0.018), 'noise.width': 0.35,
        'noise.filt': 0.5, 'noise.level': lvl(0.1, 0.28),
      });
    } else if (slot === 'phys') {
      Object.assign(values, {
        'phys.model': 'bar', 'phys.exciter': 'mallet', 'phys.hardness': r4(0.6 + a * 0.3),
        'phys.decay': 0.14, 'phys.brightness': 0.65, 'phys.inharm': 0.15, 'phys.filt': 1,
        'phys.level': lvl(0.2, 0.35),
      });
    } else {
      Object.assign(values, {
        'fm.algo': 3, 'fm.filt': 0.6, 'fm.level': lvl(0.2, 0.32),
        'fm.op1.d': 0.08, 'fm.op1.s': 0, 'fm.op1.r': 0.06,
        'fm.op2.ratio': 3, 'fm.op2.level': 0.45, 'fm.op2.d': 0.04, 'fm.op2.s': 0,
        'fm.op4.ratio': 7, 'fm.op4.level': 0.35, 'fm.op4.d': 0.03, 'fm.op4.s': 0,
      });
    }
  } else if (layer === 'velvet_pad') {
    if (slot === 'osc2' || slot === 'osc1') {
      Object.assign(values, {
        [`${slot}.mode`]: 'wavetable', [`${slot}.table`]: slot === 'osc2' ? 'airChoir' : 'modernSaw',
        [`${slot}.shape`]: 0.26, [`${slot}.unison`]: 4, [`${slot}.detune`]: 0.2,
        [`${slot}.spread`]: 0.85, [`${slot}.drift`]: 0.24, [`${slot}.filt`]: 0.85,
        [`${slot}.level`]: lvl(0.2, 0.34),
      });
    } else {
      Object.assign(values, {
        'fm.algo': 5, 'fm.filt': 0.8, 'fm.level': lvl(0.2, 0.32),
        'fm.op1.a': 0.18, 'fm.op1.d': 3.0, 'fm.op1.s': 0.75, 'fm.op1.r': 1.4,
        'fm.op2.detune': 5, 'fm.op2.level': 0.7, 'fm.op3.detune': -5, 'fm.op3.level': 0.7,
        'fm.op4.level': 0.16,
      });
    }
  } else if (layer === 'fm_bell_top') {
    if (slot === 'fm') {
      Object.assign(values, {
        'fm.algo': 3, 'fm.oct': 1, 'fm.filt': 0.4, 'fm.level': lvl(0.2, 0.34),
        'fm.op1.level': 0.9, 'fm.op1.d': 2.2, 'fm.op1.s': 0, 'fm.op1.r': 0.7,
        'fm.op2.ratio': 3.5, 'fm.op2.level': 0.34, 'fm.op2.d': 0.8, 'fm.op2.s': 0,
        'fm.op3.level': 0.45, 'fm.op3.d': 1.5, 'fm.op3.s': 0,
        'fm.op4.ratio': 14, 'fm.op4.level': 0.24, 'fm.op4.d': 0.25, 'fm.op4.s': 0,
      });
    } else if (slot === 'osc2') {
      Object.assign(values, {
        'osc2.mode': 'wavetable', 'osc2.table': 'silkBell', 'osc2.shape': r4(0.35 + a * 0.3),
        'osc2.oct': 1, 'osc2.unison': 2, 'osc2.detune': 0.12, 'osc2.spread': 0.65,
        'osc2.level': lvl(0.18, 0.3),
      });
    } else {
      Object.assign(values, {
        'phys.model': 'bell', 'phys.exciter': 'mallet', 'phys.oct': 1,
        'phys.hardness': 0.62, 'phys.decay': 2.5, 'phys.brightness': 0.6, 'phys.inharm': 0.12,
        'phys.level': lvl(0.18, 0.32),
      });
    }
  } else if (layer === 'vocal_breath') {
    if (slot === 'noise') {
      Object.assign(values, {
        'noise.color': 0.35, 'noise.decay': 0.65, 'noise.width': 0.75, 'noise.filt': 0.7,
        'noise.level': lvl(0.06, 0.14),
      });
    } else if (slot === 'osc2') {
      Object.assign(values, {
        'osc2.mode': 'wavetable', 'osc2.table': 'airChoir', 'osc2.shape': 0.45,
        'osc2.unison': 3, 'osc2.detune': 0.14, 'osc2.spread': 0.75, 'osc2.drift': 0.2,
        'osc2.level': lvl(0.18, 0.32),
      });
    } else {
      Object.assign(values, {
        'phys.model': 'string', 'phys.exciter': 'breath', 'phys.pressure': 0.52,
        'phys.brightness': 0.58, 'phys.decay': 2.2, 'phys.filt': 0.8,
        'phys.level': lvl(0.18, 0.3),
      });
    }
  } else if (layer === 'analog_body') {
    if (slot === 'osc1' || slot === 'osc2') {
      Object.assign(values, {
        [`${slot}.mode`]: 'wavetable', [`${slot}.table`]: 'modernSaw', [`${slot}.shape`]: 0.24,
        [`${slot}.fine`]: slot === 'osc2' ? 6 : 0, [`${slot}.unison`]: 2, [`${slot}.detune`]: 0.14,
        [`${slot}.spread`]: 0.6, [`${slot}.drift`]: 0.26, [`${slot}.level`]: lvl(0.24, 0.36),
      });
    } else {
      Object.assign(values, {
        'fm.algo': 1, 'fm.feedback': 0.24, 'fm.filt': 1, 'fm.level': lvl(0.22, 0.34),
        'fm.op1.level': 0.9, 'fm.op2.ratio': 1, 'fm.op2.level': 0.26, 'fm.op3.level': 0.15,
      });
    }
  } else if (layer === 'octave_sparkle') {
    if (slot === 'osc2') {
      Object.assign(values, {
        'osc2.mode': 'wavetable', 'osc2.table': 'silkBell', 'osc2.shape': r4(0.4 + a * 0.3),
        'osc2.oct': 1, 'osc2.unison': 3, 'osc2.detune': 0.16, 'osc2.spread': 0.8, 'osc2.drift': 0.16,
        'osc2.level': lvl(0.16, 0.28),
      });
    } else if (slot === 'fm') {
      Object.assign(values, {
        'fm.algo': 6, 'fm.oct': 1, 'fm.filt': 0.5, 'fm.level': lvl(0.18, 0.3),
        'fm.op1.level': 0.8, 'fm.op1.d': 1.4, 'fm.op2.ratio': 2, 'fm.op2.level': 0.5,
        'fm.op3.ratio': 3, 'fm.op3.level': 0.6, 'fm.op4.ratio': 5, 'fm.op4.level': 0.24,
      });
    } else {
      Object.assign(values, {
        'phys.model': 'glass', 'phys.exciter': 'mallet', 'phys.oct': 1,
        'phys.hardness': 0.55, 'phys.decay': 2.0, 'phys.brightness': 0.72, 'phys.inharm': 0.08,
        'phys.level': lvl(0.16, 0.28),
      });
    }
  }

  // Gentle loudness compensation so adding a layer does not clip
  const curAmp = Number(values['amp.level'] ?? 0);
  const compDb = role === 'bass' && layer === 'sub_anchor' ? -1.0 * a : -1.4 * a;
  setBounded(values, 'amp.level', r4(clamp(curAmp + compDb, -36, 6)));
}

// ───────────────────────── Public: layerTimbre ─────────────────────────

function extractTargetPatch(project, index, patch, expectedRevision) {
  if (patch !== undefined) return validatePatch(copy(patch));
  validateProject(project);
  if (expectedRevision !== undefined && expectedRevision !== project.revision) {
    fail('REVISION_CONFLICT', 'Expected ' + expectedRevision + ', current ' + project.revision);
  }
  return validatePatch(copy(track(project, index).patch));
}

export function layerTimbre({
  project,
  index = 0,
  patch,
  expectedRevision,
  layer,
  amount = 0.5,
  overwrite = false,
} = {}) {
  const hasProject = project !== undefined;
  const hasPatch = patch !== undefined;
  if (hasProject === hasPatch) {
    fail('INVALID_ARGUMENT', 'Provide exactly one of project or patch');
  }
  choice(layer, TIMBRE_LAYER_IDS, 'layer');
  bounded(amount, 0, 1, 'amount');
  bool(overwrite, 'overwrite');
  if (hasProject) bounded(index, 0, 7, 'index', true);

  const sourcePatch = extractTargetPatch(project, index, patch, expectedRevision);
  const effectiveRole = inferRole(undefined, sourcePatch, project, index);
  const beforeFull = fullParamsOf(sourcePatch);
  const layerSpec = TIMBRE_LAYERS.find(l => l.id === layer);

  let slotUsed = null;
  let replacedSlot = null;
  for (const candidate of layerSpec.slots) {
    if (!isSlotActive(beforeFull, candidate)) {
      slotUsed = candidate;
      break;
    }
  }

  if (!slotUsed) {
    if (!overwrite) {
      throw new CreationError(
        'ENGINE_SLOT_BUSY',
        `All compatible slots for layer "${layer}" are currently active (${layerSpec.slots.join(', ')}). Pass overwrite=true to replace ${layerSpec.slots[0]}.`,
      );
    }
    slotUsed = layerSpec.slots[0];
    replacedSlot = layerSpec.slots[0];
  }

  const nextValues = { ...beforeFull };
  applyLayerRecipe(nextValues, layer, slotUsed, amount, effectiveRole);
  const nextPatch = finalizePatch(sourcePatch.name || 'Layered Timbre', sourcePatch.category, nextValues, sourcePatch.macros || []);
  const afterFull = fullParamsOf(nextPatch);

  const changes = {};
  for (const p of PARAMS) {
    if (p.scope === 'global') continue;
    if (beforeFull[p.id] !== afterFull[p.id]) {
      changes[p.id] = { from: beforeFull[p.id], to: afterFull[p.id] };
    }
  }

  let updatedProject;
  if (hasProject) {
    updatedProject = edited(
      project,
      p => {
        track(p, index).patch = copy(nextPatch);
      },
      expectedRevision,
    );
  }

  const summary = replacedSlot
    ? `Replaced occupied slot "${replacedSlot}" with "${layer}" (${layerSpec.zh}) at amount=${amount}.`
    : `Added "${layer}" (${layerSpec.zh}) into free slot "${slotUsed}" at amount=${amount}.`;

  return {
    ...(hasProject ? { project: updatedProject } : {}),
    patch: nextPatch,
    layer,
    slotUsed,
    replacedSlot,
    changes,
    summary,
  };
}

// ───────────────────────── Public: polishTimbre ─────────────────────────

function estimateAnalyticalGainDelta(values, role) {
  let activeEnergy = 0;
  for (const slot of ['osc1', 'osc2', 'fm', 'phys', 'noise']) {
    if (values[`${slot}.on`] && Number(values[`${slot}.level`]) > 0.01) {
      const u = (slot === 'osc1' || slot === 'osc2') ? Math.max(1, Number(values[`${slot}.unison`] || 1)) : 1;
      const lvl = Number(values[`${slot}.level`]);
      activeEnergy += lvl * lvl * (1 + 0.15 * Math.log2(u));
    }
  }
  const driveBoost = values['drive.on'] ? (Number(values['drive.amount'] || 0) * Number(values['drive.mix'] ?? 1)) * 2.5 : 0;
  const compGain = Number(values['comp.amount'] || 0) * 1.2;
  const estDb = activeEnergy > 0 ? 10 * Math.log10(activeEnergy) + driveBoost - compGain : 0;
  const targetOffset = role === 'bass' || role === 'drum' ? -1.5 : -4.2;
  const desiredLevel = clamp(targetOffset - estDb * 0.55, -14, 4);
  const curLevel = Number(values['amp.level'] ?? 0);
  const delta = r4(clamp(desiredLevel - curLevel, -12, 12));
  if (Math.abs(delta) < 0.1) return 0;
  setBounded(values, 'amp.level', r4(clamp(curLevel + delta, -36, 6)));
  return delta;
}

function findFreeModSlot(values) {
  for (let i = 1; i <= 8; i++) {
    if (values[`mod${i}.src`] === 'none' || values[`mod${i}.dst`] === 'none' || Math.abs(values[`mod${i}.amt`]) < 1e-4) {
      return i;
    }
  }
  return null;
}

export async function polishTimbre(
  {
    project,
    index = 0,
    patch,
    expectedRevision,
    role,
    target = 'pop_gloss',
    amount = 0.7,
    calibrate = true,
  } = {},
  acousticCalibrator,
) {
  const hasProject = project !== undefined;
  const hasPatch = patch !== undefined;
  if (hasProject === hasPatch) {
    fail('INVALID_ARGUMENT', 'Provide exactly one of project or patch');
  }
  if (role !== undefined) choice(role, TIMBRE_ROLES, 'role');
  choice(target, POLISH_TARGET_IDS, 'target');
  bounded(amount, 0, 1, 'amount');
  bool(calibrate, 'calibrate');
  if (hasProject) bounded(index, 0, 7, 'index', true);

  const sourcePatch = extractTargetPatch(project, index, patch, expectedRevision);
  const effectiveRole = inferRole(role, sourcePatch, project, index);
  const beforeFull = fullParamsOf(sourcePatch);
  const values = { ...beforeFull };
  const a = clamp(amount, 0, 1);

  const isBass = effectiveRole === 'bass';
  const isDrum = effectiveRole === 'drum';
  const isFx = effectiveRole === 'fx';

  // 1. Low-end HPF cleanup on non-bass / non-drum / non-fx patches
  if (!isBass && !isDrum && !isFx && values['filter2.type'] === 'off') {
    const hpfHz = effectiveRole === 'keys' ? 80 : effectiveRole === 'pad' || effectiveRole === 'strings' ? 95 : 115;
    setBounded(values, 'filter2.type', 'hp');
    setBounded(values, 'filter2.cutoff', hpfHz);
    setBounded(values, 'filter2.res', 0.05);
  }

  // 2. Low-end mono lock (eq.bassmono) for bass or wide stereo patches
  const isWide =
    values['voice.spread'] > 0.15 ||
    (values['osc1.on'] && values['osc1.unison'] > 1) ||
    (values['osc2.on'] && values['osc2.unison'] > 1) ||
    values['chorus.on'] ||
    (values['reverb.on'] && values['reverb.mix'] > 0.1);

  if (isBass) {
    setBounded(values, 'eq.bassmono', Math.max(values['eq.bassmono'] ?? 0, r4(0.75 + 0.25 * a)));
  } else if (isWide) {
    const bmTarget = target === 'club_punch' ? 0.85 : target === 'ethereal_wide' ? 0.78 : 0.65;
    setBounded(values, 'eq.bassmono', Math.max(values['eq.bassmono'] ?? 0, r4(bmTarget * a)));
  }

  // 3. 2.5-5 kHz harshness taming when bright, driven, or FM-rich
  const isBrightOrDriven =
    !values['filter.on'] ||
    values['filter.cutoff'] > 3200 ||
    (values['drive.on'] && values['drive.amount'] > 0.15) ||
    values['fm.on'] ||
    values['filter.res'] > 0.45;
  if (!isDrum && isBrightOrDriven && values['eq.mid'] >= -0.5) {
    const cutDb = target === 'warm_analog' || target === 'intimate_ballad' ? -2.4 * a : -1.6 * a;
    setBounded(values, 'eq.midfreq', target === 'warm_analog' ? 3200 : 3500);
    setBounded(values, 'eq.mid', r4(clamp(cutDb, -6, 0)));
  }

  // 4. Target-tuned eq.air, comp.amount, tone, and space
  if (target === 'pop_gloss') {
    if (!isBass) {
      setBounded(values, 'eq.air', Math.max(values['eq.air'] ?? 0, r4(0.36 * a)));
      setBounded(values, 'eq.high', r4(clamp((values['eq.high'] ?? 0) + 1.0 * a, -6, 6)));
    }
    setBounded(values, 'comp.amount', Math.max(values['comp.amount'] ?? 0, r4(0.28 * a)));
  } else if (target === 'warm_analog') {
    if (!isBass) setBounded(values, 'eq.air', Math.max(values['eq.air'] ?? 0, r4(0.18 * a)));
    setBounded(values, 'eq.high', r4(clamp((values['eq.high'] ?? 0) - 0.8 * a, -6, 6)));
    if (!values['drive.on']) {
      values['drive.on'] = true;
      setBounded(values, 'drive.type', 'tube');
      setBounded(values, 'drive.amount', r4(0.16 * a));
      setBounded(values, 'drive.mix', 0.4);
    }
    if (values['osc1.on']) setBounded(values, 'osc1.drift', Math.max(values['osc1.drift'] ?? 0, r4(0.22 * a)));
    setBounded(values, 'comp.amount', Math.max(values['comp.amount'] ?? 0, r4(0.26 * a)));
  } else if (target === 'intimate_ballad') {
    if (!isBass) setBounded(values, 'eq.air', Math.max(values['eq.air'] ?? 0, r4(0.26 * a)));
    setBounded(values, 'comp.amount', Math.max(values['comp.amount'] ?? 0, r4(0.2 * a)));
    if (values['reverb.on']) setBounded(values, 'reverb.damp', Math.max(values['reverb.damp'] ?? 0.5, 0.54));
    if (values['filter.on'] && values['filter.cutoff'] > 5500) {
      nudgeNorm(values, 'filter.cutoff', -0.08 * a);
    }
  } else if (target === 'club_punch') {
    if (!isBass) setBounded(values, 'eq.air', Math.max(values['eq.air'] ?? 0, r4(0.3 * a)));
    setBounded(values, 'comp.amount', Math.max(values['comp.amount'] ?? 0, r4(0.42 * a)));
    setBounded(values, 'eq.bassmono', Math.max(values['eq.bassmono'] ?? 0, 0.85));
    if (values['filter.on'] && !isDrum) nudgeNorm(values, 'filter.env', 0.1 * a);
  } else if (target === 'ethereal_wide') {
    if (!isBass && !isDrum) {
      setBounded(values, 'eq.air', Math.max(values['eq.air'] ?? 0, r4(0.4 * a)));
      setBounded(values, 'voice.spread', Math.max(values['voice.spread'] ?? 0, r4(0.38 * a)));
      values['reverb.on'] = true;
      setBounded(values, 'reverb.width', Math.max(values['reverb.width'] ?? 0.8, 0.92));
      setBounded(values, 'reverb.shimmer', Math.max(values['reverb.shimmer'] ?? 0, r4(0.2 * a)));
      setBounded(values, 'reverb.mix', Math.max(values['reverb.mix'] ?? 0.2, r4(0.28 * a)));
    }
    setBounded(values, 'comp.amount', Math.max(values['comp.amount'] ?? 0, r4(0.22 * a)));
  }

  // 5. Expressive dynamics / motion life when patch is overly static
  if (values['amp.vel'] < 0.15 && effectiveRole !== 'pad' && effectiveRole !== 'fx') {
    setBounded(values, 'amp.vel', r4(0.15 + 0.25 * a));
  }
  if (!isDrum && values['osc1.on'] && values['osc1.drift'] < 0.08) {
    setBounded(values, 'osc1.drift', r4(0.15 * a));
  }
  if (!isDrum && values['filter.on'] && values['filter.key'] < 0.15) {
    setBounded(values, 'filter.key', 0.3);
  }
  const hasAnyMod = [1, 2, 3, 4, 5, 6, 7, 8].some(
    i => values[`mod${i}.src`] !== 'none' && values[`mod${i}.dst`] !== 'none' && Math.abs(values[`mod${i}.amt`]) > 1e-4,
  );
  if (!hasAnyMod) {
    const slotIdx = findFreeModSlot(values);
    if (slotIdx !== null) {
      values[`mod${slotIdx}.src`] = 'lfo1';
      values[`mod${slotIdx}.dst`] = values['filter.on'] ? 'filter.cutoff' : 'amp.pan';
      values[`mod${slotIdx}.amt`] = 0.08;
    }
  }

  let polishedPatch = finalizePatch(sourcePatch.name || 'Polished Timbre', sourcePatch.category, values, sourcePatch.macros || []);
  let calibration;

  if (calibrate && typeof acousticCalibrator === 'function') {
    const cal = await acousticCalibrator(polishedPatch, { role: effectiveRole });
    if (cal && cal.patch) polishedPatch = validatePatch(copy(cal.patch));
    calibration = {
      mode: cal?.mode || 'acoustic',
      beforeLufs: cal?.beforeLufs ?? null,
      afterLufs: cal?.afterLufs ?? null,
      peakDbFS: cal?.peakDbFS ?? null,
      gainDeltaDb: cal?.gainDeltaDb ?? 0,
      applied: Boolean(cal?.applied),
      ...(cal?.converged !== undefined ? { converged: Boolean(cal.converged) } : {}),
    };
  } else if (calibrate) {
    const analyticalValues = fullParamsOf(polishedPatch);
    const gainDeltaDb = estimateAnalyticalGainDelta(analyticalValues, effectiveRole);
    polishedPatch = finalizePatch(polishedPatch.name, polishedPatch.category, analyticalValues, polishedPatch.macros || []);
    calibration = {
      mode: 'analytical-fallback',
      applied: true,
      gainDeltaDb,
      note: 'Analytical estimate used (no offline renderer).',
    };
  } else {
    calibration = {
      mode: 'skipped',
      applied: false,
    };
  }

  const afterFull = fullParamsOf(polishedPatch);
  const changes = {};
  for (const p of PARAMS) {
    if (p.scope === 'global') continue;
    if (beforeFull[p.id] !== afterFull[p.id]) {
      changes[p.id] = { from: beforeFull[p.id], to: afterFull[p.id] };
    }
  }

  let updatedProject;
  if (hasProject) {
    updatedProject = edited(
      project,
      p => {
        track(p, index).patch = copy(polishedPatch);
      },
      expectedRevision,
    );
  }

  const summary = `Polished "${polishedPatch.name}" for role=${effectiveRole} with target=${target} (calibration=${calibration.mode}).`;
  return {
    ...(hasProject ? { project: updatedProject } : {}),
    patch: polishedPatch,
    role: effectiveRole,
    target,
    changes,
    calibration,
    summary,
  };
}

// ───────────────────────── Public: timbreCatalog ─────────────────────────

export function timbreCatalog() {
  return {
    timbreArchetypes: TIMBRE_ARCHETYPES.map(a => ({ ...a, styles: [...a.styles] })),
    timbreStyles: TIMBRE_STYLES,
    timbreLayers: TIMBRE_LAYERS,
    polishTargets: POLISH_TARGETS,
  };
}
