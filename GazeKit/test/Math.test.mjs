// Checks math.js against a simulated person in front of a laptop camera. Run: node Math.test.mjs
//
// The simulator produces MediaPipe-shaped output (landmarks, blendshapes, transformation
// matrix), so the real extractFeatures path is exercised. It deliberately disagrees with the
// model's assumptions the way reality does: the true focal length differs from the one
// MediaPipe assumes, the camera axis is not the screen normal, each eye has its own
// optical-axis offset, and MediaPipe's idea of "frontal" is biased.
//
// What this does not establish: accuracy on a real face. An earlier model variant passed a
// test like this one and was three times worse than this model on recorded sessions; use
// Replay.mjs on real session logs for that.
import { extractFeatures, GazeModel, rejectOutliers, dropLargeRotations, BlinkDetector, FixationFilter } from '../math.js';

let seed = 11;
const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
const VW = 1280, VH = 720, F_TRUE = 1000, F_MP = 587.5;      // true lens vs the focal length MediaPipe assumes
const SW = 1728, SH = 1117, PPC = 50, CAM = [SW / 2, 0.35 * PPC];
const geom = { ppc: PPC, camX: SW / 2, camY: 0.3 * PPC, depthScale: 1.7 };   // what the tracker believes
const SCREEN_TILT = 2 * Math.PI / 180;
const rotX = (a) => [1, 0, 0, 0, Math.cos(a), -Math.sin(a), 0, Math.sin(a), Math.cos(a)];
const rotY = (a) => [Math.cos(a), 0, Math.sin(a), 0, 1, 0, -Math.sin(a), 0, Math.cos(a)];
const rotZ = (a) => [Math.cos(a), -Math.sin(a), 0, Math.sin(a), Math.cos(a), 0, 0, 0, 1];
const mm = (A, B) => { const C = new Array(9).fill(0); for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) C[i * 3 + j] += A[i * 3 + k] * B[k * 3 + j]; return C; };
const mv = (A, v) => [0, 1, 2].map((i) => A[i * 3] * v[0] + A[i * 3 + 1] * v[1] + A[i * 3 + 2] * v[2]);
const tr = (A) => [A[0], A[3], A[6], A[1], A[4], A[7], A[2], A[5], A[8]];
const add = (a, b) => a.map((v, i) => v + b[i]), sub = (a, b) => a.map((v, i) => v - b[i]);
const norm = (a) => { const n = Math.hypot(...a); return a.map((v) => v / n); };
const euler = (yaw, pitch, roll) => mm(rotY(yaw), mm(rotX(pitch), rotZ(roll)));

const EYE_C = [[-3.2, 2.75, 2.5], [3.2, 2.75, 2.5]], R_IRIS = 1.05;
const CORN = [[[-4.45, 2.66, 3.17], [-1.86, 2.59, 3.76]], [[1.86, 2.59, 3.76], [4.45, 2.66, 3.17]]];
const KAPPA = [[0.08, 0.03], [-0.08, 0.03]];
const HEAD_BIAS = euler(0.01, 0.05, 0);
const IDX = [{ c0: 33, c1: 133, iris: [468, 469, 470, 471, 472], up: 159, lo: 145 }, { c0: 362, c1: 263, iris: [473, 474, 475, 476, 477], up: 386, lo: 374 }];
const NAMES = ['eyeLookInLeft', 'eyeLookOutLeft', 'eyeLookUpLeft', 'eyeLookDownLeft', 'eyeLookInRight', 'eyeLookOutRight', 'eyeLookUpRight', 'eyeLookDownRight', 'eyeBlinkLeft', 'eyeBlinkRight'];
const screenToCam = (sx, sy) => mv(rotX(SCREEN_TILT), [-(sx - CAM[0]) / PPC, -(sy - CAM[1]) / PPC, 0]);

// pose: true head pose in the camera frame; target in screen px; lids = [right, left], 1 open .. 0 shut
function frame(pose, sx, sy, lids = [1, 1]) {
  const P = screenToCam(sx, sy), lm = [];
  const put = (i, p) => { lm[i] = { x: (VW / 2 + F_TRUE * p[0] / -p[2] + 0.3 * gauss()) / VW, y: (VH / 2 - F_TRUE * p[1] / -p[2] + 0.3 * gauss()) / VH }; };
  const toCam = (ph) => add(mv(pose.R, ph), pose.t);
  const blend = NAMES.map((n) => ({ categoryName: n, score: 0 }));
  IDX.forEach((e, k) => {            // k = 0 is the user's right eye (image-left)
    const dh = mv(tr(pose.R), norm(sub(P, toCam(EYE_C[k]))));
    const u = dh[0] / dh[2] + KAPPA[k][0], v = dh[1] / dh[2] + KAPPA[k][1];
    const iris = add(EYE_C[k], norm([u, v, 1]).map((x) => x * R_IRIS));
    for (const i of e.iris) put(i, toCam(iris));
    put(e.c0, toCam(CORN[k][0])); put(e.c1, toCam(CORN[k][1]));
    const mid = CORN[k][0].map((x, i) => (x + CORN[k][1][i]) / 2), upY = 0.55 + 0.9 * v, loY = -0.45 + 0.25 * v;
    put(e.up, toCam(add(mid, [0, loY + (upY - loY) * lids[k], 0.6])));
    put(e.lo, toCam(add(mid, [0, loY, 0.4])));
    const b = k === 0 ? 4 : 0, sgn = k === 0 ? 1 : -1, sc = (x) => Math.max(0, Math.min(1, x + 0.03 * gauss()));
    blend[b].score = sc(2 * sgn * u); blend[b + 1].score = sc(-2 * sgn * u);
    blend[b + 2].score = sc(2.5 * v); blend[b + 3].score = sc(-2.5 * v);
    blend[8 + (k === 0 ? 1 : 0)].score = sc(1 - lids[k] + 0.6 * Math.max(0, -v));
  });
  const Rm = mm(mm(pose.R, HEAD_BIAS), euler(0.006 * gauss(), 0.006 * gauss(), 0.003 * gauss()));
  const tm = [pose.t[0] + 0.1 * gauss(), pose.t[1] + 0.1 * gauss(), (pose.t[2] + 0.35 * gauss()) * F_MP / F_TRUE];
  return extractFeatures(lm, blend, [Rm[0], Rm[3], Rm[6], 0, Rm[1], Rm[4], Rm[7], 0, Rm[2], Rm[5], Rm[8], 0, tm[0], tm[1], tm[2], 1], VW, VH);
}

// tilt leans the laptop lid back: in the camera's view the head moves down and pitches.
function pose({ d = 55, x = 0, y = -9, yaw = 0, pitch = 0, tilt = 0 } = {}) {
  let R = euler(yaw, pitch, 0), t = [x, y, -d];
  if (tilt) { const hinge = [0, -22.5, 0], Q = rotX(-tilt); R = mm(Q, R); t = add(mv(Q, sub(t, hinge)), hinge); }
  return { R, t };
}
const jitter = (p, a = 1) => ({ R: mm(p.R, euler(0.01 * a * gauss(), 0.01 * a * gauss(), 0.005 * a * gauss())), t: add(p.t, [0.15 * a * gauss(), 0.15 * a * gauss(), 0.3 * a * gauss()]) });

// The calibration the tracker runs: a pursuit sweep with the eye trailing the dot, then a
// central hold with small head turns.
const LAG = 0.2;
function calibration() {
  const PATH = [...[.1, .3, .5, .7, .9].flatMap((y, i) => (i % 2 ? [[.94, y], [.06, y]] : [[.06, y], [.94, y]])), ...[.94, .72, .5, .28, .06].flatMap((x, i) => (i % 2 ? [[x, .08], [x, .92]] : [[x, .92], [x, .08]]))].map((p) => [p[0] * SW, p[1] * SH]);
  const speed = 10 * PPC, cum = [0];
  for (let i = 1; i < PATH.length; i++) cum.push(cum[i - 1] + Math.hypot(PATH[i][0] - PATH[i - 1][0], PATH[i][1] - PATH[i - 1][1]));
  const at = (d) => { d = Math.max(0, Math.min(cum[cum.length - 1] - 1e-6, d)); let i = 1; while (cum[i] <= d) i++; const len = cum[i] - cum[i - 1], k = (d - cum[i - 1]) / len;
    return { i, k, p: [PATH[i - 1][0] + (PATH[i][0] - PATH[i - 1][0]) * k, PATH[i - 1][1] + (PATH[i][1] - PATH[i - 1][1]) * k], v: [(PATH[i][0] - PATH[i - 1][0]) / len * speed, (PATH[i][1] - PATH[i - 1][1]) / len * speed] }; };
  const out = [], base = pose();
  for (let t = 0; t * speed < cum[cum.length - 1]; t += 1 / 30) {
    const now = at(t * speed), eye = at((t - LAG) * speed);
    if ((t * speed - cum[now.i - 1]) / speed < 0.25) continue;
    out.push({ ...frame(jitter(base, 0.15), eye.p[0], eye.p[1]), x: now.p[0], y: now.p[1], v: now.v, g: 2 * (now.i - 1) + (now.k > 0.5 ? 1 : 0) });
  }
  for (let i = 0; i < 200; i++) { const a = i / 30; out.push({ ...frame(pose({ yaw: 0.12 * Math.sin(a * 1.9), pitch: 0.09 * Math.sin(a * 2.7) }), SW / 2, SH / 2), x: SW / 2, y: SH / 2, g: -1 }); }
  return out;
}

function errorCm(model, spec) {
  let e = 0; const N = 200;
  for (let i = 0; i < N; i++) {
    const x = (0.08 + 0.84 * rnd()) * SW, y = (0.08 + 0.84 * rnd()) * SH, p0 = jitter(pose(spec), 0.5);
    let px = 0, py = 0;                                     // average ten frames, as the live filter would
    for (let k = 0; k < 10; k++) { const p = model.predict(frame(jitter(p0, 0.15), x, y)); px += p[0] / 10; py += p[1] / 10; }
    e += Math.hypot(px - x, py - y);
  }
  return e / N / PPC;
}

let failed = 0;
function check(name, value, ok, shown = value) { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}: ${shown}`); }

const model = GazeModel.fit(dropLargeRotations(rejectOutliers(calibration())), geom);
check('pursuit lag recovered (simulated 200 ms)', model.lag, Math.abs(model.lag - LAG) <= 0.05, `${model.lag * 1000} ms`);
check('head-rotation terms enabled', model.usePose, model.usePose === true);
for (const [name, spec, limit] of [['calibration posture', {}, 0.8], ['leaning back to 70 cm', { d: 70 }, 1.5], ['leaning in to 43 cm', { d: 43 }, 1.5], ['body 8 cm to the side', { x: 8 }, 1.5],
  ['sitting 5 cm taller', { y: -4 }, 1.5], ['screen tilted back 10 deg', { tilt: 0.175 }, 2.5], ['head turned 10 deg', { yaw: 0.175 }, 1.5]]) {
  const e = errorCm(model, spec);
  check(`gaze error, ${name}`, e, e < limit, `${e.toFixed(2)} cm (limit ${limit})`);
}

// Blink detector and filter on a fixation with lid events.
function lidTrace(lidsAt) {
  const det = new BlinkDetector(), flt = new FixationFilter({ saccadePx: 140 }), events = [], p0 = pose(), tx = SW * 0.5, ty = SH * 0.4;
  let maxDev = 0, rawDev = 0;
  for (let i = 0; i < 240; i++) {
    const t = i / 30, lids = lidsAt(t), aim = typeof lids.y === 'number' ? lids.y : ty;
    const ft = frame(jitter(p0, 0.15), tx, aim, lids.lids || lids);
    const b = det.push(ft.openR, ft.openL, Math.max(ft.blinkR, ft.blinkL), t), raw = model.predict(ft);
    if (b.onset) flt.rollback(0.1, t);
    if (b.event) events.push(b.event);
    const g = b.blinking ? flt.state : flt.push(raw[0], raw[1], t);
    if (t > 1 && g && aim === ty) { maxDev = Math.max(maxDev, Math.hypot(g[0] - tx, g[1] - ty) / PPC); rawDev = Math.max(rawDev, Math.hypot(raw[0] - tx, raw[1] - ty) / PPC); }
  }
  return { events, maxDev, rawDev };
}
const dip = (t, start, len) => { const d = t - start; return d <= 0 || d >= len ? 1 : d < 0.09 ? 1 - d / 0.09 : d < len - 0.15 ? 0 : (d - len + 0.15) / 0.15; };
let r = lidTrace((t) => { const k = Math.min(dip(t, 2, 0.3), dip(t, 4.5, 0.3), dip(t, 6.2, 0.3)); return [k, k]; });
check('three blinks seen as three blink events', r.events.map((e) => e.kind).join(','), r.events.length === 3 && r.events.every((e) => e.kind === 'blink'));
check('gaze held steady through blinks', r.maxDev, r.maxDev < 1.5 && r.rawDev > 4, `${r.maxDev.toFixed(1)} cm filtered vs ${r.rawDev.toFixed(1)} cm raw`);
r = lidTrace((t) => [0.85 + 0.15 * dip(t, 3, 0.7), 0.3 + 0.7 * dip(t, 3, 0.7)]);
check('left-eye wink', r.events.map((e) => e.kind).join(','), r.events.length === 1 && r.events[0].kind === 'left');
r = lidTrace((t) => [0.15 + 0.85 * dip(t, 3, 0.7), 0.7 + 0.3 * dip(t, 3, 0.7)]);
check('right-eye wink, other lid narrowing in sympathy', r.events.map((e) => e.kind).join(','), r.events.length === 1 && r.events[0].kind === 'right');
r = lidTrace((t) => { const k = dip(t, 3, 1.0); return [k, k]; });
check('one-second closure is one long blink', r.events.map((e) => `${e.kind}/${Math.round(e.duration * 1000)}ms`).join(','), r.events.length === 1 && r.events[0].long);
r = lidTrace((t) => ({ lids: [1, 1], y: t > 3 ? SH * 0.92 : SH * 0.2 }));
check('looking from top to bottom of the screen is not a blink', r.events.length, r.events.length === 0);
r = lidTrace(() => [1, 1]);
check('steady fixation gives no events', r.events.length, r.events.length === 0);

console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exitCode = failed ? 1 : 0;
