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

test('stereo room has the reference delays, -11 dB stereo RMS and no feedback across FFT blocks', () => {
  const sr = 48000, [l, r] = roomImpulse(sr);
  assert.equal(l.length, 87263);
  assert.equal(l.findIndex(x => x !== 0), 528);
  assert.equal(r.findIndex(x => x !== 0), 720);
  assert.ok(Math.abs(l[863] + 0.03730504) < 1e-7);
  assert.ok(Math.abs(r[863] + 0.04975007) < 1e-7);
  const at = 174850, L = new Float32Array(at + l.length + 128), R = new Float32Array(L.length);
  L[at] = R[at] = 1;
  const energy = a => a.reduce((sum, x) => sum + x * x, 0);
  const expected = 10 ** (-11 / 20) * Math.sqrt(2 / (energy(l) + energy(r)));
  assert.ok(Math.abs(addRoom(L, R, sr) - expected) < 1e-8);
  for (const [out, ir] of [[L, l], [R, r]]) {
    out[at] -= 1;
    for (let i = 0; i < out.length; i++) {
      if (Math.abs(out[i] - (ir[i - at] ?? 0) * expected) > 1e-7) assert.fail('room mismatch at ' + i);
    }
  }
  assert.ok(Math.abs(10 * Math.log10((energy(L) + energy(R)) / 2) + 11) < 1e-5);
});

test('natural room rejects nonfinite input and leaves silence or a missing wet window untouched', () => {
  const l = new Float32Array(800), r = new Float32Array(800);
  assert.equal(addRoom(l, r, 48000), 0);
  l[799] = 0.5;
  assert.equal(addRoom(l, r, 48000), 0);
  assert.equal(l[799], 0.5);
  r[799] = -0.5;
  assert.equal(addRoom(l, r, 48000), 0);
  l[0] = Infinity;
  assert.throws(() => addRoom(l, r, 48000), { code: 'NONFINITE_AUDIO' });
});

test('natural quantizes scaled dry samples before cropping, then applies one room, gain and fade', () => {
  const p = score([62]);
  p.globals['master.volume'] = -6;
  const sr = 48000, start = 1500, end = 4900;
  const options = { voicing: 'natural', sampleRate: sr, normalize: true, fadeSeconds: 0.02 };
  const dry = () => {
    const l = new Float32Array(renderPlan(p, options).frames), r = new Float32Array(l.length);
    l[50] = 0.8; // must not excite reflections inside the excerpt
    l[start] = 0.07123456; r[start] = 0.03598765;
    r[end - 481] = 0.04023456;
    return { L: l, R: r };
  };
  const result = renderProject(p, options, { naturalWindow: { start, end }, renderGuzhengTrack: dry });
  const { L, R } = dry();
  const channels = [L, R].map(x => x.slice(start, end).map(v =>
    Math.round(Math.fround(v * 10 ** (-6 / 20)) * 8388607) / 8388608));
  const gain = addRoom(...channels, sr);
  assert.equal(result.plan.wetGain, gain);
  const scale = 0.891 / Math.max(...channels.map(x => Math.max(...x.map(Math.abs))));
  for (const [index, channel] of channels.entries()) {
    const expected = channel.map((x, i) => x * scale * Math.min(1, (channel.length - i - 1) / 959));
    assert.deepEqual(index ? result.R : result.L, expected);
  }
});
