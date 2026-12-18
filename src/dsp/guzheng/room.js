// Reproduce the 48 kHz room without shipping an impulse file. PCG64 state
// and stream after seeding with 78. Normal draws use 256 equal-area strips.
function normalGenerator() {
  let state = 169470069338548507846137568444834496513n;
  function bits() {
    state = BigInt.asUintN(128, state * 47026247687942121848144207491837523525n + 192955473456261548304892403429825744703n);
    const x = BigInt.asUintN(64, state ^ (state >> 64n)), rotate = state >> 122n;
    return BigInt.asUintN(64, (x >> rotate) | (x << (64n - rotate)));
  }
  const uniform = () => Number(bits() >> 11n) / 2 ** 53;
  const edge = 3.654152885361009, area = 0.004928673233974655;
  const width = new Float64Array(256), density = new Float64Array(256);
  width[255] = edge;
  density[255] = Math.exp(-edge * edge / 2);
  width[0] = area / density[255];
  density[0] = 1;
  for (let i = 254; i > 0; i--) {
    density[i] = density[i + 1] + area / width[i + 1];
    width[i] = Math.sqrt(-2 * Math.log(density[i]));
  }
  return () => {
    for (;;) {
      const draw = bits(), i = Number(draw & 255n);
      const magnitude = Number((draw >> 9n) & 0xfffffffffffffn);
      const x = magnitude * width[i] / 2 ** 52;
      const signed = draw & 256n ? -x : x;
      if (x < (i === 1 ? 0 : width[(i + 255) & 255])) return signed;
      if (i === 0) {
        let extra;
        do { extra = -Math.log1p(-uniform()) / edge; } while (-2 * Math.log1p(-uniform()) <= extra * extra);
        return magnitude & 256 ? -edge - extra : edge + extra;
      }
      if (density[i] + uniform() * (density[i - 1] - density[i]) < Math.exp(-x * x / 2)) return signed;
    }
  };
}

// Two cascaded Butterworth sections per band, designed at 48 kHz.
function section(scale, sign, a1, a2) {
  let z1 = 0, z2 = 0;
  return x => {
    const y = scale * x + z1;
    z1 = sign * 2 * scale * x - a1 * y + z2;
    z2 = scale * x - a2 * y;
    return y;
  };
}

function impulse(normal, channel) {
  const low1 = section(0.014667059437943138, 1, -1.6494106128460229, 0.7106312888765944);
  const low2 = section(1, -1, -1.9675909364465096, 0.9682212811032682);
  const high1 = section(0.06745527388907195, 1, -1.0493595688261628, 0.5379783006421737);
  const high2 = section(1, -1, -1.6741510723307944, 0.7673201644070696);
  const pre = Math.floor(0.018 * 48000);
  const ir = new Float32Array(pre + 86400);
  let energy = 0;
  for (let i = 0; i < 86400; i++) {
    const noise = normal(), t = i / 48000;
    const low = low2(low1(noise)) * 10 ** (-3 * t / 1.3);
    ir[pre + i] = low + 0.6 * high2(high1(noise)) * 10 ** (-3 * t / 0.715);
    if (i < 2400) energy += low * low;
  }
  const early = Math.sqrt(energy / 2400) * 20;
  for (const [delay, level] of [[0.011 + 0.004 * channel, 2.2], [0.023 - 0.003 * channel, 1.7], [0.037 + 0.005 * channel, 1.3]]) {
    ir[Math.floor(delay * 48000)] += level * early;
  }
  return ir;
}

// Windowed sinc, preserving convolution gain (area) when changing rates.
export function roomImpulse(sampleRate) {
  const normal = normalGenerator();
  return [0, 1].map(channel => {
    const source = impulse(normal, channel);
    if (sampleRate === 48000) return source;
    const scale = sampleRate / 48000;
    const out = new Float32Array(Math.ceil(source.length * scale));
    for (let i = 0; i < out.length; i++) {
      const at = i / scale, center = Math.floor(at);
      let sum = 0;
      for (let j = Math.max(0, center - 47); j <= Math.min(source.length - 1, center + 48); j++) {
        const d = j - at, x = Math.PI * d * scale;
        sum += source[j] * (x ? Math.sin(x) / x : 1) * (0.5 + 0.5 * Math.cos(Math.PI * d / 48));
      }
      out[i] = sum;
    }
    return out;
  });
}

function fft(re, im, sine, inverse) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    while (j & bit) { j ^= bit; bit >>= 1; }
    j ^= bit;
    if (i < j) {
      const r = re[i], v = im[i];
      re[i] = re[j]; im[i] = im[j]; re[j] = r; im[j] = v;
    }
  }
  for (let size = 2; size <= n; size *= 2) {
    const half = size / 2, step = n / size;
    for (let start = 0; start < n; start += size) {
      for (let i = start, k = 0; i < start + half; i++, k += step) {
        const j = i + half, wr = sine[k + n / 4], wi = inverse ? sine[k] : -sine[k];
        const r = re[j] * wr - im[j] * wi, v = re[j] * wi + im[j] * wr;
        re[j] = re[i] - r; im[j] = im[i] - v;
        re[i] += r; im[i] += v;
      }
    }
  }
}

const invalidRoom = () => Object.assign(new Error('Nonfinite guzheng room signal'), { code: 'NONFINITE_AUDIO' });

// Overlap-save. Pack both impulse responses into one complex FFT. Save
// the dry history before mixing in-place, so no wet audio feeds back.
export function addRoom(L, R, sampleRate) {
  let dryEnergy = 0, onset = L.length;
  for (let i = 0; i < L.length; i++) {
    dryEnergy += L[i] ** 2 + R[i] ** 2;
    if (onset === L.length && L[i] + R[i] !== 0) onset = i;
  }
  if (!Number.isFinite(dryEnergy)) throw invalidRoom();
  if (!dryEnergy || onset === L.length) return 0;
  const [left, right] = roomImpulse(sampleRate);
  // Do not amplify FFT roundoff when the excerpt ends before any
  // reflection. Silence before the first arrival is exact in both passes.
  const first = onset + Math.min(left.findIndex(x => x !== 0), right.findIndex(x => x !== 0));
  if (first >= L.length) return 0;
  const history = new Float32Array(left.length - 1);
  const n = 2 ** Math.ceil(Math.log2(left.length * 2)), step = n - history.length;
  const sine = new Float32Array(3 * n / 4);
  for (let i = 0; i < sine.length; i++) sine[i] = Math.sin(2 * Math.PI * i / n);
  const hr = new Float32Array(n), hi = new Float32Array(n);
  hr.set(left); hi.set(right);
  fft(hr, hi, sine, false);
  const re = new Float32Array(n), im = new Float32Array(n);
  // One pass measures the unscaled stereo response. The second repeats the
  // convolution from silence and mixes with one gain for the entire window.
  // The input block is saved before any dry samples are overwritten.
  function convolve(gain) {
    history.fill(0);
    let wetEnergy = 0;
    for (let start = 0; start < L.length; start += step) {
      const count = Math.min(step, L.length - start);
      re.set(history); re.fill(0, history.length + count); im.fill(0);
      for (let i = 0; i < count; i++) re[history.length + i] = (L[start + i] + R[start + i]) / 2;
      history.set(re.subarray(step));
      fft(re, im, sine, false);
      for (let i = 0; i < n; i++) {
        const r = re[i] * hr[i] - im[i] * hi[i];
        im[i] = re[i] * hi[i] + im[i] * hr[i];
        re[i] = r;
      }
      fft(re, im, sine, true);
      for (let i = Math.max(0, first - start); i < count; i++) {
        const a = re[history.length + i] / n, b = im[history.length + i] / n;
        if (gain === undefined) wetEnergy += a * a + b * b;
        else {
          L[start + i] += gain * a;
          R[start + i] += gain * b;
        }
      }
    }
    return wetEnergy;
  }
  const wetEnergy = convolve();
  if (!Number.isFinite(wetEnergy)) throw invalidRoom();
  if (!wetEnergy) return 0;
  const gain = 10 ** (-11 / 20) * Math.sqrt(dryEnergy / wetEnergy);
  if (!Number.isFinite(gain)) throw invalidRoom();
  convolve(gain);
  return gain;
}
