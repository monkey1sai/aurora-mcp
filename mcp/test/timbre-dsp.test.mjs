import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WAVETABLES, WAVETABLE_LABELS, PARAMS, PARAM_COUNT, PARAM_BY_ID, idx,
  resolveParams, toValueArray,
} from '../../src/dsp/params.js';
import { ensureAllWavetables, WAVETABLE_REF_HZ } from '../../src/dsp/engines/wavetables.js';
import { EQ } from '../../src/dsp/fx/eq.js';
import { FxChain } from '../../src/dsp/fx/fxchain.js';
import { rbjLowShelf, rbjPeak, rbjHighShelf } from '../../src/dsp/fx/common.js';
import { Synth } from '../../src/dsp/synth.js';
import { PRESETS } from '../../src/presets/index.js';
import { applyMoods } from '../../src/demo/moods.js';
import { paramHelp } from '../../src/ui/app/paramHelp.js';

const EXPECTED_EXISTING = [
  'analog', 'harmonic', 'vowels', 'pulse', 'organ',
  'glass', 'sync', 'digital', 'strings', 'growl',
];
const NEW_TABLES = ['airChoir', 'silkBell', 'modernSaw', 'popBrass'];
const NEW_LABELS = ['Air Choir', 'Silk Bell', 'Modern Saw', 'Pop Brass'];

test('WAVETABLES and WAVETABLE_LABELS preserve 0..9 and append 4 pop wavetables at 10..13', () => {
  assert.equal(WAVETABLES.length, 14);
  assert.deepEqual(WAVETABLES.slice(0, 10), EXPECTED_EXISTING);
  assert.deepEqual(WAVETABLES.slice(10, 14), NEW_TABLES);
  assert.equal(WAVETABLE_LABELS.length, 14);
  assert.deepEqual(WAVETABLE_LABELS.slice(10, 14), NEW_LABELS);
  assert.ok(WAVETABLE_REF_HZ.airChoir > 0);
});

test('ensureAllWavetables generates all 14 tables within memory and time budgets', () => {
  const st = ensureAllWavetables();
  assert.equal(st.tables, 14);
  assert.equal(st.generated, 14);
  assert.ok(st.bytes < 16 * 1024 * 1024, `expected bytes < 16 MB, got ${st.bytes}`);
  assert.ok(st.ms < 300, `expected generation < 300 ms, got ${st.ms.toFixed(1)} ms`);
});

test('each new wavetable renders finite, non-silent, DC-clean audio across sample rates and frees voices cleanly', () => {
  const sampleRates = [44100, 48000, 96000];
  const shapes = [0.25, 0.85];
  const notes = [60, 72];
  const block = 128;

  for (const table of NEW_TABLES) {
    for (const sr of sampleRates) {
      for (const shape of shapes) {
        for (const note of notes) {
          const synth = new Synth(sr, { seed: 1 });
          synth.setParams({
            'osc1.on': true,
            'osc1.mode': 'wavetable',
            'osc1.table': table,
            'osc1.shape': shape,
          });
          assert.equal(synth.getParam('osc1.table'), table, `expected osc1.table to resolve to ${table}`);

          const holdSamples = Math.round(0.25 * sr);
          const relSamples = Math.round(1.0 * sr);
          const bL = new Float32Array(block);
          const bR = new Float32Array(block);

          let peak = 0;
          let sum = 0;
          let count = 0;

          synth.noteOn(note, 0.85);
          for (let pos = 0; pos < holdSamples; pos += block) {
            const len = Math.min(block, holdSamples - pos);
            synth.process(bL, bR, len);
            for (let i = 0; i < len; i++) {
              const l = bL[i], r = bR[i];
              assert.ok(Number.isFinite(l) && Number.isFinite(r), `${table} @${sr} shape=${shape} note=${note} non-finite sample`);
              const a = Math.max(Math.abs(l), Math.abs(r));
              if (a > peak) peak = a;
              sum += l + r;
              count += 2;
            }
          }

          synth.noteOff(note);
          for (let pos = 0; pos < relSamples; pos += block) {
            const len = Math.min(block, relSamples - pos);
            synth.process(bL, bR, len);
            for (let i = 0; i < len; i++) {
              const l = bL[i], r = bR[i];
              assert.ok(Number.isFinite(l) && Number.isFinite(r), `${table} @${sr} shape=${shape} note=${note} non-finite release sample`);
              const a = Math.max(Math.abs(l), Math.abs(r));
              if (a > peak) peak = a;
              sum += l + r;
              count += 2;
            }
          }

          const dc = sum / count;
          assert.ok(peak > 0.01, `${table} @${sr} shape=${shape} note=${note} silent (peak=${peak})`);
          assert.ok(peak <= 2.5, `${table} @${sr} shape=${shape} note=${note} hot peak=${peak}`);
          assert.ok(Math.abs(dc) < 0.01, `${table} @${sr} shape=${shape} note=${note} DC=${dc}`);
          assert.equal(synth.getState().activeVoices, 0, `${table} @${sr} shape=${shape} note=${note} voice did not free after release`);
        }
      }
    }
  }
});

test('applyMoods brighter increases osc1.shape on all 4 new wavetables', () => {
  for (const table of NEW_TABLES) {
    const base = resolveParams({
      'osc1.on': true,
      'osc1.mode': 'wavetable',
      'osc1.table': table,
      'osc1.shape': 0.25,
    });
    const changes = applyMoods(base, [{ id: 'brighter', amount: 0.6 }]);
    assert.ok(
      typeof changes['osc1.shape'] === 'number' && changes['osc1.shape'] > base['osc1.shape'],
      `expected brighter mood to increase osc1.shape for ${table}, got ${changes['osc1.shape']}`,
    );
  }
});

// ───────────────────────── Task 2: eq.air & eq.bassmono ─────────────────────────

function makePinkSignal(n) {
  let seed = 0x12345678;
  const next = () => {
    seed ^= seed << 13; seed >>>= 0;
    seed ^= seed >>> 17;
    seed ^= seed << 5; seed >>>= 0;
    return seed / 2147483648 - 1;
  };
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const w = next() * 0.25;
    b0 = 0.99886 * b0 + w * 0.0555179;
    b1 = 0.99332 * b1 + w * 0.0750759;
    b2 = 0.96900 * b2 + w * 0.1538520;
    b3 = 0.86650 * b3 + w * 0.3104856;
    b4 = 0.55000 * b4 + w * 0.5329522;
    b5 = -0.7616 * b5 - w * 0.0168980;
    out[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
    b6 = w * 0.115926;
  }
  return out;
}

function bandEnergyDft(buf, off, len, sr, fLo, fHi) {
  const re = new Float64Array(len);
  const im = new Float64Array(len);
  for (let i = 0; i < len; i++) {
    const win = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (len - 1)));
    re[i] = buf[off + i] * win;
  }
  for (let i = 1, j = 0; i < len; i++) {
    let bit = len >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const t = re[i];
      re[i] = re[j];
      re[j] = t;
    }
  }
  for (let size = 2; size <= len; size <<= 1) {
    const ang = (-2 * Math.PI) / size;
    const wR = Math.cos(ang);
    const wI = Math.sin(ang);
    for (let i = 0; i < len; i += size) {
      let cR = 1, cI = 0;
      const half = size >> 1;
      for (let j = 0; j < half; j++) {
        const uR = re[i + j], uI = im[i + j];
        const vR = re[i + j + half] * cR - im[i + j + half] * cI;
        const vI = re[i + j + half] * cI + im[i + j + half] * cR;
        re[i + j] = uR + vR;
        im[i + j] = uI + vI;
        re[i + j + half] = uR - vR;
        im[i + j + half] = uI - vI;
        const nR = cR * wR - cI * wI;
        cI = cR * wI + cI * wR;
        cR = nR;
      }
    }
  }
  const kLo = Math.ceil((fLo * len) / sr);
  const kHi = Math.floor((fHi * len) / sr);
  let sum = 0;
  for (let k = kLo; k <= kHi; k++) sum += re[k] * re[k] + im[k] * im[k];
  return sum;
}

test('PARAMS includes eq.air and eq.bassmono in group eq with total count 237', () => {
  assert.equal(PARAMS.length, 237);
  assert.equal(PARAM_COUNT, 237);

  const air = PARAM_BY_ID['eq.air'];
  const bm = PARAM_BY_ID['eq.bassmono'];
  assert.ok(air, 'missing eq.air param');
  assert.ok(bm, 'missing eq.bassmono param');
  assert.equal(air.group, 'eq');
  assert.equal(air.min, 0);
  assert.equal(air.max, 1);
  assert.equal(air.def, 0);
  assert.equal(air.unit, '%');
  assert.equal(bm.group, 'eq');
  assert.equal(bm.min, 0);
  assert.equal(bm.max, 1);
  assert.equal(bm.def, 0);
  assert.equal(bm.unit, '%');

  assert.ok(idx('eq.air') > idx('eq.high') && idx('eq.air') < idx('comp.amount'));
  assert.ok(idx('eq.bassmono') > idx('eq.air') && idx('eq.bassmono') < idx('comp.amount'));
  assert.ok(paramHelp('eq.air'), 'missing paramHelp for eq.air');
  assert.ok(paramHelp('eq.bassmono'), 'missing paramHelp for eq.bassmono');
});

test('zero drift: eq.air=0 and eq.bassmono=0 yield bit-identical output on Aurora Pad, Moonlit Suitcase, and EQ', () => {
  const sr = 48000;
  const block = 128;
  const total = sr;

  for (const name of ['Aurora Pad', 'Moonlit Suitcase']) {
    const preset = PRESETS.find(p => p.name === name);
    assert.ok(preset, `missing preset ${name}`);

    const render = (extra) => {
      const syn = new Synth(sr, { seed: 7 });
      syn.loadPatch({ ...preset, params: { ...preset.params, ...extra } });
      const outL = new Float32Array(total);
      const outR = new Float32Array(total);
      const bL = new Float32Array(block);
      const bR = new Float32Array(block);
      syn.noteOn(60, 0.8);
      for (let pos = 0; pos < total; pos += block) {
        if (pos === Math.floor(total / 2)) syn.noteOff(60);
        const len = Math.min(block, total - pos);
        syn.process(bL, bR, len);
        outL.set(bL.subarray(0, len), pos);
        outR.set(bR.subarray(0, len), pos);
      }
      return { outL, outR };
    };

    const a = render({});
    const b = render({ 'eq.air': 0, 'eq.bassmono': 0 });
    for (let i = 0; i < total; i++) {
      assert.equal(a.outL[i], b.outL[i], `${name} L sample ${i} drifted`);
      assert.equal(a.outR[i], b.outR[i], `${name} R sample ${i} drifted`);
    }
  }

  // Exact bit-identity against bypassed air/bassmono on a direct 3-band EQ reference
  const n = 2048;
  const dryL = makePinkSignal(n);
  const dryR = makePinkSignal(n);
  const refL = new Float32Array(dryL);
  const refR = new Float32Array(dryR);
  const dutL = new Float32Array(dryL);
  const dutR = new Float32Array(dryR);

  const effFlat = toValueArray(resolveParams({ 'eq.air': 0, 'eq.bassmono': 0 }));
  const fxFlat = new FxChain(sr);
  fxFlat.process(dutL, dutR, n, effFlat, 120);
  assert.equal(fxFlat.eq.busy, false);
  for (let i = 0; i < n; i++) {
    assert.equal(dutL[i], refL[i], `flat FxChain altered L[${i}]`);
    assert.equal(dutR[i], refR[i], `flat FxChain altered R[${i}]`);
  }

  // Active 3-band EQ with eq.air=0, eq.bassmono=0 must match pure 3-band RBJ reference bit-for-bit
  const eff3 = toValueArray(resolveParams({ 'eq.low': 2.5, 'eq.mid': -3, 'eq.midfreq': 1200, 'eq.high': 1.5, 'eq.air': 0, 'eq.bassmono': 0 }));
  const eq = new EQ(sr);
  const dut3L = new Float32Array(dryL);
  const dut3R = new Float32Array(dryR);
  for (let off = 0; off < n; off += 32) {
    eq.process(dut3L, dut3R, off, Math.min(32, n - off), eff3);
  }
  // 3-band reference (exact algorithm of eq.js without air/bassmono)
  const g = new Float64Array(3);
  let f = 1000;
  const coef = new Float64Array(15);
  const prev = new Float64Array(15);
  const z = new Float64Array(12);
  const on = new Uint8Array(3);
  const fHigh = Math.min(8000, 0.42 * sr);
  rbjLowShelf(coef, 0, 120, 0, sr);
  rbjPeak(coef, 5, f, 0.9, 0, sr);
  rbjHighShelf(coef, 10, fHigh, 0, sr);
  const tL = eff3[idx('eq.low')], tM = eff3[idx('eq.mid')], tH = eff3[idx('eq.high')], tF = eff3[idx('eq.midfreq')];
  for (let off = 0; off < n; off += 32) {
    const m = Math.min(32, n - off);
    const k = 1 - Math.exp(-m / (0.03 * sr));
    const inv = 1 / m;
    for (let b = 0; b < 3; b++) {
      const t = b === 0 ? tL : b === 1 ? tM : tH;
      const old = g[b];
      let nv = old + (t - old) * k;
      if (Math.abs(t - nv) < 1e-4) nv = t;
      if (Math.abs(nv) < 0.005 && t === 0) nv = 0;
      g[b] = nv;
      const moved = nv !== old || (b === 1 && f !== tF);
      if (!on[b]) { on[b] = 1; z.fill(0, b * 4, b * 4 + 4); }
      const o = b * 5;
      for (let c = 0; c < 5; c++) prev[o + c] = coef[o + c];
      if (b === 1) {
        let nf = f + (tF - f) * k;
        if (Math.abs(tF - nf) < 0.01) nf = tF;
        f = nf;
      }
      if (moved) {
        if (b === 0) rbjLowShelf(coef, o, 120, g[0], sr);
        else if (b === 1) rbjPeak(coef, o, f, 0.9, g[1], sr);
        else rbjHighShelf(coef, o, fHigh, g[2], sr);
      }
      let b0 = prev[o], b1 = prev[o + 1], b2 = prev[o + 2], a1 = prev[o + 3], a2 = prev[o + 4];
      const db0 = (coef[o] - b0) * inv, db1 = (coef[o + 1] - b1) * inv, db2 = (coef[o + 2] - b2) * inv;
      const da1 = (coef[o + 3] - a1) * inv, da2 = (coef[o + 4] - a2) * inv;
      const zo = b * 4;
      let s1L = z[zo], s2L = z[zo + 1], s1R = z[zo + 2], s2R = z[zo + 3];
      for (let i = off, end = off + m; i < end; i++) {
        b0 += db0; b1 += db1; b2 += db2; a1 += da1; a2 += da2;
        const xl = refL[i], yl = b0 * xl + s1L;
        s1L = b1 * xl - a1 * yl + s2L; s2L = b2 * xl - a2 * yl; refL[i] = yl;
        const xr = refR[i], yr = b0 * xr + s1R;
        s1R = b1 * xr - a1 * yr + s2R; s2R = b2 * xr - a2 * yr; refR[i] = yr;
      }
      z[zo] = s1L; z[zo + 1] = s2L; z[zo + 2] = s1R; z[zo + 3] = s2R;
    }
  }
  for (let i = 0; i < n; i++) {
    assert.equal(dut3L[i], refL[i], `3-band EQ L[${i}] drifted`);
    assert.equal(dut3R[i], refR[i], `3-band EQ R[${i}] drifted`);
  }
});

test('16-192 kHz safety: EQ and Synth with eq.air=1 and eq.bassmono=1 stay finite, peak-bounded, and DC-free', () => {
  const rates = [16000, 44100, 48000, 96000, 192000];
  for (const sr of rates) {
    const fx = new FxChain(sr);
    const eff = toValueArray(resolveParams({ 'eq.air': 1, 'eq.bassmono': 1 }));
    const n = Math.round(0.25 * sr);
    const L = makePinkSignal(n);
    const R = makePinkSignal(n);
    // Inject stereo anti-phase low end too
    for (let i = 0; i < n; i++) {
      const s = 0.25 * Math.sin((2 * Math.PI * 80 * i) / sr);
      L[i] += s;
      R[i] -= s;
    }
    for (let pos = 0; pos < n; pos += 128) {
      const m = Math.min(128, n - pos);
      fx.process(L.subarray(pos, pos + m), R.subarray(pos, pos + m), m, eff, 120);
    }
    let peak = 0, sum = 0;
    for (let i = 0; i < n; i++) {
      assert.ok(Number.isFinite(L[i]) && Number.isFinite(R[i]), `EQ @${sr} non-finite at ${i}`);
      const a = Math.max(Math.abs(L[i]), Math.abs(R[i]));
      if (a > peak) peak = a;
      sum += L[i] + R[i];
    }
    assert.ok(peak > 0.05 && peak <= 2.5, `EQ @${sr} peak=${peak}`);
    assert.ok(Math.abs(sum / (2 * n)) < 0.01, `EQ @${sr} DC=${sum / (2 * n)}`);

    const syn = new Synth(sr, { seed: 3 });
    syn.setParams({
      'osc1.on': true,
      'osc1.mode': 'wavetable',
      'osc1.table': 'modernSaw',
      'osc1.unison': 3,
      'osc1.spread': 0.8,
      'eq.air': 1,
      'eq.bassmono': 1,
    });
    const bL = new Float32Array(128);
    const bR = new Float32Array(128);
    let sPeak = 0, sSum = 0, sCount = 0;
    syn.noteOn(48, 0.85);
    for (let pos = 0; pos < n; pos += 128) {
      const m = Math.min(128, n - pos);
      syn.process(bL, bR, m);
      for (let i = 0; i < m; i++) {
        assert.ok(Number.isFinite(bL[i]) && Number.isFinite(bR[i]), `Synth @${sr} non-finite`);
        const a = Math.max(Math.abs(bL[i]), Math.abs(bR[i]));
        if (a > sPeak) sPeak = a;
        sSum += bL[i] + bR[i];
        sCount += 2;
      }
    }
    assert.ok(sPeak > 0.01 && sPeak <= 2.5, `Synth @${sr} peak=${sPeak}`);
    assert.ok(Math.abs(sSum / sCount) < 0.01, `Synth @${sr} DC=${sSum / sCount}`);
  }
});

test('eq.air=0.8 at 48 kHz boosts >10 kHz energy by >= 2.5 dB while changing 2.5-5 kHz by < 1.0 dB', () => {
  const sr = 48000;
  const n = 32768;
  const dryL = makePinkSignal(n);
  const dryR = new Float32Array(dryL);
  const wetL = new Float32Array(dryL);
  const wetR = new Float32Array(dryR);

  const fx = new FxChain(sr);
  const eff = toValueArray(resolveParams({ 'eq.air': 0.8 }));
  for (let pos = 0; pos < n; pos += 128) {
    const m = Math.min(128, n - pos);
    fx.process(wetL.subarray(pos, pos + m), wetR.subarray(pos, pos + m), m, eff, 120);
  }

  const winLen = 16384;
  const off = n - winLen;
  const dryAir = bandEnergyDft(dryL, off, winLen, sr, 10000, 22000);
  const wetAir = bandEnergyDft(wetL, off, winLen, sr, 10000, 22000);
  const dryHarsh = bandEnergyDft(dryL, off, winLen, sr, 2500, 5000);
  const wetHarsh = bandEnergyDft(wetL, off, winLen, sr, 2500, 5000);

  const airDeltaDb = 10 * Math.log10(wetAir / dryAir);
  const harshDeltaDb = 10 * Math.log10(wetHarsh / dryHarsh);
  assert.ok(airDeltaDb >= 2.5, `expected >10 kHz boost >= 2.5 dB, got ${airDeltaDb.toFixed(2)} dB`);
  assert.ok(Math.abs(harshDeltaDb) < 1.0, `expected 2.5-5 kHz change < 1.0 dB, got ${harshDeltaDb.toFixed(2)} dB`);
});

test('eq.bassmono=1.0 attenuates 80 Hz Side energy by >= 12 dB while preserving 4 kHz Side within <= 1.0 dB', () => {
  const sr = 48000;
  const n = sr;
  const measureSideDeltaDb = (freq) => {
    const fx = new FxChain(sr);
    const eff = toValueArray(resolveParams({ 'eq.bassmono': 1.0 }));
    const L = new Float32Array(n);
    const R = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const x = 0.5 * Math.sin((2 * Math.PI * freq * i) / sr);
      L[i] = x;
      R[i] = -x;
    }
    for (let pos = 0; pos < n; pos += 128) {
      const m = Math.min(128, n - pos);
      fx.process(L.subarray(pos, pos + m), R.subarray(pos, pos + m), m, eff, 120);
    }
    let inE = 0, outE = 0;
    for (let i = sr >> 1; i < n; i++) {
      const drySide = 0.5 * Math.sin((2 * Math.PI * freq * i) / sr);
      const wetSide = 0.5 * (L[i] - R[i]);
      inE += drySide * drySide;
      outE += wetSide * wetSide;
    }
    return 10 * Math.log10(outE / inE);
  };

  const lowDb = measureSideDeltaDb(80);
  const highDb = measureSideDeltaDb(4000);
  assert.ok(lowDb <= -12, `expected 80 Hz Side attenuation >= 12 dB (<= -12 dB), got ${lowDb.toFixed(2)} dB`);
  assert.ok(Math.abs(highDb) <= 1.0, `expected 4 kHz Side preserved within <= 1.0 dB, got ${highDb.toFixed(2)} dB`);
});

test('eq.bassmono preserves L/R panning on hard-left 140 Hz signal without channel inversion', () => {
  const sr = 48000;
  const n = sr;
  for (const bm of [0.01, 0.5, 1.0]) {
    const fx = new FxChain(sr);
    const eff = toValueArray(resolveParams({ 'eq.bassmono': bm }));
    const L = new Float32Array(n);
    const R = new Float32Array(n);
    for (let i = 0; i < n; i++) L[i] = Math.sin((2 * Math.PI * 140 * i) / sr);
    for (let pos = 0; pos < n; pos += 128) {
      const m = Math.min(128, n - pos);
      fx.process(L.subarray(pos, pos + m), R.subarray(pos, pos + m), m, eff, 120);
    }
    let eL = 0, eR = 0;
    for (let i = sr >> 1; i < n; i++) {
      assert.ok(Number.isFinite(L[i]) && Number.isFinite(R[i]));
      eL += L[i] * L[i];
      eR += R[i] * R[i];
    }
    const rmsL = Math.sqrt(eL / (n - (sr >> 1)));
    const rmsR = Math.sqrt(eR / (n - (sr >> 1)));
    assert.ok(rmsL >= rmsR, `bm=${bm}: expected rmsL (${rmsL.toFixed(4)}) >= rmsR (${rmsR.toFixed(4)})`);
  }
});

test('eq.air and eq.bassmono toggle 0 -> 0.8 -> 0 cleanly without clicks at 16 kHz and 48 kHz', () => {
  for (const sr of [16000, 48000]) {
    const seg = Math.round(0.35 * sr); // 0.35s per phase -> > 11 time constants (settles cleanly to 0)
    const n = seg * 3;
    for (const id of ['eq.air', 'eq.bassmono']) {
      const eq = new EQ(sr);
      const effOff = toValueArray(resolveParams({ [id]: 0 }));
      const effOn = toValueArray(resolveParams({ [id]: 0.8 }));
      const L = new Float32Array(n);
      const R = new Float32Array(n);
      // Mix of 140 Hz (hard left) and 5 kHz (stereo) to stress both bassmono and air
      const wLo = (2 * Math.PI * 140) / sr;
      const wHi = (2 * Math.PI * 5000) / sr;
      let naturalMaxStep = 0;
      for (let i = 0; i < n; i++) {
        L[i] = 0.4 * Math.sin(wLo * i) + 0.2 * Math.sin(wHi * i);
        R[i] = 0.2 * Math.cos(wHi * i);
        if (i > 0) {
          naturalMaxStep = Math.max(naturalMaxStep, Math.abs(L[i] - L[i - 1]), Math.abs(R[i] - R[i - 1]));
        }
      }
      for (let pos = 0; pos < n; pos += 32) {
        const m = Math.min(32, n - pos);
        const eff = pos >= seg && pos < 2 * seg ? effOn : effOff;
        eq.process(L, R, pos, m, eff);
      }
      let maxDiff = 0;
      for (let i = 1; i < n; i++) {
        assert.ok(Number.isFinite(L[i]) && Number.isFinite(R[i]), `${id} @${sr} non-finite`);
        const dL = Math.abs(L[i] - L[i - 1]);
        const dR = Math.abs(R[i] - R[i - 1]);
        if (dL > maxDiff) maxDiff = dL;
        if (dR > maxDiff) maxDiff = dR;
      }
      assert.ok(
        maxDiff <= 2.5 * naturalMaxStep,
        `${id} @${sr}: click detected (maxDiff=${maxDiff.toFixed(4)} vs naturalMaxStep=${naturalMaxStep.toFixed(4)})`,
      );
      assert.equal(eq.busy, false, `${id} @${sr}: expected eq.busy to settle to false after returning to 0`);
    }
  }
});

test('immediate non-zero eq.air and eq.bassmono after eq.reset() initializes cleanly without click or NaN', () => {
  const sr = 48000;
  const eq = new EQ(sr);
  const effA = toValueArray(resolveParams({ 'eq.air': 0.5, 'eq.bassmono': 0.5 }));
  const L = new Float32Array(256);
  const R = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    L[i] = 0.4 * Math.sin((2 * Math.PI * 140 * i) / sr);
    R[i] = -0.2 * Math.sin((2 * Math.PI * 140 * i) / sr);
  }
  for (let pos = 0; pos < 256; pos += 32) eq.process(L, R, pos, 32, effA);

  eq.reset();
  const effB = toValueArray(resolveParams({ 'eq.air': 0.9, 'eq.bassmono': 0.9 }));
  const L2 = new Float32Array(512);
  const R2 = new Float32Array(512);
  for (let i = 0; i < 512; i++) {
    L2[i] = 0.4 * Math.sin((2 * Math.PI * 140 * i) / sr);
    R2[i] = 0.1 * Math.cos((2 * Math.PI * 4000 * i) / sr);
  }
  for (let pos = 0; pos < 512; pos += 32) eq.process(L2, R2, pos, 32, effB);
  let maxDiff = 0;
  for (let i = 0; i < 512; i++) {
    assert.ok(Number.isFinite(L2[i]) && Number.isFinite(R2[i]));
    if (i > 0) maxDiff = Math.max(maxDiff, Math.abs(L2[i] - L2[i - 1]), Math.abs(R2[i] - R2[i - 1]));
  }
  assert.ok(maxDiff < 0.25, `unexpected transient after reset: maxDiff=${maxDiff.toFixed(4)}`);
});
