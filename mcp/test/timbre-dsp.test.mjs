import test from 'node:test';
import assert from 'node:assert/strict';
import { WAVETABLES, WAVETABLE_LABELS, resolveParams } from '../../src/dsp/params.js';
import { ensureAllWavetables, WAVETABLE_REF_HZ } from '../../src/dsp/engines/wavetables.js';
import { Synth } from '../../src/dsp/synth.js';
import { applyMoods } from '../../src/demo/moods.js';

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
