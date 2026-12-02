// 3-band EQ + mastering polish: RBJ low shelf (120 Hz), peaking band at eq.midfreq (Q 0.9),
// high shelf (8 kHz), eq.air (4.5 kHz soft harmonic sheen + 12 kHz high shelf), and eq.bassmono
// (140 Hz negative low-shelf on Side). Gains/amounts are smoothed per chunk; inactive sections are
// skipped entirely, so EQ costs ~nothing when flat and is bit-identical when air=0 and bassmono=0.
import { idx } from '../params.js';
import { rbjLowShelf, rbjPeak, rbjHighShelf } from './common.js';

const F_LOW = 120, F_HIGH = 8000, F_AIR_HP = 4500, F_AIR_SHELF = 12000, F_BASSMONO = 140, Q_MID = 0.9;
const BM_SHELF_SLOPE = 0.75;
const EPS_DB = 0.005, EPS_AMT = 1e-4;

export class EQ {
  constructor(sampleRate) {
    this.sr = sampleRate;
    this.iLow = idx('eq.low');
    this.iMid = idx('eq.mid');
    this.iFreq = idx('eq.midfreq');
    this.iHigh = idx('eq.high');
    this.iAir = idx('eq.air');
    this.iBassMono = idx('eq.bassmono');
    this.g = new Float64Array(3);     // smoothed dB
    this.f = 1000;                    // smoothed mid freq
    this.coef = new Float64Array(15); // 3 × [b0 b1 b2 a1 a2]
    this.prev = new Float64Array(15);
    this.z = new Float64Array(12);    // 3 bands × 2 ch × 2 states
    this.on = new Uint8Array(3);

    // eq.air state (allocated once; scalar double fields pre-seeded as doubles to prevent Smi->Double transitions)
    this.air = 0.5; this.air = 0;
    this.airOn = 0;
    this.fAir = Math.min(F_AIR_SHELF, 0.42 * sampleRate);
    this.hpAlpha = 1 - Math.exp((-2 * Math.PI * Math.min(F_AIR_HP, 0.35 * sampleRate)) / sampleRate);
    this.airCoef = new Float64Array(5);
    this.airPrev = new Float64Array(5);
    this.airZ = new Float64Array(6); // [lpL, lpR, s1L, s2L, s1R, s2R]
    rbjHighShelf(this.airCoef, 0, this.fAir, 0, sampleRate);

    // eq.bassmono state (140 Hz negative low-shelf on Side: unity 0 dB / 0° at 0, S=0.75 keeps Re(H) > 0)
    this.bm = 0.5; this.bm = 0;
    this.bmOn = 0;
    this.fBm = Math.min(F_BASSMONO, 0.25 * sampleRate);
    this.bmCoef = new Float64Array(5);
    this.bmPrev = new Float64Array(5);
    this.bmZ = new Float64Array(2); // [s1, s2]
    rbjLowShelf(this.bmCoef, 0, this.fBm, 0, sampleRate, BM_SHELF_SLOPE);

    this.busy = false; // any band or polish stage still non-flat (smoothing toward 0 included)
    this.fHigh = Math.min(F_HIGH, 0.42 * sampleRate);
    // start flat and "initialised" so the first non-zero gain glides in from 0 dB (FxChain skips a flat EQ,
    // so the first call can come long after construction); reset() snaps to the targets instead
    for (let b = 0; b < 3; b++) this.design(b, this.coef, b * 5);
    this.inited = true;
  }

  reset() {
    this.z.fill(0);
    this.on.fill(0);
    this.airZ.fill(0);
    this.airOn = 0;
    this.bmZ.fill(0);
    this.bmOn = 0;
    this.busy = false;
    this.inited = false;
  }

  tailActive() { return false; }

  design(band, dst, o) {
    const sr = this.sr;
    if (band === 0) rbjLowShelf(dst, o, F_LOW, this.g[0], sr);
    else if (band === 1) rbjPeak(dst, o, this.f, Q_MID, this.g[1], sr);
    else rbjHighShelf(dst, o, this.fHigh, this.g[2], sr);
  }

  process(L, R, off, n, eff) {
    const tL = eff[this.iLow], tM = eff[this.iMid], tH = eff[this.iHigh], tF = eff[this.iFreq];
    const tA = eff[this.iAir], tB = eff[this.iBassMono];
    const g = this.g;
    if (!this.inited) {
      g[0] = tL; g[1] = tM; g[2] = tH; this.f = tF;
      this.air = tA; this.bm = tB;
      for (let b = 0; b < 3; b++) this.design(b, this.coef, b * 5);
      rbjHighShelf(this.airCoef, 0, this.fAir, 4.5 * this.air, this.sr);
      rbjLowShelf(this.bmCoef, 0, this.fBm, -24 * this.bm, this.sr, BM_SHELF_SLOPE);
      this.inited = true;
    }
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && this.air === 0 && this.bm === 0
        && tL === 0 && tM === 0 && tH === 0 && tA <= 0 && tB <= 0) {
      this.on.fill(0);
      if (this.airOn) { this.airOn = 0; this.airZ.fill(0); rbjHighShelf(this.airCoef, 0, this.fAir, 0, this.sr); }
      if (this.bmOn) { this.bmOn = 0; this.bmZ.fill(0); rbjLowShelf(this.bmCoef, 0, this.fBm, 0, this.sr, BM_SHELF_SLOPE); }
      this.busy = false;
      return;
    }
    this.busy = true;
    const k = 1 - Math.exp(-n / (0.03 * this.sr));
    const tg0 = tL, tg1 = tM, tg2 = tH;
    const coef = this.coef, prev = this.prev, z = this.z;
    const inv = 1 / n;
    for (let b = 0; b < 3; b++) {
      const t = b === 0 ? tg0 : b === 1 ? tg1 : tg2;
      const old = g[b];
      let nv = old + (t - old) * k;
      if (Math.abs(t - nv) < 1e-4) nv = t;
      if (Math.abs(nv) < EPS_DB && t === 0) nv = 0;
      g[b] = nv;
      const moved = nv !== old || (b === 1 && this.f !== tF);
      if (nv === 0 && old === 0) { // flat band: skip
        if (this.on[b]) { this.on[b] = 0; z[b * 4] = z[b * 4 + 1] = z[b * 4 + 2] = z[b * 4 + 3] = 0; }
        continue;
      }
      if (!this.on[b]) { this.on[b] = 1; z[b * 4] = z[b * 4 + 1] = z[b * 4 + 2] = z[b * 4 + 3] = 0; }
      const o = b * 5;
      for (let c = 0; c < 5; c++) prev[o + c] = coef[o + c];
      if (b === 1) {
        let nf = this.f + (tF - this.f) * k;
        if (Math.abs(tF - nf) < 0.01) nf = tF;
        this.f = nf;
      }
      if (moved) this.design(b, coef, o);
      // per-sample coefficient interpolation across the chunk (tiny chunks; stable for smooth moves)
      let b0 = prev[o], b1 = prev[o + 1], b2 = prev[o + 2], a1 = prev[o + 3], a2 = prev[o + 4];
      const db0 = (coef[o] - b0) * inv, db1 = (coef[o + 1] - b1) * inv, db2 = (coef[o + 2] - b2) * inv;
      const da1 = (coef[o + 3] - a1) * inv, da2 = (coef[o + 4] - a2) * inv;
      const zo = b * 4;
      let s1L = z[zo], s2L = z[zo + 1], s1R = z[zo + 2], s2R = z[zo + 3];
      for (let i = off, end = off + n; i < end; i++) {
        b0 += db0; b1 += db1; b2 += db2; a1 += da1; a2 += da2;
        const xl = L[i];
        const yl = b0 * xl + s1L;
        s1L = b1 * xl - a1 * yl + s2L;
        s2L = b2 * xl - a2 * yl;
        L[i] = yl;
        const xr = R[i];
        const yr = b0 * xr + s1R;
        s1R = b1 * xr - a1 * yr + s2R;
        s2R = b2 * xr - a2 * yr;
        R[i] = yr;
      }
      z[zo] = s1L; z[zo + 1] = s2L; z[zo + 2] = s1R; z[zo + 3] = s2R;
    }
    // keep the mid frequency tracking even while the band is flat
    if (!this.on[1]) this.f = tF;

    // ── eq.air: 4.5 kHz soft harmonic sheen + 12 kHz RBJ high shelf ──
    const oldAir = this.air;
    let newAir = oldAir + (tA - oldAir) * k;
    if (Math.abs(tA - newAir) < EPS_AMT) newAir = tA;
    if (newAir < EPS_AMT && tA <= 0) newAir = 0;
    this.air = newAir;
    if (newAir > EPS_AMT || oldAir > EPS_AMT) {
      const airZ = this.airZ;
      if (!this.airOn) {
        this.airOn = 1;
        airZ.fill(0);
      }
      const airCoef = this.airCoef, airPrev = this.airPrev;
      for (let c = 0; c < 5; c++) airPrev[c] = airCoef[c];
      if (newAir !== oldAir) rbjHighShelf(airCoef, 0, this.fAir, 4.5 * newAir, this.sr);
      let b0 = airPrev[0], b1 = airPrev[1], b2 = airPrev[2], a1 = airPrev[3], a2 = airPrev[4];
      const db0 = (airCoef[0] - b0) * inv, db1 = (airCoef[1] - b1) * inv, db2 = (airCoef[2] - b2) * inv;
      const da1 = (airCoef[3] - a1) * inv, da2 = (airCoef[4] - a2) * inv;
      let aVal = oldAir;
      const dAir = (newAir - oldAir) * inv;
      const hpAlpha = this.hpAlpha;
      let lpL = airZ[0], lpR = airZ[1], s1L = airZ[2], s2L = airZ[3], s1R = airZ[4], s2R = airZ[5];
      for (let i = off, end = off + n; i < end; i++) {
        b0 += db0; b1 += db1; b2 += db2; a1 += da1; a2 += da2;
        aVal += dAir;
        const sheenScale = 0.06 * aVal;

        let xl = L[i];
        lpL += hpAlpha * (xl - lpL);
        const hpL = xl - lpL;
        const uL = hpL * 1.4;
        let thL;
        if (uL > 4.97) thL = 1;
        else if (uL < -4.97) thL = -1;
        else {
          const u2 = uL * uL;
          thL = (uL * (135135 + u2 * (17325 + u2 * (378 + u2)))) / (135135 + u2 * (62370 + u2 * (3150 + u2 * 28)));
          if (thL > 1) thL = 1; else if (thL < -1) thL = -1;
        }
        xl += sheenScale * (thL - hpL * 0.95);
        const yl = b0 * xl + s1L;
        s1L = b1 * xl - a1 * yl + s2L;
        s2L = b2 * xl - a2 * yl;
        L[i] = yl;

        let xr = R[i];
        lpR += hpAlpha * (xr - lpR);
        const hpR = xr - lpR;
        const uR = hpR * 1.4;
        let thR;
        if (uR > 4.97) thR = 1;
        else if (uR < -4.97) thR = -1;
        else {
          const u2 = uR * uR;
          thR = (uR * (135135 + u2 * (17325 + u2 * (378 + u2)))) / (135135 + u2 * (62370 + u2 * (3150 + u2 * 28)));
          if (thR > 1) thR = 1; else if (thR < -1) thR = -1;
        }
        xr += sheenScale * (thR - hpR * 0.95);
        const yr = b0 * xr + s1R;
        s1R = b1 * xr - a1 * yr + s2R;
        s2R = b2 * xr - a2 * yr;
        R[i] = yr;
      }
      airZ[0] = lpL; airZ[1] = lpR; airZ[2] = s1L; airZ[3] = s2L; airZ[4] = s1R; airZ[5] = s2R;
    } else if (this.airOn) {
      this.airOn = 0;
      this.airZ.fill(0);
      rbjHighShelf(this.airCoef, 0, this.fAir, 0, this.sr);
    }

    // ── eq.bassmono: 140 Hz negative low-shelf on Side ──
    const oldBm = this.bm;
    let newBm = oldBm + (tB - oldBm) * k;
    if (Math.abs(tB - newBm) < EPS_AMT) newBm = tB;
    if (newBm < EPS_AMT && tB <= 0) newBm = 0;
    this.bm = newBm;
    if (newBm > EPS_AMT || oldBm > EPS_AMT) {
      const bmZ = this.bmZ;
      if (!this.bmOn) {
        this.bmOn = 1;
        bmZ.fill(0);
      }
      const bmCoef = this.bmCoef, bmPrev = this.bmPrev;
      for (let c = 0; c < 5; c++) bmPrev[c] = bmCoef[c];
      if (newBm !== oldBm) rbjLowShelf(bmCoef, 0, this.fBm, -24 * newBm, this.sr, BM_SHELF_SLOPE);
      let b0 = bmPrev[0], b1 = bmPrev[1], b2 = bmPrev[2], a1 = bmPrev[3], a2 = bmPrev[4];
      const db0 = (bmCoef[0] - b0) * inv, db1 = (bmCoef[1] - b1) * inv, db2 = (bmCoef[2] - b2) * inv;
      const da1 = (bmCoef[3] - a1) * inv, da2 = (bmCoef[4] - a2) * inv;
      let s1 = bmZ[0], s2 = bmZ[1];
      for (let i = off, end = off + n; i < end; i++) {
        b0 += db0; b1 += db1; b2 += db2; a1 += da1; a2 += da2;
        const xl = L[i], xr = R[i];
        const mid = 0.5 * (xl + xr);
        const side = 0.5 * (xl - xr);
        const sideOut = b0 * side + s1;
        s1 = b1 * side - a1 * sideOut + s2;
        s2 = b2 * side - a2 * sideOut;
        L[i] = mid + sideOut;
        R[i] = mid - sideOut;
      }
      bmZ[0] = s1; bmZ[1] = s2;
    } else if (this.bmOn) {
      this.bmOn = 0;
      this.bmZ.fill(0);
      rbjLowShelf(this.bmCoef, 0, this.fBm, 0, this.sr, BM_SHELF_SLOPE);
    }
  }
}
