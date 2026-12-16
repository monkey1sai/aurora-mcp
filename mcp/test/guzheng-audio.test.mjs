import assert from 'node:assert/strict';
import test from 'node:test';
import { nodeAdapter } from '../node-adapter.mjs';
import { createProject } from '../../src/creation/project.js';
import { GUZHENG_21, GUZHENG_21_TUNING } from '../../src/creation/guzheng/contract/score.js';
import { guzhengPerformancePlan } from '../../src/creation/guzheng/contract/performance.js';
import { renderPlan, renderProject } from '../../src/creation/render.js';
import { guzhengRenderer } from '../../src/dsp/guzheng/instrument.js';
import { pickGuzhengAttack } from '../../src/dsp/guzheng/selection.js';
import { guzhengRenderVoices, guzhengStrokes } from '../../src/dsp/guzheng/voices.js';

const bankDirectory = process.env.AURORA_TEST_GUZHENG_DIRECTORY;
const options = { sampleRate: 48000, bitDepth: 24, tailSeconds: 3 };
const projectFor = (notes, fields) => {
  const project = createProject({ seed: 15, instrument: GUZHENG_21 });
  project.globals['global.bpm'] = 60;
  project.lengthBeats = notes.length * 1.25;
  project.tracks[0].events = notes.map(([note, vel], index) => ({
    type: 'on', id: 'event-' + index, note, beat: index * 1.25, dur: 0.6, vel, ...(fields ? { guzheng: fields } : {}),
  }));
  return project;
};
const rms = (frames, from, to) => Math.sqrt(frames.slice(from, to).reduce((sum, frame) => sum + frame ** 2, 0) / (to - from));
const scoreField = value => ({ value, source: 'score', protected: true });
const hz = note => 440 * 2 ** ((note - 69) / 12);
function testStrokes(project) {
  const { tracks, bpm, seed } = guzhengPerformancePlan(project);
  return guzhengStrokes(tracks[0].events, bpm, seed);
}
function syntheticTrack(project, reads = [], output = options) {
  const wave = new Float32Array(16800);
  // The short synthetic contact makes reattacks measurable without loading the private bank.
  for (let i = 16; i < 160; i++) wave[i] = 0.72 * Math.sin((i - 16) / 4) * (160 - i) / 144;
  const bank = { get(id) { reads.push(id); return wave; } };
  return renderProject(project, output, { renderGuzhengTrack: guzhengRenderer(bank) });
}
function spectralAmplitude(frames, frequency, from, to) {
  let real = 0, imaginary = 0;
  const start = Math.round(from * 48000), end = Math.round(to * 48000);
  for (let i = start; i < end; i++) {
    const window = Math.sin(Math.PI * (i - start) / (end - start)) ** 2;
    const phase = 2 * Math.PI * frequency * i / 48000;
    real += frames[i] * window * Math.cos(phase);
    imaginary += frames[i] * window * Math.sin(phase);
  }
  return 4 * Math.hypot(real, imaginary) / (end - start);
}

test('root selection keeps deterministic round robins and gives strong A4 a different attack', () => {
  const event = { id: 'anchor', note: 69, vel: 0.32, fields: {} };
  const light = pickGuzhengAttack(event, 15);
  assert.match(light.id, /^67-v1-rr[12]$/);
  assert.deepEqual(pickGuzhengAttack(event, 15), light);
  assert.equal(pickGuzhengAttack({ ...event, vel: 0.84 }, 15).id, '67-v2-rr1');
  assert.ok(pickGuzhengAttack({ ...event, note: 38 }, 15).ratio < 0.5);
  assert.ok(pickGuzhengAttack({ ...event, note: 86 }, 15).ratio > 1.9);
});

test('strings ring after the pluck; pluck effort changes their spectrum independently of output gain', () => {
  // Deterministic impulse used only to test the modeled portion in isolation.
  const impulse = new Float32Array(16800);
  impulse[92] = 0.65;
  const dsp = { renderGuzhengTrack: guzhengRenderer(new Map([['62-v1-rr1', impulse]])) };
  const soft = renderProject(projectFor([[62, 0.30]]), options, dsp);
  const hard = renderProject(projectFor([[62, 0.84]]), options, dsp);
  const roughness = signal => {
    const voice = signal.slice(16800, 31200);
    let derivative = 0, energy = 0;
    for (let i = 1; i < voice.length; i++) {
      derivative += (voice[i] - voice[i - 1]) ** 2;
      energy += voice[i] ** 2;
    }
    return derivative / energy;
  };
  assert.ok(roughness(hard.L) > 1.10 * roughness(soft.L));
  assert.ok(rms(soft.L, 19200, 31200) > 0.002);
  assert.ok(rms(soft.L, 180000, 192000) < rms(soft.L, 19200, 31200) / 40);
  assert.equal(soft.metrics.warnings.length, 0);
  assert.ok(hard.L.some((value, i) => Math.abs(value - hard.R[i]) > 0.0001));
  assert.throws(() => renderProject(projectFor([[57, 0.5]]), options, dsp), { code: 'GUZHENG_RENDER_UNAVAILABLE' });
});

test('a damped pluck leaves more bridge resonance at an open string than at a nearby untuned pitch', () => {
  const sampleRate = options.sampleRate;
  const sample = new Float32Array(16800);
  const e4 = 440 * 2 ** ((64 - 69) / 12), f4 = 440 * 2 ** ((65 - 69) / 12);
  const { ratio } = pickGuzhengAttack({ id: 'event-0', note: 62, vel: 0.6, fields: {} }, 15);
  const excitationFrames = Math.round(sampleRate * ratio * 0.064);
  for (let i = 0; i < excitationFrames; i++) {
    const time = i / (sampleRate * ratio);
    const window = Math.sin(Math.PI * i / excitationFrames) ** 2;
    sample[i] = 0.17 * window * (Math.sin(2 * Math.PI * e4 * time) + Math.sin(2 * Math.PI * f4 * time));
  }
  const dsp = { renderGuzhengTrack: guzhengRenderer(new Map([['62-v1-rr1', sample]])) };
  const damped = projectFor([[62, 0.6]], { damp: {
    value: { offsetBeats: 0.07, hand: 'right' }, source: 'score', protected: true,
  } });
  const { L, R, metrics } = renderProject(damped, options, dsp);
  const ringing = (pitch, from, to) => {
    let sine = 0, cosine = 0;
    const start = Math.round(from * sampleRate), end = Math.round(to * sampleRate);
    for (let i = start; i < end; i++) {
      const window = Math.sin(Math.PI * (i - start) / (end - start)) ** 2;
      const phase = 2 * Math.PI * pitch * i / sampleRate;
      const sample = window * (L[i] + R[i]) / 2;
      sine += sample * Math.sin(phase);
      cosine += sample * Math.cos(phase);
    }
    return 4 * Math.hypot(sine, cosine) / (end - start);
  };
  const openString = ringing(e4, 0.25, 0.45);
  assert.ok(openString > 0.00005);
  assert.ok(openString > 4 * ringing(f4, 0.25, 0.45));
  assert.ok(ringing(e4, 0.9, 1.11) < openString / 5);
  assert.deepEqual(metrics.warnings, []);
});

test('tremolo rate follows seconds at the score tempo and alternating strokes retain effort', () => {
  const atRate = rate => {
    const score = projectFor([[69, 0.86]], { tremolo: scoreField({ rateHz: rate }) });
    score.globals['global.bpm'] = 120;
    score.tracks[0].events[0].dur = 1;
    return score;
  };
  const quickScore = atRate(8), slowScore = atRate(4);
  const strokes = testStrokes(quickScore);
  assert.deepEqual(strokes.map(s => s.beat), [0, 0.25, 0.5, 0.75]);
  assert.deepEqual(testStrokes(slowScore).map(s => s.beat), [0, 0.5]);
  assert.ok(strokes[1].velocity < strokes[0].velocity);
  assert.equal(strokes[0].attack.id, '67-v2-rr1');
  assert.match(strokes[1].attack.id, /^67-v1-rr[12]$/);
  const quick = syntheticTrack(quickScore).L, slow = syntheticTrack(slowScore).L;
  const contact = (audio, beatSeconds) => {
    const offset = Math.round(beatSeconds * 48000);
    let energy = 0;
    for (let i = offset + 1; i <= offset + 150; i++) energy += (audio[i] - audio[i - 1]) ** 2;
    return energy;
  };
  for (const time of [0.125, 0.375]) assert.ok(contact(quick, time) > 2 * contact(slow, time));
  assert.ok(contact(quick, 0.25) > 1.12 * contact(quick, 0.125));
  const softScore = atRate(8);
  softScore.tracks[0].events[0].vel = 0.30;
  assert.ok(contact(quick, 0) > 1.5 * contact(syntheticTrack(softScore).L, 0));
  const oddTempo = atRate(8);
  oddTempo.globals['global.bpm'] = 97;
  oddTempo.tracks[0].events[0].beat = 0.05;
  oddTempo.tracks[0].events[0].dur = 97 / 120;
  assert.equal(testStrokes(oddTempo).length, 4);
});

test('glissandi sound successive tuned strings in both directions, including the end string', () => {
  const fullUp = Array.from({ length: 21 }, (_, i) => 21 - i);
  const exercise = (from, to, direction, dur) => {
    const score = projectFor([[GUZHENG_21_TUNING[from - 1], 0.65]], {
      string: scoreField(from), glissando: scoreField({ direction, toString: to }),
    });
    score.lengthBeats = dur + 0.5;
    score.tracks[0].events[0].dur = dur;
    return score;
  };
  assert.deepEqual(testStrokes(exercise(21, 1, 'ascending', 4.2)).map(s => s.string), fullUp);
  assert.deepEqual(testStrokes(exercise(1, 21, 'descending', 4.2)).map(s => s.string), [...fullUp].reverse());
  for (const [from, to, direction, strings] of [[13, 9, 'ascending', [13, 12, 11, 10, 9]],
    [9, 13, 'descending', [9, 10, 11, 12, 13]]]) {
    const score = exercise(from, to, direction, 3);
    const played = testStrokes(score);
    const notes = strings.map(string => GUZHENG_21_TUNING[string - 1]);
    assert.deepEqual(played.map(s => s.event.note), notes);
    const reads = [];
    const audio = syntheticTrack(score, reads).L;
    assert.deepEqual(reads, played.map(s => s.attack.id));
    for (const [index, note] of notes.entries()) {
      const start = index * 0.6;
      const pitch = hz(note);
      const audible = spectralAmplitude(audio, pitch, start + 0.16, start + 0.38);
      assert.ok(audible > 0.003, `MIDI ${note} at ${start}s`);
      if (index) assert.ok(audible > 2 * spectralAmplitude(audio, pitch, start - 0.25, start - 0.03));
    }
  }
  assert.throws(() => testStrokes(exercise(13, 9, 'descending', 3)), { code: 'GUZHENG_TECHNIQUE_UNAVAILABLE' });
  assert.equal(testStrokes(exercise(11, 11, 'ascending', 0.4)).length, 1);
  const combined = exercise(13, 9, 'ascending', 3);
  combined.tracks[0].events[0].guzheng.tremolo = scoreField({ rateHz: 8 });
  assert.throws(() => testStrokes(combined), { code: 'GUZHENG_TECHNIQUE_UNAVAILABLE' });
});

test('harmonic partials follow the notated pitch, suppress the base mode and select the base-string attack', () => {
  const base = hz(62);
  for (const [partial, note] of [[2, 74], [3, 81], [8, 98]]) {
    const fields = { harmonic: scoreField({ partial }) };
    if (partial !== 3) fields.string = scoreField(11);
    const score = projectFor([[note, 0.68]], fields);
    const reads = [];
    const signal = syntheticTrack(score, reads).L;
    assert.deepEqual(reads, ['62-v1-rr1']);
    assert.equal(testStrokes(score)[0].string, 11);
    const amplitude = frequency => spectralAmplitude(signal, frequency, 0.33, 0.57);
    const target = amplitude(hz(note));
    assert.ok(target > 0.006);
    assert.ok(target > 14 * amplitude(base));
    assert.ok(target > 8 * amplitude(base * (partial === 2 ? 3 : 2)));
  }
  assert.throws(() => testStrokes(projectFor([[72, 0.68]], {
    string: scoreField(11), harmonic: scoreField({ partial: 2 }),
  })), { code: 'GUZHENG_TECHNIQUE_UNAVAILABLE' });
  const repeated = projectFor([[74, 0.68]], { string: scoreField(11), harmonic: scoreField({ partial: 2 }),
    tremolo: scoreField({ rateHz: 4 }) });
  const strikes = testStrokes(repeated);
  assert.deepEqual(strikes.map(({ beat, partial }) => [beat, partial]), [[0, 2], [0.25, 2], [0.5, 2]]);
  const reads = [];
  const signal = syntheticTrack(repeated, reads).L;
  assert.deepEqual(reads, ['62-v1-rr1', '62-v1-rr1', '62-v1-rr1']);
  assert.ok(spectralAmplitude(signal, hz(74), 0.28, 0.47) > 8 * spectralAmplitude(signal, base, 0.28, 0.47));
});

test('same-string attacks and dampers bound tremolo work and preserve the exact per-track frame limit', () => {
  const score = projectFor([[62, 0.65]], { tremolo: scoreField({ rateHz: 8 }) });
  score.tracks[0].events[0].dur = 1.2;
  score.tracks[0].events.push({ type: 'on', id: 'replacement', note: 62, beat: 0.3, dur: 0.5, vel: 0.80 });
  score.tracks[0].events.push({ type: 'on', id: 'damp-only', note: 62, beat: 0.4, dur: 0.4, vel: 0.6,
    guzheng: { pluck: scoreField('none'), damp: scoreField({ offsetBeats: 0.1, hand: 'right' }) } });
  const strokes = testStrokes(score);
  assert.deepEqual(strokes.map(({ beat, stop }) => [beat, stop]), [
    [0, 0.125], [0.125, 0.25], [0.25, 0.3], [0.3, 0.5],
  ]);
  const voices = guzhengRenderVoices(strokes, 60, 48000, 96000);
  assert.deepEqual(voices.map(v => v.duration), [17520, 17520, 13920, 21120]);
  const audio = syntheticTrack(score).L;
  assert.ok(rms(audio, 33600, 35700) < rms(audio, 16500, 18600) / 20);
  const long = { ...strokes[0], stop: Infinity };
  const boundary = [...Array(83).fill(long), { ...long, stop: 0.76 }];
  assert.equal(guzhengRenderVoices(boundary, 60, 48000, 240000).reduce((n, v) => n + v.duration, 0), 17_976_000);
  boundary[83] = { ...long, stop: 1.26 };
  assert.equal(guzhengRenderVoices(boundary, 60, 48000, 240000).reduce((n, v) => n + v.duration, 0), 18_000_000);
  boundary[83] = { ...long, stop: 1.26 + 1 / 48000 };
  assert.throws(() => guzhengRenderVoices(boundary, 60, 48000, 240000), { code: 'GUZHENG_RENDER_LIMIT' });
});

test('zero-frame and one-frame strikes leave no attack lookup in the renderer', () => {
  const score = projectFor([[69, 0.86]], { tremolo: scoreField({ rateHz: 8 }) });
  const [event] = score.tracks[0].events;
  event.dur = 0.1250005;
  score.lengthBeats = 0.125001;
  const strokes = testStrokes(score);
  assert.equal(guzhengRenderVoices(strokes, 60, 48000, 6000).length, 1);
  for (const [length, frames, lookups] of [[0.125001, 6001, 1], [0.125021, 6002, 2]]) {
    score.lengthBeats = length;
    const reads = [];
    const sound = syntheticTrack(score, reads, { ...options, tailSeconds: 0 });
    assert.equal(sound.L.length, frames);
    assert.equal(reads.length, lookups);
    assert.equal(reads[0], '67-v2-rr1');
    if (lookups === 2) assert.match(reads[1], /^67-v1-rr[12]$/);
    assert.ok(sound.L.some(value => value !== 0));
  }
});

test('dense bidirectional glissandi enforce the terminal voice bound without a total stroke cap', () => {
  const output = { sampleRate: 16000, tailSeconds: 0 };
  const build = (count, direction, ends = true) => {
    const ascending = direction === 'ascending';
    const from = ascending ? 11 : 10, to = ascending ? 10 : 11;
    const score = projectFor([[GUZHENG_21_TUNING[from - 1], 0.65]], {
      string: scoreField(from), glissando: scoreField({ direction, toString: to }),
    });
    score.lengthBeats = ends ? 0.05 : 0.26;
    const [event] = score.tracks[0].events;
    score.tracks[0].events = Array.from({ length: count }, (_, i) => ({ ...event, id: `gliss-${i}`,
      beat: ends ? 0.048 : i < 1500 ? 0 : 0.258, dur: 0.002 }));
    return score;
  };
  for (const direction of ['ascending', 'descending']) {
    const bounded = build(4096, direction);
    const plan = renderPlan(bounded, output);
    const voices = guzhengRenderVoices(testStrokes(bounded), 60, plan.sampleRate, plan.frames);
    assert.equal(voices.filter(v => v.start + v.duration === plan.frames).length, 8192);
    const reads = [];
    assert.ok(syntheticTrack(bounded, reads, output).L.some(value => value !== 0));
    assert.equal(reads.length, 8192);
    const over = build(4097, direction);
    const rejectedReads = [];
    assert.throws(() => syntheticTrack(over, rejectedReads, output), { code: 'GUZHENG_RENDER_LIMIT' });
    assert.deepEqual(rejectedReads, []);
    // The same strokes fit when they have room to decay; the bound counts only voices reaching the end.
    const room = build(4097, direction, false);
    const extent = renderPlan(room, output);
    const long = guzhengRenderVoices(testStrokes(room), 60, extent.sampleRate, extent.frames);
    assert.equal(long.length, 8194);
    assert.equal(long.filter(v => v.start + v.duration === extent.frames).length, 5196);
  }
});

test('a sustained long tremolo renders when the requested output rate fits the per-track budget', () => {
  const score = projectFor([[69, 0.86]], { tremolo: scoreField({ rateHz: 24 }) });
  score.lengthBeats = score.tracks[0].events[0].dur = 60;
  const reads = [];
  const render = syntheticTrack(score, reads, { ...options, sampleRate: 16000, tailSeconds: 2 });
  assert.equal(render.L.length, 62 * 16000);
  assert.equal(reads.length, 60 * 24);
  assert.ok(rms(render.L, 16000, 18000) > 0.0001);
  assert.ok(rms(render.L, 944000, 946000) > 0.0001);
  assert.ok(rms(render.L, 988000, 990000) < rms(render.L, 944000, 946000) / 8);
});

test('the Node host renders exact stereo PCM with the private bank and issues no public artifact', {
  skip: !bankDirectory && 'requires the isolated CC0 PCM test bank',
}, async () => {
  let active = true, checks = 0;
  const adapter = nodeAdapter({
    baseUrl: 'http://127.0.0.1:12345',
    guzheng: { directory: bankDirectory, ownerHash: 'a'.repeat(64), revalidate: async () => { checks++; return active; } },
  });
  const score = projectFor([[38, 0.6], [62, 0.58], [86, 0.62]]);
  try {
    const result = await adapter.render(score, options);
    assert.equal(result.status, 'artifact-ready');
    assert.equal(result.bytes, 44 + Math.ceil(6.75 * 48000) * 6);
    assert.ok(!Object.keys(result).some(name => /url|uri|path/i.test(name)));
    assert.ok(result.metrics.peakDbFS > -24 && result.metrics.peakDbFS < 0);
    const bytes = await adapter.readGuzhengPreview(result.id);
    assert.equal(bytes.subarray(0, 4).toString(), 'RIFF');
    assert.equal(bytes.readUInt16LE(20), 1);
    assert.equal(bytes.readUInt16LE(22), 2);
    assert.equal(bytes.readUInt32LE(24), 48000);
    assert.equal(bytes.readUInt16LE(34), 24);
    assert.equal(bytes.readUInt32LE(40), bytes.length - 44);
    await assert.rejects(adapter.readArtifact(result.id, 'wav'), { code: 'GUZHENG_ACCESS_DENIED' });
    active = false;
    await assert.rejects(adapter.readGuzhengPreview(result.id), { code: 'GUZHENG_ACCESS_DENIED' });
    assert.ok(checks >= 9);
  } finally {
    await adapter.close();
  }
});
