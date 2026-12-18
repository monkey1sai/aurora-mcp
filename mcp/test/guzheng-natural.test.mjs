import assert from 'node:assert/strict';
import test from 'node:test';
import { createProject } from '../../src/creation/project.js';
import { GUZHENG_21 } from '../../src/creation/guzheng/contract/score.js';
import { renderPlan, renderProject } from '../../src/creation/render.js';
import { guzhengRenderer } from '../../src/dsp/guzheng/instrument.js';
import { roomImpulse, addRoom } from '../../src/dsp/guzheng/room.js';
import { bindGuzhengWork } from '../guzheng/samples.mjs';
import { RenderOptions, GuzhengWorkRead } from '../schemas.mjs';

function score(notes) {
  const p = createProject({ instrument: GUZHENG_21, seed: 431 });
  p.globals['global.bpm'] = 60;
  p.lengthBeats = notes.length;
  p.tracks[0].events = notes.map((note, beat) => ({ type: 'on', id: 'pluck' + beat, note, beat, dur: 0.5, vel: 0.45 }));
  return p;
}

test('only guzheng accepts voicing and scopes the private bank to the chosen recordings', () => {
  const p = score([57, 59, 66, 69]);
  const options = { voicing: 'natural' };
  assert.equal(RenderOptions.safeParse(options).success, false);
  assert.throws(() => renderPlan(createProject({}), options), { code: 'INVALID_ARGUMENT' });
  assert.equal(GuzhengWorkRead.shape.options.safeParse(options).success, true);
  assert.throws(() => renderPlan(p, { voicing: 'unknown' }), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual(bindGuzhengWork(p, renderPlan(p, options), {}).ids, ['60-v1-rr2', '67-v2-rr1']);
  assert.ok(bindGuzhengWork(p, renderPlan(p), {}).ids.includes('57-v1-rr1'));
});

test('classic stays byte-identical and natural plays the recording beyond the attack', () => {
  const p = score([62]);
  const pcm = new Float32Array(48000);
  pcm.fill(0.4, 26000, 26040);
  const bank = wave => ({ renderGuzhengTrack: guzhengRenderer(new Map([['62-v1-rr1', wave]])) });
  const classic = bank(pcm.slice(0, 16800));
  const old = renderProject(p, {}, classic);
  assert.equal(old.metrics.voicing, 'classic');
  assert.deepEqual(old.L, renderProject(p, { voicing: 'classic' }, classic).L);
  assert.throws(() => renderProject(p, { voicing: 'natural' }, classic), { code: 'GUZHENG_RENDER_UNAVAILABLE' });
  for (const sampleRate of [16000, 24000, 44100, 48000]) {
    const result = renderProject(p, { sampleRate, voicing: 'natural' }, bank(pcm));
    assert.equal(result.metrics.voicing, 'natural');
    assert.ok(result.L.subarray(sampleRate / 2, sampleRate).some(x => Math.abs(x) > 0.01));
    assert.ok(result.R.subarray(sampleRate).some(x => Math.abs(x) > 1e-6));
  }
});

test('natural suppresses a 14 kHz recording before downsampling to buyer rates', () => {
  const p = score([62]);
  const wave = Float32Array.from({ length: 48000 }, (_, i) => Math.sin(2 * Math.PI * 14000 * i / 48000));
  const dsp = { renderGuzhengTrack: guzhengRenderer(new Map([['62-v1-rr1', wave]])) };
  for (const sampleRate of [16000, 24000]) {
    const { L } = renderProject(p, { sampleRate, voicing: 'natural' }, dsp);
    const section = L.subarray(sampleRate / 4, sampleRate / 2);
    assert.ok(Math.sqrt(section.reduce((sum, x) => sum + x * x, 0) / section.length) < 0.0001);
  }
});

test('stereo room has the reference delays, fixed gain and no feedback across FFT blocks', () => {
  const sr = 48000, [l, r] = roomImpulse(sr);
  assert.equal(l.length, 87263);
  assert.equal(l.findIndex(x => x !== 0), 528);
  assert.equal(r.findIndex(x => x !== 0), 720);
  assert.ok(Math.abs(l[863] + 0.03730504) < 1e-7);
  assert.ok(Math.abs(r[863] + 0.04975007) < 1e-7);
  const at = 174850, L = new Float32Array(at + l.length + 128), R = new Float32Array(L.length);
  L[at] = R[at] = 1;
  addRoom(L, R, sr);
  for (const [out, ir] of [[L, l], [R, r]]) {
    out[at] -= 1;
    for (let i = 0; i < out.length; i++) {
      if (Math.abs(out[i] - (ir[i - at] ?? 0) * 0.0052) > 1e-7) assert.fail('room mismatch at ' + i);
    }
  }
});
