// Pure-JS acoustic & structural timbre analysis and loudness calibration.
// Pure ES module: zero random globals, zero DOM globals, zero Node built-ins.
// Note: renderOffline (from ../dsp/synth.js) is only invoked inside
// inspectTimbreAcoustic() and calibratePatchLoudness() so static analysis
// never instantiates Synth or wavetables.

import { DEFAULTS } from '../dsp/params.js';
import { renderOffline } from '../dsp/synth.js';
import { PHRASES, DEMO_FOR_CATEGORY, getPhrase, phraseDuration, phraseEnd, phraseToTimedEvents } from '../../tools/phrases.mjs';
import { validatePatch, copy, bounded, fail } from './project.js';

const LOG10 = Math.log10;
const DB_FLOOR = -200;
const db20 = x => (x > 1e-10 ? 20 * LOG10(x) : DB_FLOOR);
const db10 = x => (x > 1e-20 ? 10 * LOG10(x) : DB_FLOOR);
const r2 = x => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
const r4 = x => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10000) / 10000);
const r6 = x => (x == null || !Number.isFinite(x) ? null : Math.round(x * 1000000) / 1000000);
const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);

// ───────────────────────── Pure-JS Radix-2 FFT & Window Cache ─────────────────────────

class FFTPlan {
  constructor(n) {
    this.n = n;
    const bits = Math.log2(n) | 0;
    this.rev = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      this.rev[i] = r;
    }
    this.cos = new Float64Array(n >> 1);
    this.sin = new Float64Array(n >> 1);
    for (let k = 0; k < (n >> 1); k++) {
      this.cos[k] = Math.cos((2 * Math.PI * k) / n);
      this.sin[k] = Math.sin((2 * Math.PI * k) / n);
    }
  }

  transform(re, im) {
    const { n, rev, cos, sin } = this;
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1;
      const step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let j = 0, k = 0; j < half; j++, k += step) {
          const wr = cos[k];
          const wi = -sin[k];
          const a = i + j;
          const b = a + half;
          const tr = re[b] * wr - im[b] * wi;
          const ti = re[b] * wi + im[b] * wr;
          re[b] = re[a] - tr;
          im[b] = im[a] - ti;
          re[a] += tr;
          im[a] += ti;
        }
      }
    }
  }
}

const fftPlanCache = new Map();
const hannWindowCache = new Map();

function getFFTPlan(n) {
  let p = fftPlanCache.get(n);
  if (!p) {
    p = new FFTPlan(n);
    fftPlanCache.set(n, p);
  }
  return p;
}

function getHannWindow(n) {
  let w = hannWindowCache.get(n);
  if (!w) {
    w = new Float64Array(n);
    for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
    hannWindowCache.set(n, w);
  }
  return w;
}

function stereoPowerFrame(fft, win, L, R, center, re, im, out) {
  const n = fft.n;
  const len = L.length;
  const start = center - (n >> 1);
  let ms = 0;
  for (let i = 0; i < n; i++) {
    const j = start + i;
    if (j >= 0 && j < len) {
      const w = win[i];
      const l = L[j] * w;
      const r = R[j] * w;
      re[i] = l;
      im[i] = r;
      ms += l * l + r * r;
    } else {
      re[i] = 0;
      im[i] = 0;
    }
  }
  fft.transform(re, im);
  const h = n >> 1;
  for (let k = 0; k <= h; k++) {
    const k2 = (n - k) & (n - 1);
    out[k] = 0.25 * (re[k] * re[k] + im[k] * im[k] + re[k2] * re[k2] + im[k2] * im[k2]);
  }
  return ms;
}

// ───────────────────────── ITU-R BS.1770-4 K-Weighting LUFS ─────────────────────────

function kWeightingCoefs(fs) {
  // Stage 1: +4 dB high shelf (~1682 Hz); Stage 2: RLB high-pass (~38.1 Hz).
  // Analog prototypes solved via bilinear transform for any fs (clamped below Nyquist).
  const f1 = Math.min(1681.974450955533, 0.45 * fs);
  const G = 3.999843853973347;
  const Q1 = 0.7071752369554196;
  const K1 = Math.tan((Math.PI * f1) / fs);
  const Vh = 10 ** (G / 20);
  const Vb = Vh ** 0.4996667741545416;
  const a01 = 1 + K1 / Q1 + K1 * K1;
  const s1 = {
    b0: (Vh + (Vb * K1) / Q1 + K1 * K1) / a01,
    b1: (2 * (K1 * K1 - Vh)) / a01,
    b2: (Vh - (Vb * K1) / Q1 + K1 * K1) / a01,
    a1: (2 * (K1 * K1 - 1)) / a01,
    a2: (1 - K1 / Q1 + K1 * K1) / a01,
  };

  const f2 = Math.min(38.13547087602444, 0.45 * fs);
  const Q2 = 0.5003270373238773;
  const K2 = Math.tan((Math.PI * f2) / fs);
  const a02 = 1 + K2 / Q2 + K2 * K2;
  const s2 = {
    b0: 1 / a02,
    b1: -2 / a02,
    b2: 1 / a02,
    a1: (2 * (K2 * K2 - 1)) / a02,
    a2: (1 - K2 / Q2 + K2 * K2) / a02,
  };
  return [s1, s2];
}

function biquadInto(x, y, c) {
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  const { b0, b1, b2, a1, a2 } = c;
  for (let i = 0; i < x.length; i++) {
    const xi = x[i];
    const yi = b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1;
    x1 = xi;
    y2 = y1;
    y1 = yi;
    y[i] = yi;
  }
  return y;
}

function computeLufs(L, R, fs) {
  const n = L.length;
  if (!n) return { integrated: null, momentaryMax: null, shortTermMax: null };
  const [s1, s2] = kWeightingCoefs(fs);
  const tmp = new Float64Array(n);
  const kL = new Float64Array(n);
  const kR = new Float64Array(n);
  biquadInto(biquadInto(L, tmp, s1), kL, s2);
  biquadInto(biquadInto(R, tmp, s1), kR, s2);

  const sub = Math.max(1, Math.round(fs * 0.1));
  const nSub = Math.floor(n / sub);
  const subMs = new Float64Array(Math.max(1, nSub));
  for (let b = 0; b < nSub; b++) {
    let s = 0;
    for (let i = b * sub, e = i + sub; i < e; i++) s += kL[i] * kL[i] + kR[i] * kR[i];
    subMs[b] = s / sub;
  }

  const lk = z => (z > 0 ? -0.691 + 10 * LOG10(z) : -Infinity);
  const blocks = [];
  if (nSub < 4) {
    let s = 0;
    for (let i = 0; i < n; i++) s += kL[i] * kL[i] + kR[i] * kR[i];
    blocks.push(s / n);
  } else {
    for (let b = 0; b + 4 <= nSub; b++) {
      blocks.push((subMs[b] + subMs[b + 1] + subMs[b + 2] + subMs[b + 3]) / 4);
    }
  }

  let momentaryMax = -Infinity;
  for (const z of blocks) momentaryMax = Math.max(momentaryMax, lk(z));

  const absGated = blocks.filter(z => lk(z) > -70);
  let integrated = null;
  if (absGated.length) {
    const relGate = lk(absGated.reduce((a, b) => a + b, 0) / absGated.length) - 10;
    const gated = absGated.filter(z => lk(z) > relGate);
    if (gated.length) integrated = lk(gated.reduce((a, b) => a + b, 0) / gated.length);
  }

  let shortTermMax = momentaryMax;
  if (nSub >= 30) {
    let s = 0;
    let stMax = -Infinity;
    for (let b = 0; b < nSub; b++) {
      s += subMs[b];
      if (b >= 30) s -= subMs[b - 30];
      if (b >= 29) stMax = Math.max(stMax, lk(s / 30));
    }
    shortTermMax = stMax;
  }

  const fin = v => (Number.isFinite(v) ? v : null);
  return {
    integrated: fin(integrated),
    momentaryMax: fin(momentaryMax),
    shortTermMax: fin(shortTermMax),
  };
}

// ───────────────────────── 4x Oversampled True Peak ─────────────────────────

const TP_TAPS = 16;
const TP_COEF = (() => {
  const i0 = x => {
    let s = 1, t = 1;
    for (let k = 1; k < 40; k++) {
      t *= (x / (2 * k)) ** 2;
      s += t;
    }
    return s;
  };
  const beta = 8;
  const norm = i0(beta);
  const out = [];
  for (let p = 1; p < 4; p++) {
    const c = new Float64Array(2 * TP_TAPS);
    let sum = 0;
    for (let j = -TP_TAPS; j < TP_TAPS; j++) {
      const tau = p / 4 - j;
      const sinc = tau === 0 ? 1 : Math.sin(Math.PI * tau) / (Math.PI * tau);
      const ratio = tau / (TP_TAPS + 1);
      const w = Math.abs(ratio) >= 1 ? 0 : i0(beta * Math.sqrt(1 - ratio * ratio)) / norm;
      c[j + TP_TAPS] = sinc * w;
      sum += sinc * w;
    }
    for (let k = 0; k < c.length; k++) c[k] /= sum;
    out.push(c);
  }
  return out;
})();

function truePeak4x(x, samplePeak) {
  const n = x.length;
  let tp = samplePeak;
  const thr = samplePeak * 0.3;
  for (let i = 0; i < n - 1; i++) {
    if (Math.abs(x[i]) < thr && Math.abs(x[i + 1]) < thr) continue;
    for (let p = 0; p < 3; p++) {
      const c = TP_COEF[p];
      let acc = 0;
      for (let j = -TP_TAPS; j < TP_TAPS; j++) {
        const k = i + j;
        if (k >= 0 && k < n) acc += x[k] * c[j + TP_TAPS];
      }
      const a = Math.abs(acc);
      if (a > tp) tp = a;
    }
  }
  return tp;
}

// ───────────────────────── 150 Hz 2nd-Order LPF Low-End Correlation ─────────────────────────

function lowEndCorrelation150(L, R, n, sr) {
  if (!n) return 1;
  const fc = Math.min(150, 0.4 * sr);
  const w0 = (2 * Math.PI * fc) / sr;
  const cosW = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * Math.SQRT1_2);
  const a0 = 1 + alpha;
  const b0 = ((1 - cosW) * 0.5) / a0;
  const b1 = (1 - cosW) / a0;
  const b2 = b0;
  const a1 = (-2 * cosW) / a0;
  const a2 = (1 - alpha) / a0;

  let lx1 = 0, lx2 = 0, ly1 = 0, ly2 = 0;
  let rx1 = 0, rx2 = 0, ry1 = 0, ry2 = 0;
  let qL = 0, qR = 0, lr = 0;

  for (let i = 0; i < n; i++) {
    const xl = L[i];
    const yl = b0 * xl + b1 * lx1 + b2 * lx2 - a1 * ly1 - a2 * ly2;
    lx2 = lx1; lx1 = xl; ly2 = ly1; ly1 = yl;

    const xr = R[i];
    const yr = b0 * xr + b1 * rx1 + b2 * rx2 - a1 * ry1 - a2 * ry2;
    rx2 = rx1; rx1 = xr; ry2 = ry1; ry1 = yr;

    qL += yl * yl;
    qR += yr * yr;
    lr += yl * yr;
  }

  if (qL <= 1e-16 && qR <= 1e-16) return 1;
  if (qL <= 1e-16 || qR <= 1e-16) return 0;
  return clamp(lr / Math.sqrt(qL * qR), -1, 1);
}

// ───────────────────────── Envelope / Decay Helpers ─────────────────────────

function computeEnvelopeMetrics(L, R, n, sr, lastNoteOff) {
  if (!n) return { onsetMs: null, t60Sec: null };

  // 1 ms peak envelope with 12 ms trailing max-hold for onset time to -3 dB of peak.
  const h1 = Math.max(1, Math.round(sr / 1000));
  const nH1 = Math.ceil(n / h1);
  const pk1 = new Float32Array(nH1);
  for (let b = 0; b < nH1; b++) {
    let m = 0;
    for (let i = b * h1, e = Math.min(n, i + h1); i < e; i++) {
      const a = Math.max(Math.abs(L[i]), Math.abs(R[i]));
      if (a > m) m = a;
    }
    pk1[b] = m;
  }
  const hold = new Float32Array(nH1);
  for (let b = 0; b < nH1; b++) {
    let m = 0;
    for (let j = Math.max(0, b - 11); j <= b; j++) if (pk1[j] > m) m = pk1[j];
    hold[b] = m;
  }
  let gMax = 0;
  for (let b = 0; b < nH1; b++) if (hold[b] > gMax) gMax = hold[b];

  let onsetMs = null;
  if (gMax > 1e-6) {
    let on = 0;
    while (on < nH1 && hold[on] < gMax * 0.01) on++;
    const target3dB = gMax * (10 ** (-3 / 20));
    let p3 = on;
    while (p3 < nH1 && hold[p3] < target3dB) p3++;
    if (p3 < nH1) onsetMs = (((p3 - on) * h1) / sr) * 1000;
  }

  // 5 ms hop / 20 ms centered RMS envelope for T60 decay estimation.
  const h5 = Math.max(1, Math.round(sr * 0.005));
  const nH5 = Math.ceil(n / h5);
  const ms5 = new Float64Array(nH5);
  for (let b = 0; b < nH5; b++) {
    let s = 0;
    const i0 = b * h5;
    const e = Math.min(n, i0 + h5);
    for (let i = i0; i < e; i++) s += L[i] * L[i] + R[i] * R[i];
    ms5[b] = s / (2 * Math.max(1, e - i0));
  }
  const env = new Float64Array(nH5);
  for (let b = 0; b < nH5; b++) {
    let s = 0, c = 0;
    for (let j = b - 2; j <= b + 1; j++) {
      if (j >= 0 && j < nH5) {
        s += ms5[j];
        c++;
      }
    }
    env[b] = db10(s / Math.max(1, c));
  }

  const hopSec = h5 / sr;
  const silenceDb = -80;
  let startIdx = 0;
  if (lastNoteOff != null && Number.isFinite(lastNoteOff)) {
    startIdx = clamp(Math.round(lastNoteOff / hopSec), 0, Math.max(0, nH5 - 1));
  } else {
    for (let b = 1; b < nH5; b++) if (env[b] > env[startIdx]) startIdx = b;
  }

  let t60Sec = null;
  if (startIdx >= 0 && startIdx < nH5 && env[startIdx] > silenceDb) {
    const top = env[startIdx];
    for (let b = startIdx + 1; b < nH5; b++) {
      if (env[b] <= top - 60) {
        t60Sec = (b - startIdx) * hopSec;
        break;
      }
    }
    if (t60Sec === null) {
      let s = startIdx;
      while (s < nH5 && env[s] > top - 5) s++;
      let e = s;
      while (e < nH5 && env[e] > top - 35 && env[e] > silenceDb) e++;
      if (e - s >= 8 && env[s] - env[Math.min(e, nH5 - 1)] >= 10) {
        let sx = 0, sy = 0, sxx = 0, sxy = 0, cnt = 0;
        for (let b = s; b < e; b++) {
          const x = b * hopSec;
          const y = env[b];
          sx += x; sy += y; sxx += x * x; sxy += x * y; cnt++;
        }
        const denom = cnt * sxx - sx * sx;
        const slope = denom !== 0 ? (cnt * sxy - sx * sy) / denom : 0;
        if (slope < 0) t60Sec = (s - startIdx) * hopSec + 55 / -slope;
      }
    }
  }

  return { onsetMs, t60Sec };
}

// ───────────────────────── Public: analyzeTimbreAudio ─────────────────────────

/**
 * Pure-JS acoustic analysis of a rendered stereo buffer.
 * @param {Float32Array} L
 * @param {Float32Array} [R=L]
 * @param {number} [sr=24000]
 * @param {{ lastNoteOff?: number, tailStart?: number }} [opts]
 */
export function analyzeTimbreAudio(L, R = L, sr = 24000, { lastNoteOff, tailStart } = {}) {
  const chR = R || L;
  const n = Math.min(L.length, chR.length);
  bounded(sr, 8000, 192000, 'sampleRate');

  let nanCount = 0, infCount = 0;
  for (let i = 0; i < n; i++) {
    const l = L[i], r = chR[i];
    if (l !== l) nanCount++; else if (!Number.isFinite(l)) infCount++;
    if (r !== r) nanCount++; else if (!Number.isFinite(r)) infCount++;
  }
  let sLBuf = L, sRBuf = chR;
  if (nanCount || infCount) {
    sLBuf = new Float32Array(n);
    sRBuf = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      sLBuf[i] = Number.isFinite(L[i]) ? L[i] : 0;
      sRBuf[i] = Number.isFinite(chR[i]) ? chR[i] : 0;
    }
  }

  let pkL = 0, pkR = 0, sumL = 0, sumR = 0, qL = 0, qR = 0, lr = 0, clipCount = 0, sM = 0, sS = 0;
  for (let i = 0; i < n; i++) {
    const l = sLBuf[i], r = sRBuf[i];
    const al = l < 0 ? -l : l, ar = r < 0 ? -r : r;
    if (al > pkL) pkL = al;
    if (ar > pkR) pkR = ar;
    if (al > 1 || ar > 1) clipCount++;
    sumL += l; sumR += r;
    qL += l * l; qR += r * r; lr += l * r;
    const m = 0.5 * (l + r);
    const s = 0.5 * (l - r);
    sM += m * m;
    sS += s * s;
  }

  const peak = Math.max(pkL, pkR);
  const msAll = n ? (qL + qR) / (2 * n) : 0;
  const tp = n ? Math.max(truePeak4x(sLBuf, pkL), sRBuf === sLBuf ? 0 : truePeak4x(sRBuf, pkR)) : 0;
  const loud = computeLufs(sLBuf, sRBuf, sr);
  const dcL = n ? sumL / n : 0;
  const dcR = n ? sumR / n : 0;
  const stereoCorrelation = qL > 0 && qR > 0 ? clamp(lr / Math.sqrt(qL * qR), -1, 1) : (qL > 0 || qR > 0 ? 0 : 1);
  const stereoWidth = sM > 1e-20 ? Math.sqrt(sS / sM) : sS > 1e-20 ? 10 : 0;
  const lowEndCorrelation = lowEndCorrelation150(sLBuf, sRBuf, n, sr);

  // Tail silence check (last 100 ms or from tailStart if provided).
  const tailIdx = tailStart != null && Number.isFinite(tailStart)
    ? clamp(Math.round(tailStart * sr), 0, n)
    : Math.max(0, n - Math.round(sr * 0.1));
  let tailSum = 0;
  const tailLen = Math.max(0, n - tailIdx);
  for (let i = tailIdx; i < n; i++) tailSum += sLBuf[i] * sLBuf[i] + sRBuf[i] * sRBuf[i];
  const tailMs = tailLen > 0 ? tailSum / (2 * tailLen) : 0;
  const tailRmsDbFS = db10(tailMs);
  const tailSilent = tailLen === 0 || tailRmsDbFS < -70;

  // STFT spectral analysis (centroid & 7-band energy).
  const N = sr >= 32000 ? 4096 : 2048;
  const hop = N >> 2;
  const fft = getFFTPlan(N);
  const win = getHannWindow(N);
  let w2 = 0;
  for (let i = 0; i < N; i++) w2 += win[i] * win[i];

  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const P = new Float64Array((N >> 1) + 1);
  const ltas = new Float64Array((N >> 1) + 1);
  const binHz = sr / N;
  const nFrames = n ? Math.floor(n / hop) + 1 : 0;
  const frameCent = new Float64Array(nFrames);
  const frameDb = new Float64Array(nFrames);

  for (let f = 0; f < nFrames; f++) {
    const ms = stereoPowerFrame(fft, win, sLBuf, sRBuf, f * hop, re, im, P);
    frameDb[f] = db10(ms / (2 * w2));
    let mSum = 0, fSum = 0;
    for (let k = 1; k <= (N >> 1); k++) {
      const weight = k === (N >> 1) ? 1 : 2;
      ltas[k] += P[k] * weight;
      const mag = Math.sqrt(P[k]);
      mSum += mag;
      fSum += mag * k * binHz;
    }
    frameCent[f] = mSum > 0 ? fSum / mSum : 0;
  }

  let loudestFrame = DB_FLOOR;
  for (let f = 0; f < nFrames; f++) if (frameDb[f] > loudestFrame) loudestFrame = frameDb[f];
  const gate = Math.max(-70, loudestFrame - 60);
  let cNum = 0, cDen = 0;
  for (let f = 0; f < nFrames; f++) {
    if (frameDb[f] < gate) continue;
    const wgt = 10 ** (frameDb[f] / 10);
    cNum += frameCent[f] * wgt;
    cDen += wgt;
  }
  const centroidHz = cDen > 0 ? cNum / cDen : null;

  let eTot = 0, eSub = 0, eLow = 0, eLowMid = 0, ePresence = 0, eHarsh = 0, eBrilliance = 0, eAir = 0;
  for (let k = 1; k <= (N >> 1); k++) {
    const f = k * binHz;
    const e = ltas[k];
    eTot += e;
    if (f < 80) eSub += e;
    else if (f < 250) eLow += e;
    else if (f < 800) eLowMid += e;
    else if (f < 2500) ePresence += e;
    else if (f < 5000) eHarsh += e;
    else if (f < 10000) eBrilliance += e;
    else eAir += e;
  }

  const rel = e => (eTot > 0 ? db10(e / eTot) : DB_FLOOR);
  const absDb = e => (eTot > 0 && msAll > 0 ? db10(msAll * (e / eTot)) : DB_FLOOR);
  const peakDbFS = db20(peak);
  const rmsDbFS = db10(msAll);
  const envMetrics = computeEnvelopeMetrics(sLBuf, sRBuf, n, sr, lastNoteOff);

  return {
    sampleRate: sr,
    durationSec: r4(n / sr),
    nonFiniteCount: nanCount + infCount,
    clipCount,
    peakDbFS: r2(peakDbFS),
    truePeakDbFS: r2(db20(tp)),
    rmsDbFS: r2(rmsDbFS),
    lufs: r2(loud.integrated),
    lufsMomentaryMax: r2(loud.momentaryMax),
    lufsShortTermMax: r2(loud.shortTermMax),
    crestDb: r2(msAll > 0 ? peakDbFS - rmsDbFS : 0),
    dcOffset: r6(Math.max(Math.abs(dcL), Math.abs(dcR))),
    tailSilent,
    tailRmsDbFS: r2(tailRmsDbFS),
    centroidHz: centroidHz == null ? null : Math.round(centroidHz),
    bands: {
      sub: r2(rel(eSub)),
      low: r2(rel(eLow)),
      lowMid: r2(rel(eLowMid)),
      presence: r2(rel(ePresence)),
      harsh: r2(rel(eHarsh)),
      brilliance: r2(rel(eBrilliance)),
      air: r2(rel(eAir)),
    },
    bandsDb: {
      sub: r2(absDb(eSub)),
      low: r2(absDb(eLow)),
      lowMid: r2(absDb(eLowMid)),
      presence: r2(absDb(ePresence)),
      harsh: r2(absDb(eHarsh)),
      brilliance: r2(absDb(eBrilliance)),
      air: r2(absDb(eAir)),
    },
    stereoWidth: r4(stereoWidth),
    stereoCorrelation: r4(stereoCorrelation),
    lowEndCorrelation: r4(lowEndCorrelation),
    onsetMs: r2(envMetrics.onsetMs),
    t60Sec: r2(envMetrics.t60Sec),
  };
}

// ───────────────────────── Static Structural Audit ─────────────────────────

function normalizeRole(role, category) {
  const raw = String(role || category || 'keys').trim().toLowerCase();
  return raw || 'keys';
}

function collectActiveModSlots(p) {
  const active = [];
  for (let i = 1; i <= 8; i++) {
    const src = p[`mod${i}.src`];
    const dst = p[`mod${i}.dst`];
    const amt = p[`mod${i}.amt`];
    if (src && src !== 'none' && dst && dst !== 'none' && Math.abs(amt) > 1e-4) {
      active.push({ slot: i, src, dst, amt });
    }
  }
  return active;
}

/**
 * Pure structural / parameter audit of a patch (never instantiates Synth).
 * @param {object} patch
 * @param {{ role?: string }} [opts]
 */
export function inspectTimbreStatic(patch, { role } = {}) {
  validatePatch(patch);
  const effectiveRole = normalizeRole(role, patch.category);
  const p = { ...DEFAULTS, ...(patch.params || {}) };
  const modSlots = collectActiveModSlots(p);
  const macros = Array.isArray(patch.macros) ? patch.macros : [];

  const isSourceModulated = id =>
    modSlots.some(m => m.dst === id) ||
    macros.some(m => Array.isArray(m.targets) && m.targets.some(t => t.id === id && Math.abs(t.amount) > 1e-4));

  const activeSources = [];
  if (p['osc1.on'] && (p['osc1.level'] > 0.01 || isSourceModulated('osc1.level'))) activeSources.push('osc1');
  if (p['osc2.on'] && (p['osc2.level'] > 0.01 || isSourceModulated('osc2.level'))) activeSources.push('osc2');
  if (p['fm.on'] && (p['fm.level'] > 0.01 || isSourceModulated('fm.level'))) activeSources.push('fm');
  if (p['phys.on'] && (p['phys.level'] > 0.01 || isSourceModulated('phys.level'))) activeSources.push('phys');
  if (p['noise.on'] && (p['noise.level'] > 0.01 || isSourceModulated('noise.level'))) activeSources.push('noise');

  const sourceCount = activeSources.length;
  const osc1Active = activeSources.includes('osc1');
  const osc2Active = activeSources.includes('osc2');
  const fmActive = activeSources.includes('fm');
  const physActive = activeSources.includes('phys');

  const unisonBonus =
    (osc1Active && p['osc1.unison'] > 1 ? 1 : 0) +
    (osc2Active && p['osc2.unison'] > 1 ? 1 : 0);
  const layeringDepth = sourceCount + unisonBonus + (fmActive ? 1 : 0);

  const hasVelocity =
    p['amp.vel'] >= 0.1 ||
    Math.abs(p['filter.vel']) > 0.02 ||
    modSlots.some(m => m.src === 'velocity') ||
    (fmActive && [1, 2, 3, 4].some(i => p[`fm.op${i}.vel`] > 0.1));

  const hasKeyTracking =
    p['filter.key'] > 0.05 ||
    modSlots.some(m => m.src === 'note') ||
    (fmActive && [1, 2, 3, 4].some(i => Math.abs(p[`fm.op${i}.kscale`]) > 0.05));

  const hasLfoMod = modSlots.some(m => m.src === 'lfo1' || m.src === 'lfo2');
  const hasEnvMod =
    (p['filter.on'] && Math.abs(p['filter.env']) > 0.02) ||
    modSlots.some(m => m.src === 'fenv' || m.src === 'menv' || m.src === 'aenv' || m.src === 'random');
  const hasDrift = (osc1Active && p['osc1.drift'] > 0.05) || (osc2Active && p['osc2.drift'] > 0.05);
  const hasFxMotion = Boolean(p['chorus.on'] && p['chorus.mix'] > 0.05) || Boolean(p['phaser.on'] && p['phaser.mix'] > 0.05) || Boolean(p['reverb.on'] && p['reverb.mod'] > 0.1);
  const hasMotion = hasLfoMod || hasEnvMod || hasDrift || hasFxMotion || p['vib.depth'] > 0;

  const isWide =
    p['voice.spread'] > 0.15 ||
    (osc1Active && p['osc1.unison'] > 1 && p['osc1.spread'] > 0.2) ||
    (osc2Active && p['osc2.unison'] > 1 && p['osc2.spread'] > 0.2) ||
    (p['chorus.on'] && p['chorus.mix'] > 0.1) ||
    (p['reverb.on'] && p['reverb.mix'] > 0.1 && p['reverb.width'] > 0.2) ||
    (p['delay.on'] && p['delay.mix'] > 0.05 && p['delay.pingpong'] > 0.2) ||
    Math.abs(p['osc1.pan']) > 0.15 ||
    Math.abs(p['osc2.pan']) > 0.15;

  const hasLowEndCleanup =
    p['filter2.type'] === 'hp' ||
    (p['filter.on'] && p['filter.type'] === 'hp') ||
    p['eq.bassmono'] >= 0.2 ||
    p['eq.low'] <= -2;

  const definedMacros = macros.filter(m => Array.isArray(m.targets) && m.targets.length > 0).length;
  const emptyMacros = macros.length - definedMacros;

  const issues = [];
  const suggestions = [];
  let score = 100;

  const addIssue = (code, severity, message, penalty, suggestion) => {
    issues.push({ code, severity, message });
    score -= penalty;
    if (suggestion) suggestions.push(suggestion);
  };

  if (sourceCount === 0) {
    addIssue('NO_ACTIVE_SOURCE', 'critical', 'No active sound source (osc1, osc2, fm, phys, or noise).', 60,
      'Enable at least one oscillator or engine (osc1.on, fm.on, or phys.on) with non-zero level.');
  } else if (sourceCount === 1 && unisonBonus === 0 && !fmActive && !physActive && effectiveRole !== 'bass' && effectiveRole !== 'drum') {
    addIssue('THIN_LAYERING', 'warning', 'Single-oscillator patch without unison or secondary layer may sound thin.', 15,
      'Layer osc2 (e.g. airChoir/silkBell wavetable), enable FM sparkle, or add osc1.unison.');
  }

  if (modSlots.length === 0) {
    addIssue('NO_MOD_MATRIX', 'warning', 'Modulation matrix is completely empty.', 15,
      'Add expressive modulation routes (e.g. lfo1 -> filter.cutoff, velocity -> filter.cutoff, note -> amp.level).');
  }

  if (!hasMotion) {
    addIssue('STATIC_TIMBRE', 'warning', 'Patch lacks organic movement (no LFO, drift, envelope modulation, or chorus).', 12,
      'Add subtle osc drift (0.15-0.3), LFO motion on filter/shape, or chorus.');
  }

  if (!hasVelocity && effectiveRole !== 'pad' && effectiveRole !== 'fx') {
    addIssue('NO_VELOCITY_EXPRESSION', 'warning', 'Patch has negligible velocity sensitivity.', 8,
      'Increase amp.vel (0.3-0.7) or route velocity to filter.cutoff for dynamic expression.');
  }

  if (!hasKeyTracking && effectiveRole !== 'drum' && effectiveRole !== 'fx') {
    addIssue('NO_KEY_TRACKING', 'info', 'No filter or harmonic key tracking configured.', 4,
      'Set filter.key (0.25-0.6) so higher notes remain clear and lower notes stay warm.');
  }

  if (effectiveRole !== 'bass' && effectiveRole !== 'drum' && isWide && !hasLowEndCleanup) {
    addIssue('WIDE_LOW_END_UNCLEAN', 'warning', 'Wide stereo patch has neither filter2 HPF nor eq.bassmono to keep sub-bass focused.', 6,
      'Enable eq.bassmono (0.5-0.85) or set filter2.type = "hp" (~60-120 Hz) for cleaner low-end.');
  } else if (effectiveRole === 'bass' && isWide && p['eq.bassmono'] < 0.35) {
    addIssue('BASS_LOW_END_WIDE', 'warning', 'Stereo bass patch should engage eq.bassmono to prevent sub phase cancellation.', 10,
      'Raise eq.bassmono to 0.7-1.0 so sub frequencies stay mono.');
  }

  if (definedMacros === 0) {
    addIssue('NO_MACROS', 'warning', 'No performance macros with targets are defined.', 10,
      'Define up to 4 expressive macros (e.g. Tone/Glow, Motion, Space, Attack/Punch).');
  } else if (emptyMacros > 0) {
    addIssue('EMPTY_MACROS', 'info', `${emptyMacros} macro slot(s) have empty targets.`, 3,
      'Populate targets on every defined macro or remove unused macro entries.');
  }

  // Extreme resonance / feedback / drive hazards
  let hazardCount = 0;
  if (p['filter.on'] && p['filter.res'] > 0.85) {
    hazardCount++;
    addIssue('EXTREME_RESONANCE', 'warning', `Primary filter resonance is very high (${p['filter.res']}).`, 10,
      'Lower filter.res below 0.75 to avoid piercing self-oscillation.');
  }
  if (p['filter2.type'] !== 'off' && p['filter2.res'] > 0.85) {
    hazardCount++;
    addIssue('EXTREME_RESONANCE_2', 'warning', `Secondary filter resonance is very high (${p['filter2.res']}).`, 8,
      'Lower filter2.res below 0.7.');
  }
  if (fmActive && p['fm.feedback'] > 0.85) {
    hazardCount++;
    addIssue('EXTREME_FM_FEEDBACK', 'warning', `FM feedback is near maximum (${p['fm.feedback']}), risking aliasing noise.`, 10,
      'Reduce fm.feedback below 0.65 for clean harmonic bite.');
  }
  if (p['delay.on'] && p['delay.feedback'] > 0.9) {
    hazardCount++;
    addIssue('EXTREME_DELAY_FEEDBACK', 'warning', `Delay feedback (${p['delay.feedback']}) risks runaway tail buildup.`, 8,
      'Keep delay.feedback <= 0.75.');
  }
  if (p['chorus.on'] && p['chorus.feedback'] > 0.8) {
    hazardCount++;
    addIssue('EXTREME_CHORUS_FEEDBACK', 'warning', `Chorus feedback (${p['chorus.feedback']}) can sound metallic.`, 6,
      'Keep chorus.feedback <= 0.6.');
  }
  if (p['phaser.on'] && p['phaser.feedback'] > 0.88) {
    hazardCount++;
    addIssue('EXTREME_PHASER_FEEDBACK', 'warning', `Phaser feedback (${p['phaser.feedback']}) is extreme.`, 6,
      'Keep phaser.feedback <= 0.75.');
  }
  if (p['drive.on'] && p['drive.amount'] > 0.9 && p['drive.mix'] > 0.8) {
    hazardCount++;
    addIssue('EXTREME_DRIVE', 'warning', 'Heavy drive saturation at high wet mix can cause harshness.', 6,
      'Lower drive.amount or blend drive.mix below 0.75.');
  }

  score = clamp(Math.round(score), 0, 100);
  const hasCritical = issues.some(i => i.severity === 'critical');
  const verdict = hasCritical ? 'issues_found' : score >= 80 ? 'pop_ready' : score >= 60 ? 'needs_polish' : 'issues_found';

  return {
    mode: 'static',
    reference: 'static-patch',
    role: effectiveRole,
    verdict,
    score,
    metrics: {
      activeSources,
      sourceCount,
      layeringDepth,
      activeModSlots: modSlots.length,
      hasVelocity,
      hasKeyTracking,
      hasMotion,
      isWide,
      hasLowEndCleanup,
      definedMacros,
      emptyMacros,
      hazardCount,
    },
    issues,
    suggestions: [...new Set(suggestions)],
  };
}

// ───────────────────────── Audition & Track Rendering Helpers ─────────────────────────

function resolveAuditionPhrase(phrase, role, category) {
  if (phrase && phrase !== 'auto') {
    if (!PHRASES[phrase]) fail('INVALID_ARGUMENT', `Unknown audition phrase: ${phrase}`);
    return getPhrase(phrase);
  }
  const id = DEMO_FOR_CATEGORY[category] || DEMO_FOR_CATEGORY[role] || 'keys';
  return getPhrase(id);
}

function estimateTailSeconds(patch) {
  const p = { ...DEFAULTS, ...(patch.params || {}) };
  const ampRel = Number(p['aenv.r'] ?? 0.3);
  const revTail = p['reverb.on'] && p['reverb.mix'] > 0.01 ? Math.min(1.2, (p['reverb.decay'] ?? 3) * 0.25) : 0;
  return clamp(Math.max(0.8, Math.min(1.5, ampRel * 0.5) + revTail * 0.5), 0.8, 2.0);
}

function renderFactoryAudition(patch, { role, phrase = 'auto', sampleRate = 24000, seed = 42 }) {
  const ph = resolveAuditionPhrase(phrase, role, patch.category);
  const lastNoteOff = phraseEnd(ph);
  const tailSec = estimateTailSeconds(patch);
  const totalSec = Math.max(phraseDuration(ph), lastNoteOff) + tailSec;
  const renderPatch = {
    ...copy(patch),
    params: { ...(patch.params || {}), 'master.volume': -3 },
  };
  const { L, R } = renderOffline(renderPatch, phraseToTimedEvents(ph), totalSec, sampleRate, { seed });
  return { L, R, lastNoteOff, totalSec };
}

function renderTrackAudition(patch, { events, globals, trackGain = 0, sampleRate = 24000, seed = 42 }) {
  const bpm = Number(globals?.['global.bpm']) || 110;
  const spb = 60 / bpm;
  let maxBeat = 1;
  let maxNoteOffBeat = 0;
  const seqEvents = [];
  const ctrlEvents = [];

  for (const e of events) {
    if (!e || typeof e !== 'object') continue;
    const beat = Number(e.beat) || 0;
    if (e.type === 'on') {
      const endBeat = beat + (Number(e.dur) || 0.5);
      maxBeat = Math.max(maxBeat, endBeat);
      maxNoteOffBeat = Math.max(maxNoteOffBeat, endBeat);
      seqEvents.push(e);
    } else if (e.type === 'params' && e.values && typeof e.values === 'object') {
      maxBeat = Math.max(maxBeat, beat);
      for (const [id, value] of Object.entries(e.values)) {
        seqEvents.push({ beat, type: 'param', id, value });
      }
    } else if (e.type === 'ctrl') {
      maxBeat = Math.max(maxBeat, beat);
      ctrlEvents.push({ time: beat * spb, type: 'ctrl', kind: e.kind, value: e.value });
    } else {
      const endBeat = beat + (Number(e.beats) || 0);
      maxBeat = Math.max(maxBeat, endBeat);
      seqEvents.push(e);
    }
  }

  const tailSec = estimateTailSeconds(patch);
  const lastNoteOff = maxNoteOffBeat > 0 ? maxNoteOffBeat * spb : maxBeat * spb;
  const totalSec = maxBeat * spb + tailSec;
  const renderPatch = {
    ...copy(patch),
    params: { ...(patch.params || {}), ...(globals || {}) },
  };
  const offlineEvents = [
    { time: 0, type: 'seqLoad', song: { bpm, lengthBeats: maxBeat, loop: false, events: seqEvents } },
    { time: 0, type: 'seqPlay' },
    ...ctrlEvents,
  ];
  const { L, R } = renderOffline(renderPatch, offlineEvents, totalSec, sampleRate, { seed });

  if (trackGain !== 0) {
    const g = 10 ** (trackGain / 20);
    for (let i = 0; i < L.length; i++) {
      L[i] *= g;
      R[i] *= g;
    }
  }

  return { L, R, lastNoteOff, totalSec };
}

function auditionMacroEvents(role) {
  const notes = role === 'bass' ? [36] : role === 'drum' ? [36, 38] : role === 'lead' ? [64] : [60, 64, 67];
  const ev = [];
  for (const n of notes) ev.push({ time: 0, type: 'on', note: n, vel: 0.8 });
  for (const n of notes) ev.push({ time: 0.9, type: 'off', note: n });
  return ev;
}

function checkPatchMacros(patch, { role, sampleRate, seed }) {
  const macros = Array.isArray(patch.macros) ? patch.macros : [];
  const defined = [];
  for (let i = 0; i < Math.min(4, macros.length); i++) {
    const m = macros[i];
    if (m && Array.isArray(m.targets) && m.targets.length > 0) defined.push({ index: i, macro: m });
  }
  if (!defined.length) return { checked: true, allAudible: true, allSafe: true, macros: [] };

  const ev = auditionMacroEvents(role);
  const durationSec = 1.2;
  const renderShort = paramOverrides => {
    const rp = {
      ...copy(patch),
      params: { ...(patch.params || {}), ...paramOverrides, 'master.volume': -3 },
    };
    const { L, R } = renderOffline(rp, ev, durationSec, sampleRate, { seed });
    const m = analyzeTimbreAudio(L, R, sampleRate, { lastNoteOff: 0.9 });
    return {
      m,
      finite: m.nonFiniteCount === 0,
      peak: 10 ** (m.peakDbFS / 20),
    };
  };

  let zeroBase = null;
  const results = [];
  for (const { index, macro } of defined) {
    const id = `macro${index + 1}`;
    const curVal = Number(patch.params?.[id] ?? 0);
    let base;
    if (curVal === 0) {
      zeroBase ??= renderShort({});
      base = zeroBase;
    } else {
      base = renderShort({ [id]: 0 });
    }
    const pushed = renderShort({ [id]: 0.85 });

    const lufsDelta = base.m.lufs != null && pushed.m.lufs != null ? r2(pushed.m.lufs - base.m.lufs) : null;
    const centroidShiftPct =
      base.m.centroidHz && pushed.m.centroidHz
        ? r2(((pushed.m.centroidHz - base.m.centroidHz) / base.m.centroidHz) * 100)
        : null;
    const stereoWidthDelta = r4(pushed.m.stereoWidth - base.m.stereoWidth);

    const audible =
      (lufsDelta != null && Math.abs(lufsDelta) >= 0.2) ||
      (centroidShiftPct != null && Math.abs(centroidShiftPct) >= 3) ||
      Math.abs(stereoWidthDelta) >= 0.03;
    const safe =
      pushed.finite &&
      pushed.m.clipCount === 0 &&
      pushed.peak <= 1.0 &&
      (lufsDelta == null || Math.abs(lufsDelta) <= 5);

    results.push({
      index,
      id,
      name: macro.name,
      audible,
      safe,
      lufsDelta,
      centroidShiftPct,
      stereoWidthDelta,
      peak: r4(pushed.peak),
      finite: pushed.finite,
    });
  }

  return {
    checked: true,
    allAudible: results.every(r => r.audible),
    allSafe: results.every(r => r.safe),
    macros: results,
  };
}

// ───────────────────────── Public: inspectTimbreAcoustic ─────────────────────────

/**
 * Full acoustic + static timbre inspection (instantiates Synth offline).
 * Enforces factory preset reference (-3 dB master, 0 dB track) when useTrackEvents !== true.
 */
export function inspectTimbreAcoustic(
  patch,
  {
    role,
    phrase = 'auto',
    sampleRate = 24000,
    events = null,
    globals = null,
    trackGain = 0,
    useTrackEvents = false,
    seed = 42,
    checkMacros = true,
  } = {},
) {
  validatePatch(patch);
  bounded(sampleRate, 8000, 192000, 'sampleRate', true);
  bounded(seed, 1, 4294967295, 'seed', true);

  const staticAudit = inspectTimbreStatic(patch, { role });
  const effectiveRole = staticAudit.role;

  const trackMode = useTrackEvents === true && Array.isArray(events) && events.length > 0;
  if (trackMode) bounded(trackGain, -60, 6, 'trackGain');

  const reference = trackMode ? 'track-events' : 'factory-audition';
  const rendered = trackMode
    ? renderTrackAudition(patch, { events, globals, trackGain, sampleRate, seed })
    : renderFactoryAudition(patch, { role: effectiveRole, phrase, sampleRate, seed });

  const metrics = analyzeTimbreAudio(rendered.L, rendered.R, sampleRate, { lastNoteOff: rendered.lastNoteOff });
  const macroSafety = checkMacros
    ? checkPatchMacros(patch, { role: effectiveRole, sampleRate, seed })
    : { checked: false, allAudible: true, allSafe: true, macros: [] };

  const issues = [...staticAudit.issues];
  const suggestions = [...staticAudit.suggestions];
  let acousticScore = 100;

  const addAcoustic = (code, severity, message, penalty, suggestion) => {
    issues.push({ code, severity, message });
    acousticScore -= penalty;
    if (suggestion) suggestions.push(suggestion);
  };

  if (metrics.nonFiniteCount > 0) {
    addAcoustic('NONFINITE_AUDIO', 'critical', `DSP emitted ${metrics.nonFiniteCount} non-finite sample(s).`, 80,
      'Reduce extreme filter resonance, FM feedback, or delay feedback.');
  }
  if (metrics.lufs === null || metrics.peakDbFS < -60) {
    addAcoustic('SILENT_OUTPUT', 'critical', `Rendered audio is silent or near-silent (peak ${metrics.peakDbFS} dBFS).`, 70,
      'Verify source levels, filter cutoff, amp envelope sustain/decay, and amp.level.');
  } else {
    if (metrics.truePeakDbFS > 0 || metrics.clipCount > 0) {
      addAcoustic(
        'TRUE_PEAK_CLIPPING',
        metrics.truePeakDbFS > 0.5 ? 'critical' : 'warning',
        `True peak (${metrics.truePeakDbFS} dBFS) exceeds 0 dBFS ceiling.`,
        metrics.truePeakDbFS > 0.5 ? 35 : 20,
        'Lower amp.level or enable comp.amount for controlled headroom (target true peak <= -1 dBFS).',
      );
    } else if (metrics.truePeakDbFS > -1) {
      addAcoustic('HEADROOM_LOW', 'warning', `True peak (${metrics.truePeakDbFS} dBFS) leaves < 1 dB headroom.`, 8,
        'Calibrate amp.level so peakDbFS <= -1 dBFS.');
    }

    if (metrics.lufs < -24 || metrics.lufs > -13) {
      addAcoustic('LOUDNESS_OUT_OF_TARGET', 'warning', `Integrated loudness (${metrics.lufs} LUFS) is outside pop target (-24..-13 LUFS).`, 10,
        'Run calibratePatchLoudness() to target ~ -19 LUFS.');
    }

    if (metrics.dcOffset > 0.01) {
      addAcoustic('DC_OFFSET', 'warning', `Significant DC offset detected (${metrics.dcOffset}).`, 10,
        'Engage filter2 HPF or reduce asymmetric waveshaping/sync.');
    }

    if (!metrics.tailSilent && metrics.tailRmsDbFS > -45) {
      addAcoustic('LONG_TAIL_AT_BUDGET', 'info', `Tail still audible at audition end (${metrics.tailRmsDbFS} dBFS).`, 2);
    }

    if (metrics.bands.harsh > -3.5 && effectiveRole !== 'drum') {
      addAcoustic('HARSH_PRESENCE', 'warning', `2.5-5 kHz harshness band is hot (${metrics.bands.harsh} dB rel).`, 12,
        'Tame 2.5-5 kHz harshness by lowering filter.cutoff, trimming eq.mid around 3.2 kHz, or softening drive.');
    }

    if (sampleRate >= 24000 && metrics.bands.air < -30 && ['pad', 'keys', 'lead', 'strings', 'pluck', 'bell'].includes(effectiveRole)) {
      addAcoustic('LOW_AIR_SHEEN', 'info', `>10 kHz air band is dark (${metrics.bands.air} dB rel).`, 3,
        'Add subtle eq.air (0.15-0.4) or brighter upper harmonics for pop sheen.');
    }

    if (effectiveRole !== 'bass' && effectiveRole !== 'drum' && effectiveRole !== 'fx' && metrics.bands.sub > -6) {
      addAcoustic('SUB_BUILDUP', 'warning', `Sub (<80 Hz) energy is heavy for ${effectiveRole} (${metrics.bands.sub} dB rel).`, 10,
        'Engage filter2 HPF (80-140 Hz) or trim eq.low to keep mix mud-free.');
    }

    if (metrics.lowEndCorrelation < 0.3) {
      addAcoustic(
        'LOW_END_PHASE_RISK',
        metrics.lowEndCorrelation < 0 ? 'critical' : 'warning',
        `Low-end (<150 Hz) correlation is ${metrics.lowEndCorrelation}, risking bass phase cancellation.`,
        metrics.lowEndCorrelation < 0 ? 25 : 12,
        'Set eq.bassmono to 0.7-1.0 to collapse sub-140 Hz Side energy.',
      );
    }

    if (metrics.stereoCorrelation < 0) {
      addAcoustic('STEREO_PHASE_NEGATIVE', 'warning', `Overall stereo correlation is negative (${metrics.stereoCorrelation}).`, 15,
        'Reduce extreme stereo detune/chorus phase inversion or engage eq.bassmono.');
    }

    if (effectiveRole === 'bass' && metrics.stereoWidth > 0.35 && metrics.lowEndCorrelation < 0.85) {
      addAcoustic('BASS_TOO_WIDE_IN_LOWS', 'warning', `Bass low-end correlation (${metrics.lowEndCorrelation}) is too loose for stereo width ${metrics.stereoWidth}.`, 10,
        'Raise eq.bassmono toward 0.8-1.0.');
    }
  }

  for (const m of macroSafety.macros) {
    if (!m.audible) {
      addAcoustic('MACRO_INAUDIBLE', 'warning', `Macro ${m.id} (${m.name}) produced no audible shift at 0.85.`, 5,
        `Increase target amounts on ${m.id} or route it to audible filter/timbre/FX parameters.`);
    }
    if (!m.finite || m.peak > 1.0) {
      addAcoustic('MACRO_CLIPPING', 'warning', `Macro ${m.id} (${m.name}) clipped or emitted non-finite output (peak ${m.peak}).`, 12,
        `Reduce gain/resonance/drive amounts in ${m.id}.`);
    } else if (!m.safe) {
      addAcoustic('MACRO_LEVEL_SWING', 'info', `Macro ${m.id} (${m.name}) shifted loudness by ${m.lufsDelta} LU (outside ±5 LU).`, 3,
        `Compensate level or envelope attack scaling in ${m.id}.`);
    }
  }

  acousticScore = clamp(Math.round(acousticScore), 0, 100);
  const combinedScore = clamp(Math.round(0.35 * staticAudit.score + 0.65 * acousticScore), 0, 100);
  const hasCritical = issues.some(i => i.severity === 'critical');
  const verdict = hasCritical ? 'issues_found' : combinedScore >= 80 ? 'pop_ready' : combinedScore >= 60 ? 'needs_polish' : 'issues_found';

  return {
    mode: 'acoustic',
    reference,
    role: effectiveRole,
    verdict,
    score: combinedScore,
    metrics,
    macroSafety,
    staticAudit,
    issues,
    suggestions: [...new Set(suggestions)],
  };
}

// ───────────────────────── Public: calibratePatchLoudness ─────────────────────────

/**
 * Iteratively adjust amp.level (clamped [-36, 6], up to 3 passes) at factory reference
 * (-3 dB master, 0 dB track) to reach targetLufs ± 1.5 LU with peakDbFS <= maxPeakDbFS.
 */
export function calibratePatchLoudness(
  patch,
  { role, phrase = 'auto', targetLufs = -19, maxPeakDbFS = -1, sampleRate = 24000, seed = 42 } = {},
) {
  validatePatch(patch);
  bounded(targetLufs, -60, 0, 'targetLufs');
  bounded(maxPeakDbFS, -30, 0, 'maxPeakDbFS');
  bounded(sampleRate, 8000, 192000, 'sampleRate', true);
  bounded(seed, 1, 4294967295, 'seed', true);

  const calibratedPatch = copy(patch);
  calibratedPatch.params = calibratedPatch.params || {};
  const effectiveRole = normalizeRole(role, calibratedPatch.category);
  const baseLevel = Number(calibratedPatch.params['amp.level'] ?? DEFAULTS['amp.level']);
  let curLevel = baseLevel;

  const measure = () => {
    const rendered = renderFactoryAudition(calibratedPatch, { role: effectiveRole, phrase, sampleRate, seed });
    return analyzeTimbreAudio(rendered.L, rendered.R, sampleRate, { lastNoteOff: rendered.lastNoteOff });
  };

  let m = measure();
  const beforeLufs = m.lufs;
  if (beforeLufs == null || m.peakDbFS <= -100) {
    return {
      patch: calibratedPatch,
      beforeLufs,
      afterLufs: beforeLufs,
      peakDbFS: m.peakDbFS,
      gainDeltaDb: 0,
      mode: 'acoustic',
      applied: false,
      converged: false,
    };
  }

  for (let pass = 0; pass < 3; pass++) {
    if (m.lufs == null) break;
    const lufsOk = Math.abs(m.lufs - targetLufs) <= 1.5;
    const peakOk = m.peakDbFS <= maxPeakDbFS;
    if (lufsOk && peakOk) break;

    const lufsDelta = targetLufs - m.lufs;
    const maxAllowedDelta = maxPeakDbFS - m.peakDbFS;
    const stepDelta = Math.min(lufsDelta, maxAllowedDelta);
    const nextLevel = clamp(curLevel + stepDelta, -36, 6);
    if (Math.abs(nextLevel - curLevel) < 0.05) break;

    const prevLevel = curLevel;
    const prevM = m;
    const hadAmpLevel = Object.hasOwn(calibratedPatch.params, 'amp.level');
    const prevAmpLevel = calibratedPatch.params['amp.level'];

    curLevel = Math.round(nextLevel * 100) / 100;
    calibratedPatch.params['amp.level'] = curLevel;
    const nextM = measure();
    if (nextM.lufs == null && prevM.lufs != null) {
      curLevel = prevLevel;
      if (hadAmpLevel) calibratedPatch.params['amp.level'] = prevAmpLevel;
      else delete calibratedPatch.params['amp.level'];
      m = prevM;
      break;
    }
    m = nextM;
  }

  validatePatch(calibratedPatch);

  const converged = m.lufs != null && Math.abs(m.lufs - targetLufs) <= 1.5 && m.peakDbFS <= maxPeakDbFS;
  const applied = converged || curLevel !== baseLevel;

  return {
    patch: calibratedPatch,
    beforeLufs,
    afterLufs: m.lufs,
    peakDbFS: m.peakDbFS,
    gainDeltaDb: r2(curLevel - baseLevel),
    mode: 'acoustic',
    applied,
    converged,
  };
}
