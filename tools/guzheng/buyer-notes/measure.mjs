// Compare downloaded stereo PCM24 left channels. Windows are isolated by 5 s.
import assert from 'node:assert/strict';

const rate = 48000;
const hz = midi => 440 * 2 ** ((midi - 69) / 12);
const read = wav => Float64Array.from({ length: (wav.length - 44) / 6 }, (_, i) => wav.readIntLE(44 + i * 6, 3) / 8388608);

// Hann-windowed single-frequency DFT. Scan the known fundamental's vicinity
// rather than the largest broadband peak (which can be an overtone).
function magnitude(signal, t, frequency) {
  const center = Math.round(rate * t), n = 1200;
  let re = 0, im = 0;
  for (let i = -n; i < n; i += 4) {
    const x = signal[center + i] * (1 + Math.cos(Math.PI * i / n));
    const phase = 2 * Math.PI * frequency * i / rate;
    re += x * Math.cos(phase);
    im += x * Math.sin(phase);
  }
  return Math.hypot(re, im);
}
function cents(signal, t, midi) {
  let best = 0, peak = -1;
  for (let offset = -100; offset <= 200; offset += 2) {
    const power = magnitude(signal, t, hz(midi + offset / 100));
    if (power > peak) { peak = power; best = offset; }
  }
  return best;
}
function vibrato(signal) {
  const curve = Array.from({ length: 100 }, (_, i) => cents(signal, 5.35 + i / 100, 64));
  const crossings = curve.flatMap((v, i) => curve[i - 1] < 0 && v >= 0 ? [i] : []);
  return { curve, depthCents: (Math.max(...curve) - Math.min(...curve)) / 2,
    rateHz: crossings.length < 2 ? 0 : 100 * (crossings.length - 1) / (crossings.at(-1) - crossings[0]) };
}
// Detect attacks by a >2x jump in second-difference RMS in adjacent 10 ms bins.
function attacks(signal, start) {
  const times = [];
  let previous = 0;
  for (let bin = 0; bin < 160; bin++) {
    let sum = 0;
    for (let j = 0; j < 480; j++) {
      const i = start * rate + bin * 480 + j;
      sum += (signal[i] - 2 * signal[i - 1] + signal[i - 2]) ** 2;
    }
    const rms = Math.sqrt(sum / 480);
    if (rms > 0.001 && rms > previous * 2) times.push(bin * 10);
    previous = rms;
  }
  return times;
}
function analyze(signal) {
  const fundamental = magnitude(signal, 25.45, hz(74));
  const overtone = magnitude(signal, 25.45, 2 * hz(74));
  return { bendCents: [0.3, 0.45, 0.6, 0.8].map(t => cents(signal, t, 62)),
    vibrato: vibrato(signal), tremoloMs: attacks(signal, 10), glissandoMs: attacks(signal, 15),
    arpeggioMs: attacks(signal, 20), harmonicSecondToFirstDb: 20 * Math.log10(overtone / fundamental) };
}
export function measure(ornaments, plain) {
  const a = analyze(read(ornaments)), b = analyze(read(plain));
  console.log('音訊量測', JSON.stringify({ ornaments: a, plain: b }));
  assert.ok(a.bendCents.every((v, i) => Math.abs(v - [36, 89, 142, 160][i]) < 12));
  assert.ok(b.bendCents.every(v => Math.abs(v) < 10));
  assert.ok(Math.abs(a.vibrato.rateHz - 5) < 0.2 && Math.abs(a.vibrato.depthCents - 55) < 8);
  assert.ok(b.vibrato.depthCents < 5);
  for (const [name, count, step] of [['tremoloMs', 8, 125], ['glissandoMs', 6, 250], ['arpeggioMs', 3, 150]]) {
    assert.deepEqual(b[name], [0]);
    assert.equal(a[name].length, count);
    assert.ok(a[name].every((time, i) => Math.abs(time - i * step) <= 10));
  }
  assert.ok(a.harmonicSecondToFirstDb < b.harmonicSecondToFirstDb - 6);
  return { ornaments: a, plain: b, listening: '聽感未驗' };
}
