// GazeKit math: feature extraction, the gaze model, blink detection and smoothing.
// No DOM access, so this file also runs under node (see test/Math.test.mjs).
//
// Frames of reference (verified by reprojecting MediaPipe's canonical face model):
//   camera: origin at the lens, x to image-right, y up, z from the user toward the lens (user at z < 0), cm
//   head:   MediaPipe canonical face, x to the subject's left, y up, z out of the face, cm
//   p_camera = R * p_head + t, with R and t from the facial transformation matrix (column-major)

// MediaPipe face-mesh indices. Both eye axes run image-left to image-right.
const EYES = [
  { c0: 33, c1: 133, iris: [468, 469, 470, 471, 472], up: 159, lo: 145 },
  { c0: 362, c1: 263, iris: [473, 474, 475, 476, 477], up: 386, lo: 374 },
];
const LOOK = [
  'eyeLookInLeft', 'eyeLookOutLeft', 'eyeLookUpLeft', 'eyeLookDownLeft',
  'eyeLookInRight', 'eyeLookOutRight', 'eyeLookUpRight', 'eyeLookDownRight',
];

const N_RAW = 22;   // per eye: iris h, iris v, upper lid, lower lid (8); eyeLook* blendshapes (8); head yaw, pitch, roll; head x, y, z
const LAMBDAS = [1e-4, 1e-3, 1e-2, 1e-1, 1];

let blendIndex = null;

export function extractFeatures(lm, blend, mat, vw, vh) {
  const f = new Float64Array(N_RAW);
  const px = (i) => [lm[i].x * vw, lm[i].y * vh];
  EYES.forEach((eye, k) => {
    const a = px(eye.c0), b = px(eye.c1);
    const w = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    const ux = (b[0] - a[0]) / w, uy = (b[1] - a[1]) / w;
    const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
    let ix = 0, iy = 0;
    for (const i of eye.iris) { const p = px(i); ix += p[0]; iy += p[1]; }
    ix /= eye.iris.length; iy /= eye.iris.length;
    const along = (p) => ((p[0] - mx) * ux + (p[1] - my) * uy) / w;
    const across = (p) => (-(p[0] - mx) * uy + (p[1] - my) * ux) / w;
    f[k * 4] = along([ix, iy]);
    f[k * 4 + 1] = across([ix, iy]);
    f[k * 4 + 2] = across(px(eye.up));
    f[k * 4 + 3] = across(px(eye.lo));
  });

  if (!blendIndex) {
    blendIndex = {};
    blend.forEach((c, i) => { blendIndex[c.categoryName] = i; });
  }
  const score = (name) => blend[blendIndex[name]]?.score ?? 0;
  LOOK.forEach((name, i) => { f[8 + i] = score(name); });

  const s = Math.hypot(mat[8], mat[9], mat[10]) || 1;
  f[16] = Math.atan2(mat[8], mat[10]);
  f[17] = Math.asin(Math.max(-1, Math.min(1, -mat[9] / s)));
  f[18] = Math.atan2(mat[1], mat[5]);
  f[19] = mat[12]; f[20] = mat[13]; f[21] = mat[14];

  return {
    f,
    R: [mat[0] / s, mat[4] / s, mat[8] / s, mat[1] / s, mat[5] / s, mat[9] / s, mat[2] / s, mat[6] / s, mat[10] / s],
    t: [mat[12], mat[13], mat[14]],
    // Lid gap in eye widths, per eye. "Right" and "left" are the user's own right and left:
    // landmarks 33/133 belong to the user's right eye, which appears on the image's left.
    openR: f[3] - f[2], openL: f[7] - f[6],
    blinkR: score('eyeBlinkRight'), blinkL: score('eyeBlinkLeft'),
    dist: Math.hypot(mat[12], mat[13], mat[14]),
  };
}

export function median(arr) {
  if (!arr.length) return NaN;
  const a = Array.from(arr).sort((x, y) => x - y);
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

// Drop glance-away frames within each static calibration point (group >= 0). Pursuit samples
// (those with a target velocity `v`) are left alone: their features change along the path by design.
export function rejectOutliers(samples) {
  const groups = new Map();
  for (const s of samples) {
    if (!groups.has(s.g)) groups.set(s.g, []);
    groups.get(s.g).push(s);
  }
  const out = [];
  for (const [g, list] of groups) {
    if (g < 0 || list.length < 5 || list[0].v) { out.push(...list); continue; }
    const keys = [0, 1, 4, 5];
    const med = keys.map((k) => median(list.map((s) => s.f[k])));
    const mad = keys.map((k, i) => median(list.map((s) => Math.abs(s.f[k] - med[i]))));
    for (const s of list) {
      const ok = keys.every((k, i) => Math.abs(s.f[k] - med[i]) <= 3.5 * 1.4826 * mad[i] + 0.004);
      if (ok) out.push(s);
    }
  }
  return out;
}

// Drop head-motion samples (g < 0) whose head rotation is more than `limit` radians away from
// the resting pose. People overshoot when asked to turn their head; on real sessions the
// rotation terms fitted on 20-30 degree turns extrapolated worse than those fitted on small ones.
export function dropLargeRotations(samples, limit = 0.175) {
  const rest = samples.filter((s) => s.g >= 0);
  if (!rest.length) return samples;
  const yaw = median(rest.map((s) => s.f[16])), pitch = median(rest.map((s) => s.f[17]));
  return samples.filter((s) => s.g >= 0 || (Math.abs(s.f[16] - yaw) < limit && Math.abs(s.f[17] - pitch) < limit));
}

// ---------- ridge regression with two targets and an unpenalised bias in the last column ----------

function gram(Z, Y, rows) {
  const D = Z[0].length;
  const A = new Float64Array(D * D), b0 = new Float64Array(D), b1 = new Float64Array(D);
  for (const k of rows) {
    const z = Z[k];
    for (let i = 0; i < D; i++) {
      const zi = z[i];
      if (zi === 0) continue;
      b0[i] += zi * Y[k][0]; b1[i] += zi * Y[k][1];
      for (let j = 0; j < D; j++) A[i * D + j] += zi * z[j];
    }
  }
  return { A, b0, b1, n: rows.length, D };
}

const minus = (G, H) => ({ A: G.A.map((v, i) => v - H.A[i]), b0: G.b0.map((v, i) => v - H.b0[i]), b1: G.b1.map((v, i) => v - H.b1[i]), n: G.n - H.n, D: G.D });

function solveRidge(G, lambda) {
  const D = G.D, M = [];
  for (let i = 0; i < D; i++) {
    const row = new Float64Array(D + 2);
    for (let j = 0; j < D; j++) row[j] = G.A[i * D + j];
    if (i < D - 1) row[i] += lambda * G.n;
    row[D] = G.b0[i]; row[D + 1] = G.b1[i];
    M.push(row);
  }
  for (let i = 0; i < D; i++) {
    let p = i;
    for (let r = i + 1; r < D; r++) if (Math.abs(M[r][i]) > Math.abs(M[p][i])) p = r;
    [M[i], M[p]] = [M[p], M[i]];
    if (Math.abs(M[i][i]) < 1e-12) M[i][i] = 1e-12;
    for (let r = i + 1; r < D; r++) {
      const k = M[r][i] / M[i][i];
      if (k === 0) continue;
      for (let c = i; c < D + 2; c++) M[r][c] -= k * M[i][c];
    }
  }
  const w0 = new Float64Array(D), w1 = new Float64Array(D);
  for (let i = D - 1; i >= 0; i--) {
    let s0 = M[i][D], s1 = M[i][D + 1];
    for (let j = i + 1; j < D; j++) { s0 -= M[i][j] * w0[j]; s1 -= M[i][j] * w1[j]; }
    w0[i] = s0 / M[i][i]; w1[i] = s1 / M[i][i];
  }
  return [w0, w1];
}

const dot = (w, z) => { let s = 0; for (let i = 0; i < z.length; i++) s += w[i] * z[i]; return s; };

// Fit with lambda chosen by leave-one-group-out error, measured in screen pixels through
// `toScreen(k, out0, out1)` against `target(k)`. Samples with g < 0 always stay in the training fold.
function fitCV(samples, Z, Y, toScreen, target) {
  const byGroup = new Map();
  samples.forEach((s, k) => { if (!byGroup.has(s.g)) byGroup.set(s.g, []); byGroup.get(s.g).push(k); });
  const total = gram(Z, Y, samples.map((_, k) => k));
  const folds = [...byGroup].filter(([g]) => g >= 0).map(([, rows]) => ({ rows, G: minus(total, gram(Z, Y, rows)) }));
  let best = { lambda: LAMBDAS[1], err: NaN };
  if (folds.length >= 3) {
    best.err = Infinity;
    for (const lambda of LAMBDAS) {
      let sum = 0;
      for (const { rows, G } of folds) {
        const w = solveRidge(G, lambda);
        let e = 0;
        for (const k of rows) {
          const p = toScreen(k, dot(w[0], Z[k]), dot(w[1], Z[k])), q = target(k);
          e += Math.hypot(p[0] - q[0], p[1] - q[1]);
        }
        sum += e / rows.length;
      }
      const err = sum / folds.length;
      if (err < best.err) best = { lambda, err };
    }
  }
  return { w: solveRidge(total, best.lambda), lambda: best.lambda, cvErr: best.err, n: samples.length };
}

// Where the eye was when a frame was taken. During smooth pursuit the eye trails the moving
// dot by `lag` seconds; `v` is the dot's velocity in pixels per second (absent when it rests).
const labelOf = (s, lag) => (s.v ? [s.x - s.v[0] * lag, s.y - s.v[1] * lag] : [s.x, s.y]);

const clampZ = (v) => Math.max(-8, Math.min(8, v));

// ---------- the gaze model: learn only the eye-in-head gaze angle, let geometry do the rest ----------
//
// The regression maps eye features to the gaze direction in the head frame. That direction is
// then rotated by the measured head rotation and cast from the measured head position onto the
// screen plane. Head translation and viewing distance therefore need no learned coefficients.
//
// Choices settled on recorded sessions, not on first principles:
// - the two eyes are averaged: per-eye differences turned out to be mostly landmark noise;
// - head rotation enters as plain camera-frame angles. Re-expressing it relative to the
//   camera-to-head ray looked right on paper and was three times worse once the screen was tilted;
// - rotation terms are fitted only when the calibration contains head rotation;
// - a direct linear map from features to screen pixels (the first version of this project)
//   matches this model in the calibration posture and fails outside it: 39 cm against 1.8 cm
//   after leaning back 15 cm.

const O_HEAD = [0, 2.6, 3.0];   // between the two eyeball centres, in canonical-face cm
const N_FEAT = 11;               // 4 lid/iris means, 4 blendshape means, head yaw/pitch/roll
// Fixed prior scales, not data-derived: a feature that barely moved during calibration must
// not be blown up into a large regressor.
const SCALES = [0.05, 0.05, 0.05, 0.05, 0.2, 0.2, 0.2, 0.2, 0.1, 0.1, 0.1];
const LAGS = [0, 0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4];
const MIN_ROTATION = 0.035;     // rad: below this spread the data says nothing about head rotation

const mulR = (R, v) => [R[0] * v[0] + R[1] * v[1] + R[2] * v[2], R[3] * v[0] + R[4] * v[1] + R[5] * v[2], R[6] * v[0] + R[7] * v[1] + R[8] * v[2]];
const mulRt = (R, v) => [R[0] * v[0] + R[3] * v[1] + R[6] * v[2], R[1] * v[0] + R[4] * v[1] + R[7] * v[2], R[2] * v[0] + R[5] * v[1] + R[8] * v[2]];
const spread = (v) => { const m = v.reduce((a, b) => a + b, 0) / v.length; return Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / v.length); };

// MediaPipe derives depth from an assumed focal length that is too short for this camera;
// geom.depthScale stretches it to the real one. Sideways and vertical positions are unaffected.
function eyeOrigin(s, geom) {
  const o = mulR(s.R, O_HEAD);
  return [o[0] + s.t[0], o[1] + s.t[1], (o[2] + s.t[2]) * (geom.depthScale || 1)];
}

export class GazeModel {
  constructor(geom, mu, fit) { this.geom = geom; this.mu = mu; Object.assign(this, fit); }

  static raw(s) {
    const f = s.f;
    return [
      (f[0] + f[4]) / 2, (f[1] + f[5]) / 2, (f[2] + f[6]) / 2, (f[3] + f[7]) / 2,   // iris h, iris v, upper lid, lower lid
      (f[10] + f[14]) / 2, (f[11] + f[15]) / 2,                                       // looking up, down
      (f[8] + f[13]) / 2, (f[9] + f[12]) / 2,                                         // looking to the user's right, left
      f[16], f[17], f[18],                                                            // head yaw, pitch, roll
    ];
  }

  static expand(r, mu, usePose) {
    const z = new Float64Array(N_FEAT + 4);
    for (let i = 0; i < N_FEAT; i++) z[i] = i >= 8 && !usePose ? 0 : clampZ((r[i] - mu[i]) / SCALES[i]);
    const h = z[0], v = z[1];
    z[N_FEAT] = h * h; z[N_FEAT + 1] = h * v; z[N_FEAT + 2] = v * v;
    z[N_FEAT + 3] = 1;
    return z;
  }

  // Screen pixel -> gaze direction in the head frame, as tangents (x/z, y/z).
  static toAngles(s, sx, sy, geom) {
    const o = eyeOrigin(s, geom);
    const d = mulRt(s.R, [-(sx - geom.camX) / geom.ppc - o[0], -(sy - geom.camY) / geom.ppc - o[1], -o[2]]);
    const dz = Math.max(1e-3, d[2]);
    return [d[0] / dz, d[1] / dz];
  }

  // Gaze direction in the head frame -> where that ray meets the screen plane (camera z = 0).
  static toScreen(s, u, v, geom) {
    const o = eyeOrigin(s, geom);
    const lim = (a) => Math.max(-2, Math.min(2, a));
    const d = mulR(s.R, [lim(u), lim(v), 1]);
    const k = -o[2] / Math.max(0.05, d[2]);
    return [geom.camX - (o[0] + k * d[0]) * geom.ppc, geom.camY - (o[1] + k * d[1]) * geom.ppc];
  }

  // samples: [{ f, R, t, x, y, g, v? }]; geom: { ppc, camX, camY, depthScale } = pixels per cm,
  // the camera's position in screen pixels, and the depth correction. When pursuit samples
  // are present, the eye's lag behind the moving dot (camera latency included) is chosen as
  // the value that makes the data most self-consistent: sweeps in opposite directions
  // disagree about the mapping unless the lag is right.
  static fit(samples, geom) {
    if (samples.length < 20) throw new Error('校准样本太少');
    const raws = samples.map((s) => GazeModel.raw(s));
    const mu = new Float64Array(N_FEAT);
    for (const r of raws) for (let i = 0; i < N_FEAT; i++) mu[i] += r[i] / raws.length;
    // Rotation shows up either across everything (top-ups in other postures) or within the
    // head-motion frames, which can be a small share of the whole set.
    const turns = (rows) => rows.length >= 30 && Math.max(spread(rows.map((r) => r[8])), spread(rows.map((r) => r[9]))) >= MIN_ROTATION;
    const usePose = turns(raws) || turns(raws.filter((_, k) => samples[k].g < 0));
    const Z = raws.map((r) => GazeModel.expand(r, mu, usePose));
    let best = null;
    for (const lag of samples.some((s) => s.v) ? LAGS : [0]) {
      const L = samples.map((s) => labelOf(s, lag));
      const Y = samples.map((s, k) => GazeModel.toAngles(s, L[k][0], L[k][1], geom));
      const fit = fitCV(samples, Z, Y, (k, u, v) => GazeModel.toScreen(samples[k], u, v, geom), (k) => L[k]);
      if (!best || fit.cvErr < best.cvErr) best = { ...fit, lag };
    }
    return new GazeModel(geom, mu, { ...best, usePose });
  }

  predict(s) {
    const z = GazeModel.expand(GazeModel.raw(s), this.mu, this.usePose);
    return GazeModel.toScreen(s, dot(this.w[0], z), dot(this.w[1], z), this.geom);
  }
}

// ---------- blink detection ----------
//
// A blink is a fast drop of lid opening below the recent open-eye baseline, followed by a
// return. Each eye is compared with its own rolling baseline, so a wink (one eye) is seen as
// clearly as a blink (both), and a downward look (lids narrow to ~75% and stay there) is not
// mistaken for either.

export class BlinkDetector {
  constructor({ onset = 0.62, release = 0.8, shut = 0.6, baseline = 1.0, guard = 0.07, settle = 0.6, timeout = 4 } = {}) {
    Object.assign(this, { onset, release, shut, baselineSpan: baseline, guard, settle, timeout });
    this.buf = []; this.state = 'open';
    this.base = null; this.min = [1, 1]; this.tStart = 0; this.tOpen = 0; this.reopen = 0; this.steadySince = null; this.last = 1;
  }

  // openR/openL: lid gap of the user's right/left eye in eye widths; score: the larger of the
  // two MediaPipe eyeBlink blendshapes (0..1); t: seconds.
  // Returns { blinking, onset, event }. `onset` is true on the frame a closure is first seen;
  // `event` is { start, duration, kind: 'blink' | 'left' | 'right', long } once it is over.
  push(openR, openL, score, t) {
    const out = { blinking: false, onset: false, event: null };

    if (this.state === 'open') {
      while (this.buf.length && t - this.buf[0][0] > this.baselineSpan) this.buf.shift();
      const base = this.buf.length >= 6 ? [median(this.buf.map((b) => b[1])), median(this.buf.map((b) => b[2]))] : null;
      const lo = base ? Math.min(openR / base[0], openL / base[1]) : NaN;
      const closing = base ? lo < this.onset || (score > 0.6 && lo < this.release) : score > 0.75;
      if (closing) {
        // Freeze the baseline for the whole closure: a long one must not age it away.
        this.state = 'closed'; this.base = base; this.tStart = t; this.reopen = 0; this.steadySince = null;
        this.min = base ? [openR / base[0], openL / base[1]] : [0, 0];
        this.last = lo;
        out.onset = true; out.blinking = true;
      } else {
        this.buf.push([t, openR, openL]);
      }
      return out;
    }

    out.blinking = true;
    if (this.state === 'closed') {
      const r = this.base ? [openR / this.base[0], openL / this.base[1]] : null;
      const lo = r ? Math.min(r[0], r[1]) : NaN;
      if (r) { this.min[0] = Math.min(this.min[0], r[0]); this.min[1] = Math.min(this.min[1], r[1]); }
      const reopened = r ? lo > this.release : score < 0.4;
      this.reopen = reopened ? this.reopen + 1 : 0;
      if (this.reopen === 1) this.tOpen = t;
      // Both lids equally narrowed, not shut, and holding still: the gaze moved down.
      const steady = r && score < 0.5 && lo > 0.4 && Math.abs(r[0] - r[1]) < 0.15 && Math.abs(lo - this.last) < 0.06;
      if (!steady) this.steadySince = null; else if (this.steadySince == null) this.steadySince = t;
      this.last = lo;
      if (this.reopen >= 2) {
        this.state = 'guard';
      } else if (t - this.tStart > this.settle && this.steadySince != null && t - this.steadySince >= 0.35) {
        this.buf = [[t, openR, openL]]; this.state = 'open'; out.blinking = false;
      } else if (t - this.tStart > this.timeout) {
        this.buf = []; this.state = 'open'; out.blinking = false;      // tracking went wrong: start over
      }
      return out;
    }

    // guard: landmarks are still settling right after the lids reopen
    if (t - this.tOpen >= this.guard) {
      this.state = 'open';
      const duration = this.tOpen - this.tStart;
      const shutR = this.min[0] < this.shut, shutL = this.min[1] < this.shut;
      // One-sided but shorter than any deliberate wink: a lopsided natural blink.
      const wink = shutR !== shutL && duration >= 0.12;
      out.event = { start: this.tStart, duration, kind: !wink ? 'blink' : shutR ? 'right' : 'left', long: duration >= 0.4 };
      out.blinking = false;
      this.buf = this.buf.filter((b) => t - b[0] <= this.baselineSpan);
      this.buf.push([t, openR, openL]);
    }
    return out;
  }
}

// ---------- smoothing ----------
//
// Heavy smoothing while the eye rests, instant jump when it moves: an exponential average
// that snaps to the recent median once that median has left the fixation.

export class FixationFilter {
  constructor({ tau = 0.25, saccadePx = 150, window = 5 } = {}) {
    this.tau = tau; this.saccadePx = saccadePx; this.window = window;
    this.buf = []; this.state = null; this.t = null; this.history = [];
  }

  push(x, y, t) {
    this.buf.push([x, y, t]);
    if (this.buf.length > this.window) this.buf.shift();
    if (!this.state) {
      this.state = [x, y];
    } else {
      const dt = Math.max(0, Math.min(0.2, t - this.t));
      const mx = median(this.buf.map((p) => p[0])), my = median(this.buf.map((p) => p[1]));
      if (this.buf.length === this.window && Math.hypot(mx - this.state[0], my - this.state[1]) > this.saccadePx) {
        this.state = [mx, my];
      } else {
        const a = 1 - Math.exp(-dt / this.tau);
        this.state[0] += a * (x - this.state[0]);
        this.state[1] += a * (y - this.state[1]);
      }
    }
    this.t = t;
    this.history.push([t, this.state[0], this.state[1]]);
    while (this.history.length > 12) this.history.shift();
    return this.state.slice();
  }

  // Undo the last `span` seconds: the frames just before a blink is detected already show a
  // half-closed lid and have dragged the estimate.
  rollback(span, now) {
    const cut = now - span;
    this.buf = this.buf.filter((p) => p[2] <= cut);
    const keep = this.history.filter((h) => h[0] <= cut);
    if (keep.length) {
      const h = keep[keep.length - 1];
      this.state = [h[1], h[2]];
      this.history = keep;
    }
    return this.state ? this.state.slice() : null;
  }
}
