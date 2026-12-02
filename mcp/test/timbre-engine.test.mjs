import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  TIMBRE_STYLES,
  TIMBRE_STYLE_IDS,
  TIMBRE_ROLES,
  TIMBRE_ARCHETYPES,
  TIMBRE_ARCHETYPE_IDS,
  TIMBRE_LAYERS,
  TIMBRE_LAYER_IDS,
  POLISH_TARGETS,
  POLISH_TARGET_IDS,
  designTimbre,
  layerTimbre,
  polishTimbre,
  timbreCatalog,
} from '../../src/creation/timbre-engine.js';
import { catalog } from '../../src/creation/compose.js';
import { createProject, validateProject, validatePatch, CreationError } from '../../src/creation/project.js';
import { STYLE_IDS } from '../../src/demo/generator.js';
import { DEFAULTS } from '../../src/dsp/params.js';
import { wavetableStats } from '../../src/dsp/engines/wavetables.js';
import { inspectTimbreAcoustic, calibratePatchLoudness } from '../../src/creation/timbre-analysis.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');

test('timbre-engine.js maintains pure ES module and zero-Synth / zero-wavetable Cloudflare isolation', async () => {
  const src = await fs.readFile(path.join(ROOT, 'src/creation/timbre-engine.js'), 'utf8');
  assert.doesNotMatch(src, /from\s+['"]node:|require\s*\(/);
  assert.doesNotMatch(src, /\bMath\.random\s*\(/);
  assert.doesNotMatch(src, /\b(window|document|process)\s*[.[]/);
  assert.doesNotMatch(src, /timbre-analysis\.js|dsp\/synth\.js|\brenderOffline\b|\bnew\s+Synth\b/);

  // Before any acoustic inspection runs, pure creation calls must not generate any wavetables.
  const cat = timbreCatalog();
  assert.equal(cat.timbreArchetypes.length, 28);
  const designed = designTimbre({ archetype: 'silk_air_pad', seed: 42 });
  const layered = layerTimbre({ patch: designed.patch, layer: 'fm_bell_top', amount: 0.5 });
  const polished = await polishTimbre({ patch: layered.patch, target: 'pop_gloss', calibrate: true });
  assert.equal(polished.calibration.mode, 'analytical-fallback');
  assert.equal(wavetableStats().generated, 0);
});

test('timbre catalogs expose exact 13 styles, 28 archetypes across 8 roles, 8 layers, and 5 polish targets', () => {
  assert.equal(TIMBRE_STYLES.length, 13);
  assert.equal(TIMBRE_STYLE_IDS.length, 13);
  for (const popStyle of ['mandopop', 'city_pop', 'kpop_future', 'rnb_soul', 'dance_pop', 'indie_pop']) {
    assert.ok(TIMBRE_STYLE_IDS.includes(popStyle), `missing pop style ${popStyle}`);
  }
  for (const nativeStyle of STYLE_IDS) {
    assert.ok(TIMBRE_STYLE_IDS.includes(nativeStyle), `missing native style ${nativeStyle}`);
  }

  assert.deepEqual(TIMBRE_ROLES, ['keys', 'pad', 'lead', 'pluck', 'bass', 'strings', 'bell', 'drum']);
  assert.equal(TIMBRE_ARCHETYPES.length, 28);
  assert.equal(TIMBRE_ARCHETYPE_IDS.length, 28);
  assert.equal(new Set(TIMBRE_ARCHETYPE_IDS).size, 28);

  const expectedCounts = { keys: 5, pad: 4, lead: 4, pluck: 4, bass: 4, strings: 3, bell: 2, drum: 2 };
  for (const [role, count] of Object.entries(expectedCounts)) {
    assert.equal(TIMBRE_ARCHETYPES.filter(a => a.role === role).length, count, `unexpected archetype count for ${role}`);
  }

  assert.equal(TIMBRE_LAYERS.length, 8);
  assert.deepEqual(
    Object.fromEntries(TIMBRE_LAYERS.map(l => [l.id, l.slots])),
    {
      air_shimmer: ['osc2', 'fm', 'noise'],
      sub_anchor: ['osc2', 'osc1', 'fm'],
      attack_transient: ['noise', 'phys', 'fm'],
      velvet_pad: ['osc2', 'osc1', 'fm'],
      fm_bell_top: ['fm', 'osc2', 'phys'],
      vocal_breath: ['noise', 'osc2', 'phys'],
      analog_body: ['osc1', 'osc2', 'fm'],
      octave_sparkle: ['osc2', 'fm', 'phys'],
    },
  );

  assert.equal(POLISH_TARGETS.length, 5);
  assert.deepEqual(POLISH_TARGET_IDS, ['pop_gloss', 'warm_analog', 'intimate_ballad', 'club_punch', 'ethereal_wide']);
});

test('all 28 pop archetypes design, validate, and pass acoustic inspection (-23..-15 LUFS, <= -0.5 dBFS, safe macros)', () => {
  for (const arch of TIMBRE_ARCHETYPES) {
    const res = designTimbre({ archetype: arch.id, seed: 42 });
    validateProject(res.project);
    validatePatch(res.patch);
    assert.equal(res.archetype.id, arch.id);
    assert.ok(res.project.tracks[0].events.length > 0, `${arch.id} audition project should have events`);

    const audit = inspectTimbreAcoustic(res.patch, { role: arch.role, sampleRate: 24000, seed: 42 });
    assert.equal(audit.metrics.nonFiniteCount, 0, `${arch.id} emitted non-finite samples`);
    assert.notEqual(audit.verdict, 'issues_found', `${arch.id} verdict=${audit.verdict} issues=${JSON.stringify(audit.issues)}`);
    assert.ok(
      audit.metrics.lufs !== null && audit.metrics.lufs >= -23 && audit.metrics.lufs <= -15,
      `${arch.id} LUFS=${audit.metrics.lufs} outside -23..-15`,
    );
    assert.ok(
      audit.metrics.peakDbFS <= -0.5,
      `${arch.id} peakDbFS=${audit.metrics.peakDbFS} exceeds -0.5 dBFS`,
    );
    assert.equal(audit.macroSafety.allSafe, true, `${arch.id} unsafe macros: ${JSON.stringify(audit.macroSafety.macros)}`);
    assert.equal(audit.macroSafety.allAudible, true, `${arch.id} inaudible macros: ${JSON.stringify(audit.macroSafety.macros)}`);
  }
});

test('designTimbre is deterministic, responds to qualitative sliders, updates projects, and resolves pop & native styles', () => {
  const a = designTimbre({ role: 'pad', style: 'mandopop', warmth: 0.7, air: 0.8, space: 0.6, seed: 77 });
  const b = designTimbre({ role: 'pad', style: 'mandopop', warmth: 0.7, air: 0.8, space: 0.6, seed: 77 });
  assert.deepEqual(a, b);

  const darkDry = designTimbre({ archetype: 'future_pop_warm_pad', warmth: 0.9, air: 0.1, width: 0.1, space: 0.05, seed: 42 });
  const brightWide = designTimbre({ archetype: 'future_pop_warm_pad', warmth: 0.1, air: 0.95, width: 0.95, space: 0.9, seed: 42 });

  const pDark = { ...DEFAULTS, ...darkDry.patch.params };
  const pBright = { ...DEFAULTS, ...brightWide.patch.params };
  assert.ok(pBright['eq.air'] > pDark['eq.air'], 'air slider should raise eq.air');
  assert.ok(pBright['filter.cutoff'] > pDark['filter.cutoff'], 'bright/air should raise filter.cutoff');
  assert.ok(pBright['voice.spread'] > pDark['voice.spread'], 'width slider should raise voice.spread');
  assert.ok(pBright['reverb.mix'] > pDark['reverb.mix'], 'space slider should raise reverb.mix');

  for (const style of ['mandopop', 'city_pop', 'lofi', 'synthwave']) {
    const styled = designTimbre({ style, seed: 12 });
    validateProject(styled.project);
    assert.ok(TIMBRE_ARCHETYPE_IDS.includes(styled.archetype.id));
  }

  // Updating an existing project track in-place respects expectedRevision
  const baseProj = createProject({ title: 'Track Update Test', seed: 10 });
  const updated = designTimbre({ project: baseProj, index: 0, archetype: 'city_pop_ep', expectedRevision: 0 });
  assert.equal(updated.project.revision, 1);
  assert.equal(updated.project.tracks[0].patch.name, updated.patch.name);
  assert.throws(
    () => designTimbre({ project: updated.project, index: 0, archetype: 'city_pop_ep', expectedRevision: 0 }),
    err => err instanceof CreationError && err.code === 'REVISION_CONFLICT',
  );
});

test('layerTimbre auto-selects free compatible slot, throws ENGINE_SLOT_BUSY when full, and supports overwrite', () => {
  // Primary slot (osc2) busy on sub_anchor -> falls back to osc1
  const osc2BusyPatch = {
    name: 'Osc2 Busy',
    category: 'pad',
    params: {
      'osc1.on': false,
      'osc1.level': 0,
      'osc2.on': true,
      'osc2.level': 0.7,
    },
    macros: [],
  };
  const fallback = layerTimbre({ patch: osc2BusyPatch, layer: 'sub_anchor', amount: 0.6 });
  assert.equal(fallback.slotUsed, 'osc1');
  assert.equal(fallback.replacedSlot, null);
  assert.equal({ ...DEFAULTS, ...fallback.patch.params }['osc1.on'], true);
  assert.equal(fallback.patch.params['osc1.oct'], -1);

  // All 5 engines active -> overwrite: false throws ENGINE_SLOT_BUSY
  const allBusyPatch = {
    name: 'All Engines Busy',
    category: 'keys',
    params: {
      'osc1.on': true, 'osc1.level': 0.6,
      'osc2.on': true, 'osc2.level': 0.5,
      'fm.on': true, 'fm.level': 0.5,
      'phys.on': true, 'phys.level': 0.5,
      'noise.on': true, 'noise.level': 0.25,
    },
    macros: [],
  };
  assert.throws(
    () => layerTimbre({ patch: allBusyPatch, layer: 'air_shimmer', amount: 0.5, overwrite: false }),
    err => err instanceof CreationError && err.code === 'ENGINE_SLOT_BUSY' && /osc2/.test(err.message),
  );

  // overwrite: true cleanly replaces slots[0] ('osc2' for air_shimmer)
  const replaced = layerTimbre({ patch: allBusyPatch, layer: 'air_shimmer', amount: 0.65, overwrite: true });
  assert.equal(replaced.slotUsed, 'osc2');
  assert.equal(replaced.replacedSlot, 'osc2');
  assert.equal(replaced.patch.params['osc2.table'], 'airChoir');

  // Contract errors when neither or both of project/patch are passed
  assert.throws(() => layerTimbre({ layer: 'air_shimmer' }), /exactly one/i);
  assert.throws(() => layerTimbre({ project: createProject(), patch: allBusyPatch, layer: 'air_shimmer' }), /exactly one/i);
});

test('polishTimbre polishes standalone patches and projects with analytical-fallback and acoustic calibrator', async () => {
  const rawPatch = {
    name: 'Raw Wide Lead',
    category: 'lead',
    params: {
      'osc1.on': true,
      'osc1.level': 0.85,
      'osc1.unison': 5,
      'osc1.detune': 0.25,
      'osc1.spread': 0.9,
      'osc1.drift': 0,
      'voice.spread': 0.5,
      'filter.cutoff': 8500,
      'amp.vel': 0,
      'amp.level': 4,
      'drive.on': true,
      'drive.amount': 0.4,
    },
    macros: [],
  };

  // Analytical fallback (no acousticCalibrator passed)
  const fallback = await polishTimbre({ patch: rawPatch, target: 'pop_gloss', amount: 0.8, calibrate: true });
  validatePatch(fallback.patch);
  assert.equal(fallback.calibration.mode, 'analytical-fallback');
  assert.equal(fallback.calibration.applied, true);
  assert.equal(fallback.patch.params['filter2.type'], 'hp');
  assert.ok(fallback.patch.params['eq.air'] > 0);
  assert.ok(fallback.patch.params['eq.bassmono'] > 0);
  assert.ok(fallback.patch.params['comp.amount'] > 0);
  assert.ok(fallback.patch.params['eq.mid'] < 0, 'bright driven patch should get 2.5-5 kHz harshness trim');

  // Project update with acousticCalibrator (calibratePatchLoudness) and expectedRevision
  const proj = createProject({ title: 'Polish Project', seed: 5, patch: rawPatch });
  proj.tracks[0].role = 'lead';
  const acoustic = await polishTimbre(
    { project: proj, index: 0, expectedRevision: 0, target: 'club_punch', amount: 0.75, calibrate: true },
    (p, opts) => calibratePatchLoudness(p, { ...opts, sampleRate: 24000 }),
  );
  validateProject(acoustic.project);
  assert.equal(acoustic.project.revision, 1);
  assert.equal(acoustic.calibration.mode, 'acoustic');
  assert.equal(acoustic.calibration.applied, true);
  assert.ok(acoustic.calibration.afterLufs >= -20.5 && acoustic.calibration.afterLufs <= -17.5);
  assert.ok(acoustic.calibration.peakDbFS <= -1.0);

  // Issue 1: stale expectedRevision fails fast with REVISION_CONFLICT before invoking calibrator
  let calibratorCalled = 0;
  await assert.rejects(
    () =>
      polishTimbre(
        { project: acoustic.project, index: 0, expectedRevision: 0, target: 'pop_gloss', calibrate: true },
        async p => {
          calibratorCalled++;
          return { patch: p, mode: 'acoustic', applied: true };
        },
      ),
    err => err instanceof CreationError && err.code === 'REVISION_CONFLICT',
  );
  assert.equal(calibratorCalled, 0, 'calibrator must not be called when expectedRevision is stale');

  // calibrate: false skips calibrator cleanly
  const uncalibrated = await polishTimbre(
    { project: acoustic.project, index: 0, expectedRevision: acoustic.project.revision, target: 'pop_gloss', calibrate: false },
    async p => {
      calibratorCalled++;
      return { patch: p, mode: 'acoustic', applied: true };
    },
  );
  assert.equal(calibratorCalled, 0, 'calibrator must not be called when calibrate=false');
  assert.equal(uncalibrated.calibration.mode, 'skipped');
  assert.equal(uncalibrated.calibration.applied, false);
});

test('designTimbre preserves dry drum patches (reverb.on=false) across style coloration fallback and space slider', () => {
  // (role, style) miss fallback onto tight_pop_kick with mandopop style coloration (space=0.62)
  const fallbackKick = designTimbre({ role: 'drum', style: 'mandopop', seed: 7 });
  assert.equal(fallbackKick.archetype.id, 'tight_pop_kick');
  assert.equal({ ...DEFAULTS, ...fallbackKick.patch.params }['reverb.on'], false);

  // Explicit space slider on dry kick must not turn reverb on
  const spacedKick = designTimbre({ archetype: 'tight_pop_kick', space: 0.5, seed: 42 });
  assert.equal({ ...DEFAULTS, ...spacedKick.patch.params }['reverb.on'], false);

  // Roomed snare that explicitly opts into reverb.on=true keeps reverb active
  const roomSnare = designTimbre({ archetype: 'crisp_pop_snare', space: 0.5, seed: 42 });
  assert.equal({ ...DEFAULTS, ...roomSnare.patch.params }['reverb.on'], true);
});

test('compose.js catalog() merges timbreCatalog fields while preserving all existing catalog fields', () => {
  const cat = catalog();
  for (const key of ['axes', 'presets', 'categories', 'styles', 'scales', 'moods', 'songs', 'tours', 'phrases', 'sfx']) {
    assert.ok(key in cat, `missing existing catalog key ${key}`);
  }
  assert.equal(cat.presets.length, 100);
  assert.equal(cat.timbreArchetypes.length, 28);
  assert.equal(cat.timbreStyles.length, 13);
  assert.equal(cat.timbreLayers.length, 8);
  assert.equal(cat.polishTargets.length, 5);
  assert.equal(cat.timbreArchetypes.some(a => typeof a.builder === 'function'), false);
});
