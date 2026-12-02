import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  analyzeTimbreAudio,
  inspectTimbreStatic,
  inspectTimbreAcoustic,
  calibratePatchLoudness,
} from '../../src/creation/timbre-analysis.js';
import { createProject, patchFromPreset, validatePatch } from '../../src/creation/project.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const BAND_KEYS = ['sub', 'low', 'lowMid', 'presence', 'harsh', 'brilliance', 'air'];

function sineStereo(freq, amp, seconds, sr, invertR = false) {
  const n = Math.round(seconds * sr);
  const L = new Float32Array(n);
  const R = new Float32Array(n);
  const w = (2 * Math.PI * freq) / sr;
  for (let i = 0; i < n; i++) {
    const v = amp * Math.sin(w * i);
    L[i] = v;
    R[i] = invertR ? -v : v;
  }
  return { L, R };
}

test('timbre-analysis.js maintains pure ES module boundaries without tools/analyze or Node builtins', async () => {
  const src = await fs.readFile(path.join(ROOT, 'src/creation/timbre-analysis.js'), 'utf8');
  assert.doesNotMatch(src, /tools\/analyze\.mjs|tools\/png\.mjs/);
  assert.doesNotMatch(src, /from\s+['"]node:|require\s*\(/);
  assert.doesNotMatch(src, /\bMath\.random\s*\(/);
  assert.doesNotMatch(src, /\b(window|document|process)\s*[.[]/);
});

test('analyzeTimbreAudio computes exact 7-band spectrum, centroid, LUFS, true peak, envelope and lowEndCorrelation', () => {
  // 100 Hz mono sine (low band: 80..250 Hz)
  {
    const sr = 24000;
    const { L, R } = sineStereo(100, 0.5, 1.0, sr, false);
    const m = analyzeTimbreAudio(L, R, sr);
    assert.deepEqual(Object.keys(m.bands), BAND_KEYS);
    assert.deepEqual(Object.keys(m.bandsDb), BAND_KEYS);
    assert.ok(m.centroidHz >= 90 && m.centroidHz <= 110, `expected ~100 Hz centroid, got ${m.centroidHz}`);
    assert.ok(m.bands.low > -0.5, `expected dominant low band, got ${m.bands.low}`);
    assert.ok(m.bands.harsh < -30, `expected negligible harsh band, got ${m.bands.harsh}`);
    assert.ok(m.lowEndCorrelation > 0.98, `expected mono 100 Hz lowEndCorrelation ~+1, got ${m.lowEndCorrelation}`);
    assert.ok(m.stereoCorrelation > 0.98);
    assert.ok(m.stereoWidth < 0.01);
    assert.ok(m.crestDb > 2.5 && m.crestDb < 3.5, `expected ~3.01 dB crest, got ${m.crestDb}`);
    assert.ok(m.truePeakDbFS >= m.peakDbFS - 0.01);
    assert.ok(m.dcOffset < 1e-3);
    assert.equal(m.tailSilent, false);
    assert.ok(Number.isFinite(m.lufs));
  }

  // 3.5 kHz sine (harsh band: 2500..5000 Hz)
  {
    const sr = 24000;
    const { L, R } = sineStereo(3500, 0.4, 0.8, sr, false);
    const m = analyzeTimbreAudio(L, R, sr);
    assert.ok(m.centroidHz >= 3400 && m.centroidHz <= 3600, `expected ~3500 Hz centroid, got ${m.centroidHz}`);
    assert.ok(m.bands.harsh > -0.5, `expected dominant harsh band, got ${m.bands.harsh}`);
    assert.ok(m.bands.low < -30);
  }

  // 12 kHz sine at 48 kHz (air band: > 10000 Hz)
  {
    const sr = 48000;
    const { L, R } = sineStereo(12000, 0.4, 0.8, sr, false);
    const m = analyzeTimbreAudio(L, R, sr);
    assert.ok(m.centroidHz >= 11800 && m.centroidHz <= 12200, `expected ~12000 Hz centroid, got ${m.centroidHz}`);
    assert.ok(m.bands.air > -0.5, `expected dominant air band, got ${m.bands.air}`);
    assert.ok(m.bands.brilliance < -20);
  }

  // Anti-phase 80 Hz stereo sine (L = -R)
  {
    const sr = 24000;
    const { L, R } = sineStereo(80, 0.5, 1.0, sr, true);
    const m = analyzeTimbreAudio(L, R, sr);
    assert.ok(m.lowEndCorrelation < -0.98, `expected anti-phase lowEndCorrelation ~-1, got ${m.lowEndCorrelation}`);
    assert.ok(m.stereoCorrelation < -0.98);
  }

  // Envelope: slow ramp onset + decaying tail to silence
  {
    const sr = 24000;
    const n = Math.round(1.5 * sr);
    const L = new Float32Array(n);
    const R = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      let env = 0;
      if (t < 0.25) env = t / 0.25;
      else if (t < 0.9) env = Math.exp(-10 * (t - 0.25));
      const s = 0.6 * env * Math.sin(2 * Math.PI * 440 * t);
      L[i] = s;
      R[i] = s;
    }
    const m = analyzeTimbreAudio(L, R, sr, { lastNoteOff: 0.25 });
    assert.equal(m.tailSilent, true);
    assert.ok(m.onsetMs !== null && m.onsetMs > 120, `expected >120 ms onset, got ${m.onsetMs}`);
    assert.ok(m.t60Sec !== null && m.t60Sec > 0.2 && m.t60Sec < 3, `expected finite decay t60Sec, got ${m.t60Sec}`);
  }
});

test('inspectTimbreStatic flags dry static single-osc patch and scores Aurora Pad / Moonlit Suitcase higher', () => {
  const dryPatch = {
    name: 'Dry Static',
    category: 'keys',
    params: {
      'osc1.on': true,
      'osc1.level': 0.8,
      'osc1.unison': 1,
      'osc1.drift': 0,
      'voice.spread': 0.35,
      'amp.vel': 0,
      'filter.key': 0,
    },
    macros: [],
  };

  const dryAudit = inspectTimbreStatic(dryPatch, { role: 'keys' });
  assert.equal(dryAudit.mode, 'static');
  assert.equal(dryAudit.reference, 'static-patch');
  assert.equal(dryAudit.verdict, 'issues_found');
  assert.ok(dryAudit.issues.length >= 2);
  assert.ok(dryAudit.suggestions.length >= 2);

  const auroraAudit = inspectTimbreStatic(patchFromPreset('Aurora Pad'), { role: 'pad' });
  const moonlitAudit = inspectTimbreStatic(patchFromPreset('Moonlit Suitcase'), { role: 'keys' });

  assert.ok(['pop_ready', 'needs_polish'].includes(auroraAudit.verdict), `unexpected Aurora Pad verdict ${auroraAudit.verdict}`);
  assert.ok(['pop_ready', 'needs_polish'].includes(moonlitAudit.verdict), `unexpected Moonlit Suitcase verdict ${moonlitAudit.verdict}`);
  assert.ok(auroraAudit.score > dryAudit.score + 25);
  assert.ok(moonlitAudit.score > dryAudit.score + 25);
});

test('inspectTimbreAcoustic enforces 3 dB factory reference parity when useTrackEvents is false and honours globals when true', () => {
  const standalonePatch = patchFromPreset('Aurora Pad');
  const project = createProject({ patch: patchFromPreset('Aurora Pad') }); // globals['master.volume'] === -6

  const standalone = inspectTimbreAcoustic(standalonePatch, {
    sampleRate: 24000,
    checkMacros: false,
  });
  const fromProjectDefault = inspectTimbreAcoustic(project.tracks[0].patch, {
    role: project.tracks[0].role,
    globals: project.globals,
    trackGain: project.tracks[0].gain,
    useTrackEvents: false,
    sampleRate: 24000,
    checkMacros: false,
  });

  assert.equal(standalone.mode, 'acoustic');
  assert.equal(standalone.reference, 'factory-audition');
  assert.equal(fromProjectDefault.reference, 'factory-audition');
  assert.equal(standalone.metrics.lufs, fromProjectDefault.metrics.lufs);
  assert.equal(standalone.score, fromProjectDefault.score);

  const trackEvents = [{ beat: 0, type: 'on', note: 60, vel: 0.85, dur: 4 }];
  const refTrack = inspectTimbreAcoustic(patchFromPreset('Aurora Pad'), {
    role: 'pad',
    events: trackEvents,
    globals: { 'global.bpm': 120, 'master.volume': -3 },
    trackGain: 0,
    useTrackEvents: true,
    sampleRate: 24000,
    checkMacros: false,
  });
  const quietTrack = inspectTimbreAcoustic(patchFromPreset('Aurora Pad'), {
    role: 'pad',
    events: trackEvents,
    globals: { 'global.bpm': 120, 'master.volume': -12 },
    trackGain: 0,
    useTrackEvents: true,
    sampleRate: 24000,
    checkMacros: false,
  });

  assert.equal(refTrack.reference, 'track-events');
  assert.equal(quietTrack.reference, 'track-events');
  const dropDb = refTrack.metrics.lufs - quietTrack.metrics.lufs;
  assert.ok(dropDb >= 8.0 && dropDb <= 10.0, `expected ~9 dB drop for -3 -> -12 master.volume, got ${dropDb}`);
});

test('calibratePatchLoudness brings both quiet and loud patches into [-20.5, -17.5] LUFS with peakDbFS <= -1', () => {
  const quietPatch = patchFromPreset('Moonlit Suitcase');
  quietPatch.params['amp.level'] = -18;
  const quietRes = calibratePatchLoudness(quietPatch, { sampleRate: 24000 });
  assert.equal(quietRes.mode, 'acoustic');
  assert.equal(quietRes.applied, true);
  assert.equal(quietRes.converged, true);
  assert.ok(quietRes.beforeLufs < -30, `expected quiet beforeLufs < -30, got ${quietRes.beforeLufs}`);
  assert.ok(quietRes.afterLufs >= -20.5 && quietRes.afterLufs <= -17.5, `quiet afterLufs out of range: ${quietRes.afterLufs}`);
  assert.ok(quietRes.peakDbFS <= -1, `quiet peakDbFS > -1: ${quietRes.peakDbFS}`);
  assert.equal(quietRes.patch.params['master.volume'], undefined);
  validatePatch(quietRes.patch);

  const loudPatch = patchFromPreset('Moonlit Suitcase');
  loudPatch.params['amp.level'] = 6;
  const loudRes = calibratePatchLoudness(loudPatch, { sampleRate: 24000 });
  assert.equal(loudRes.mode, 'acoustic');
  assert.equal(loudRes.applied, true);
  assert.equal(loudRes.converged, true);
  assert.ok(loudRes.beforeLufs > -16, `expected loud beforeLufs > -16, got ${loudRes.beforeLufs}`);
  assert.ok(loudRes.afterLufs >= -20.5 && loudRes.afterLufs <= -17.5, `loud afterLufs out of range: ${loudRes.afterLufs}`);
  assert.ok(loudRes.peakDbFS <= -1, `loud peakDbFS > -1: ${loudRes.peakDbFS}`);
  validatePatch(loudRes.patch);
});

test('calibratePatchLoudness reports converged=false when clamped at +6/-36 dB and exits safely near -70 LUFS gate', () => {
  // Clamped upward at +6 dB (too quiet to reach -19 LUFS)
  const ultraQuiet = {
    name: 'Ultra Quiet',
    category: 'keys',
    params: { 'osc1.on': true, 'osc1.level': 0.004, 'amp.level': 4 },
    macros: [],
  };
  const clampedUp = calibratePatchLoudness(ultraQuiet, { sampleRate: 24000 });
  assert.equal(clampedUp.patch.params['amp.level'], 6);
  assert.equal(clampedUp.applied, true);
  assert.equal(clampedUp.converged, false);

  // Already at +6 dB clamp -> no gain change possible
  const alreadyAtMax = {
    name: 'Already Max',
    category: 'keys',
    params: { 'osc1.on': true, 'osc1.level': 0.004, 'amp.level': 6 },
    macros: [],
  };
  const noopMax = calibratePatchLoudness(alreadyAtMax, { sampleRate: 24000 });
  assert.equal(noopMax.gainDeltaDb, 0);
  assert.equal(noopMax.applied, false);
  assert.equal(noopMax.converged, false);

  // Clamped downward at -36 dB (too loud to reach -55 LUFS)
  const ultraLoud = {
    name: 'Ultra Loud',
    category: 'keys',
    params: { 'osc1.on': true, 'osc1.level': 1.0, 'drive.on': true, 'drive.amount': 1.0, 'amp.level': -35 },
    macros: [],
  };
  const clampedDown = calibratePatchLoudness(ultraLoud, { sampleRate: 24000, targetLufs: -55 });
  assert.equal(clampedDown.patch.params['amp.level'], -36);
  assert.equal(clampedDown.applied, true);
  assert.equal(clampedDown.converged, false);

  // Mid-loop -70 LUFS gate crossing: peak attenuation pushes next pass below -70 LUFS (m.lufs === null).
  // Must restore prior valid measurement & amp.level instead of crushing gain to -36 dB.
  const subNearGate = {
    name: 'Sub Gate',
    category: 'bass',
    params: {
      'osc1.on': true, 'osc1.mode': 'classic', 'osc1.shape': 0, 'osc1.level': 1.0, 'osc1.oct': -2,
      'voice.pitch': -24,
      'filter.on': true, 'filter.type': 'lp', 'filter.cutoff': 20,
      'filter2.type': 'lp', 'filter2.cutoff': 20,
      'aenv.a': 0.8, 'aenv.d': 0.8, 'aenv.s': 0, 'aenv.r': 0.8,
      'eq.low': 6, 'eq.mid': -6, 'eq.high': -6,
      'amp.level': 0,
    },
    macros: [],
  };
  const gateExit = calibratePatchLoudness(subNearGate, {
    phrase: 'bass',
    sampleRate: 24000,
    targetLufs: -19,
    maxPeakDbFS: -30,
  });
  assert.notEqual(gateExit.afterLufs, null);
  assert.equal(gateExit.patch.params['amp.level'], 0);
  assert.equal(gateExit.gainDeltaDb, 0);
  assert.equal(gateExit.applied, false);
  assert.equal(gateExit.converged, false);
});

test('inspectTimbreAcoustic checkMacros verifies audibility and safety on Moonlit Suitcase', () => {
  const res = inspectTimbreAcoustic(patchFromPreset('Moonlit Suitcase'), {
    role: 'keys',
    sampleRate: 24000,
    checkMacros: true,
  });

  assert.equal(res.macroSafety.checked, true);
  assert.equal(res.macroSafety.macros.length, 4);
  assert.equal(res.macroSafety.allAudible, true);
  assert.equal(res.macroSafety.allSafe, true);
  for (const m of res.macroSafety.macros) {
    assert.equal(m.audible, true, `macro ${m.name} not audible`);
    assert.equal(m.safe, true, `macro ${m.name} not safe`);
    assert.equal(m.finite, true);
    assert.ok(m.peak <= 1.0);
    assert.ok(Math.abs(m.lufsDelta) <= 5);
  }
});
