// GazeKit: gaze tracking and blink events from a laptop's built-in camera, in the browser.
//
//   const tracker = await GazeTracker.create({ screenDiagonalInches: 16.2 });
//   await tracker.calibrate();                       // full-screen, about 40 seconds
//   tracker.on('frame', ({ gaze }) => { if (gaze) moveCursor(gaze.x, gaze.y); });
//   tracker.on('blink', ({ kind }) => { if (kind === 'left') click(); });
//
// See README.md at the repository root for the full interface and for what has and has not been measured.

import { FaceLandmarker, FilesetResolver } from './vendor/vision_bundle.mjs';
import { extractFeatures, GazeModel, BlinkDetector, FixationFilter, rejectOutliers, dropLargeRotations, median } from './math.js';
import { Stage, Cancelled, VALIDATION_POINTS, TOPUP_POINTS } from './stage.js';

export { Cancelled };

const DEFAULTS = {
  // Physical diagonal of the display the camera sits on. Required before calibrating.
  screenDiagonalInches: null,
  // Folder holding the MediaPipe wasm runtime and face model.
  assets: new URL('./vendor/', import.meta.url).href,
  // Which camera to prefer when several exist: a RegExp tested against device labels. An
  // external or phone camera sits elsewhere and breaks the geometry.
  camera: /facetime|built-?in|内建|内置/i,
  // MediaPipe assumes a 63-degree vertical field of view; a MacBook camera's is narrower, so
  // its depths come out too short. 1.7 corresponds to a focal length of about 1000 px at 720p,
  // the value recorded sessions favour (weakly: 900-1100 px fit about equally well).
  depthScale: 1.7,
  // Go fullscreen for calibration and validation.
  fullscreen: true,
  // Keep this many seconds of per-frame history for sessionLog(); 0 disables it.
  traceSeconds: 0,
  // Override any of the stage's texts (see MESSAGES in stage.js).
  messages: {},
};
const BLINK_LEAD = 0.1;      // seconds of data discarded before a detected blink
const ROTATE_SECONDS = 7.5;

const round = (a, d) => Array.from(a, (v) => +v.toFixed(d));
const packFrame = (s) => ({ ts: +s.ts.toFixed(3), f: round(s.f, 5), R: round(s.R, 6), t: round(s.t, 3) });
const packSample = (s) => ({ ...packFrame(s), x: +s.x.toFixed(1), y: +s.y.toFixed(1), g: s.g, ...(s.v ? { v: round(s.v, 1) } : {}) });

export class GazeTracker {
  // Loads the face model and opens the camera. Rejects if either fails (for a refused
  // camera permission the error's name is 'NotAllowedError').
  static async create(options = {}) {
    const tracker = new GazeTracker(options);
    try {
      await tracker.start();
      return tracker;
    } catch (e) {
      tracker.stop();
      throw e;
    }
  }

  constructor(options = {}) {
    this.options = { ...DEFAULTS, ...options };
    this.video = Object.assign(document.createElement('video'), { playsInline: true, muted: true });
    this.video.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0;pointer-events:none';
    this.listeners = { frame: new Set(), blink: new Set() };
    this.samples = []; this.nextGroup = 0; this.model = null; this.filter = null;
    this.blink = new BlinkDetector(); this.blinks = []; this.validations = []; this.trace = [];
    this.faceOk = false; this.distanceCm = NaN; this.fps = 0; this.camera = ''; this.frames = 0;
    this.error = null;
    this.sink = null;          // set by the stage while it wants frames
    this.gaze = null; this.running = false;
    this.stage = new Stage(this, { messages: this.options.messages, fullscreen: this.options.fullscreen });
    const now = new Date();
    this.session = new Date(now - now.getTimezoneOffset() * 60000).toISOString().replace(/[-:]/g, '').slice(0, 15);   // local time
    this.onVideoFrame = this.onVideoFrame.bind(this);
  }

  // ----- public interface -----

  on(type, fn) { this.listeners[type].add(fn); return this; }
  off(type, fn) { this.listeners[type].delete(fn); return this; }

  get calibrated() { return !!this.model; }

  get status() {
    return { face: this.faceOk, distanceCm: this.distanceCm, fps: this.fps, camera: this.camera,
      videoWidth: this.video.videoWidth, videoHeight: this.video.videoHeight, calibrated: this.calibrated,
      error: this.error };
  }

  setScreenDiagonal(inches) { this.options.screenDiagonalInches = inches; }

  // Runs the calibration on a full-screen stage: the eye follows a moving dot (about 30 s),
  // then holds a central dot while the head turns a little (about 7 s). Replaces any earlier
  // calibration. Resolves with { samples, cvErrorCm, lagMs }; rejects with Cancelled on Esc.
  async calibrate() {
    this.geometry();
    await this.stage.open();
    try {
      await this.stage.guide('pursuit');
      const base = this.nextGroup; this.nextGroup += Stage.pursuitGroups;
      const samples = await this.stage.pursuit(base);
      await this.stage.guide('rotate');
      samples.push(...await this.stage.hold([.5, .5], ROTATE_SECONDS));
      this.samples = samples;
      return this.fit();
    } finally { this.stage.close(); }
  }

  // Adds five fixation points in the current posture to the existing calibration and refits.
  async topUp() {
    if (!this.model) throw new Error('GazeKit: calibrate first');
    await this.stage.open();
    try {
      await this.stage.guide('topup');
      const base = this.nextGroup; this.nextGroup += TOPUP_POINTS.length;
      const points = await this.stage.points(TOPUP_POINTS, base);
      this.samples.push(...points.flatMap((p) => p.frames));
      return this.fit();
    } finally { this.stage.close(); }
  }

  // Measures the error on twelve fixation points the calibration never used. Positions in the
  // result are viewport pixels. `distanceCm` overrides the estimated viewing distance used to
  // convert to degrees.
  async validate({ distanceCm } = {}) {
    if (!this.model) throw new Error('GazeKit: calibrate first');
    await this.stage.open();
    try {
      await this.stage.guide('validate');
      const dists = [];
      const watch = () => { if (this.faceOk) dists.push(this.distanceCm); };
      this.on('frame', watch);
      let raw;
      try { raw = await this.stage.points(VALIDATION_POINTS); } finally { this.off('frame', watch); }
      const { ppc } = this.geometry(), o = this.origin();
      const dist = distanceCm > 0 ? distanceCm : median(dists);
      const deg = (px) => Math.atan(px / ppc / dist) * 180 / Math.PI;
      const points = [];
      for (const p of raw) {
        if (p.frames.length < 3) continue;
        // frames carry their target in screen pixels as captured, so a window that moved
        // between points does not matter
        const preds = p.frames.map((fr) => { const q = this.model.predict(fr); return [q[0] - fr.x + p.x, q[1] - fr.y + p.y]; });
        const mx = preds.reduce((s, v) => s + v[0], 0) / preds.length, my = preds.reduce((s, v) => s + v[1], 0) / preds.length;
        const rms = Math.sqrt(preds.reduce((s, v) => s + (v[0] - mx) ** 2 + (v[1] - my) ** 2, 0) / preds.length);
        points.push({ target: { x: p.x, y: p.y }, mean: { x: mx, y: my }, predictions: preds, errorPx: Math.hypot(mx - p.x, my - p.y), jitterPx: rms });
      }
      const mean = (f) => points.reduce((s, p) => s + f(p), 0) / (points.length || 1);
      const errorPx = mean((p) => p.errorPx), jitterPx = mean((p) => p.jitterPx);
      const result = {
        points, pxPerCm: ppc, distanceCm: dist, distanceGiven: distanceCm > 0,
        errorPx, errorCm: errorPx / ppc, errorDeg: deg(errorPx), jitterCm: jitterPx / ppc, jitterDeg: deg(jitterPx),
        horizontalCm: mean((p) => Math.abs(p.mean.x - p.target.x)) / ppc, verticalCm: mean((p) => Math.abs(p.mean.y - p.target.y)) / ppc,
      };
      this.validations.push({ time: new Date().toISOString(), origin: o,
        summary: { errorCm: result.errorCm, errorDeg: result.errorDeg, jitterCm: result.jitterCm, horizontalCm: result.horizontalCm, verticalCm: result.verticalCm, distanceCm: dist, n: points.length },
        points: raw.map((p) => ({ x: p.x, y: p.y, frames: p.frames })) });
      return result;
    } finally { this.stage.close(); }
  }

  // The calibration as plain data, to store and hand to importCalibration() later. A reused
  // calibration is less accurate than a fresh one: between two sessions 20 minutes apart it
  // measured 4-5 cm against 2.4 cm.
  exportCalibration() {
    if (!this.model) return null;
    return { version: 1, screen: { w: screen.width, h: screen.height }, screenDiagonalInches: this.options.screenDiagonalInches, samples: this.samples.map(packSample) };
  }

  importCalibration(data) {
    if (!data || data.version !== 1 || !Array.isArray(data.samples)) throw new Error('GazeKit: not a calibration');
    if (data.screen.w !== screen.width || data.screen.h !== screen.height) throw new Error('GazeKit: calibration was made on a different screen');
    if (!this.options.screenDiagonalInches) this.options.screenDiagonalInches = data.screenDiagonalInches;
    this.samples = data.samples.map((s) => ({ ...s, f: Float64Array.from(s.f) }));
    this.nextGroup = Math.max(-1, ...this.samples.map((s) => s.g)) + 1;
    return this.fit();
  }

  // Everything recorded so far as plain numbers (features, head pose, targets, validation
  // frames, blink events, per-frame trace), never images. For offline analysis.
  sessionLog(reason = '') {
    return {
      version: 6, session: this.session, reason, time: new Date().toISOString(),
      screen: { w: screen.width, h: screen.height, availLeft: screen.availLeft, availTop: screen.availTop, dpr: devicePixelRatio },
      viewport: { W: innerWidth, H: innerHeight, origin: this.origin() },
      geometry: this.options.screenDiagonalInches ? this.geometry() : null, diag: this.options.screenDiagonalInches,
      video: { w: this.video.videoWidth, h: this.video.videoHeight, camera: this.camera },
      fit: this.model ? { lag: this.model.lag, lambda: this.model.lambda, cvErr: this.model.cvErr, n: this.model.n, usePose: this.model.usePose } : null,
      samples: this.samples.map(packSample),
      validations: this.validations.map((v) => ({ time: v.time, origin: v.origin, summary: v.summary,
        points: v.points.map((p) => ({ x: p.x, y: p.y, frames: p.frames.map((fr) => ({ ...packFrame(fr), x: +fr.x.toFixed(1), y: +fr.y.toFixed(1) })) })) })),
      blinks: this.blinks.map((e) => ({ start: +e.start.toFixed(3), duration: +e.duration.toFixed(3), kind: e.kind })),
      trace: this.trace.map((s) => ({ ...packFrame(s), openR: +s.openR.toFixed(4), openL: +s.openL.toFixed(4), scoreR: +s.scoreR.toFixed(3), scoreL: +s.scoreL.toFixed(3),
        bl: s.bl, raw: s.raw && round(s.raw, 1), gaze: s.gaze && round(s.gaze, 1) })),
    };
  }

  // Stops the camera and removes everything the tracker added to the page.
  stop() {
    this.running = false;
    this.stage.cancel(); this.stage.close();
    if (this.stage.root) this.stage.root.remove();
    for (const track of this.video.srcObject?.getTracks() || []) track.stop();
    clearInterval(this.fpsTimer);
    this.video.remove();
    if (this.landmarker) {
      const landmarker = this.landmarker;
      this.landmarker = null;
      try { landmarker.close(); } catch (e) { console.warn('GazeKit: model cleanup failed', e); }
    }
  }

  // ----- internals -----

  async start() {
    const loadModel = async () => {
      // This runtime uploads video through WebGL even with CPU inference. Use a DOM
      // canvas explicitly: an available OffscreenCanvas API does not guarantee a
      // working offscreen WebGL context. Give each delegate its own fresh canvas.
      const makeCanvas = () => {
        const canvas = document.createElement('canvas');
        const gl = canvas.getContext('webgl2', { antialias: false });
        if (!gl || gl.isContextLost()) throw new Error('GazeKit: WebGL 2 is unavailable; enable graphics acceleration in Chrome settings and restart Chrome.');
        return canvas;
      };
      const canvas = makeCanvas();
      const files = await FilesetResolver.forVisionTasks(this.options.assets + 'wasm');
      const make = (delegate, canvas) => FaceLandmarker.createFromOptions(files, {
        canvas,
        baseOptions: { modelAssetPath: this.options.assets + 'face_landmarker.task', delegate },
        runningMode: 'VIDEO', numFaces: 1, outputFaceBlendshapes: true, outputFacialTransformationMatrixes: true,
      });
      try { this.landmarker = await make('GPU', canvas); } catch (e) { console.warn('GazeKit: GPU delegate failed, using CPU', e); this.landmarker = await make('CPU', makeCanvas()); }
    };
    const openCamera = async () => {
      const want = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } };
      let stream = await navigator.mediaDevices.getUserMedia({ video: want, audio: false });
      this.video.srcObject = stream;  // retain ownership if device enumeration or playback fails
      const cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
      const preferred = this.options.camera && cams.find((d) => this.options.camera.test(d.label));
      const track = stream.getVideoTracks()[0];
      if (preferred && track.getSettings().deviceId !== preferred.deviceId) {
        track.stop();
        stream = await navigator.mediaDevices.getUserMedia({ video: { ...want, deviceId: { exact: preferred.deviceId } }, audio: false });
      }
      this.camera = stream.getVideoTracks()[0].label;
      document.body.append(this.video);
      this.video.srcObject = stream;
      await this.video.play();
    };
    // Fail before opening the camera if graphics/model initialization is unavailable.
    await loadModel();
    await openCamera();
    this.running = true;
    this.fpsTimer = setInterval(() => { this.fps = this.frames * 2; this.frames = 0; }, 500);
    this.nextVideoFrame();
  }

  // Viewport origin in screen coordinates. The model works in screen space, so leaving
  // fullscreen or moving the window afterwards does not invalidate the calibration.
  origin() {
    return [window.screenX + (window.outerWidth - window.innerWidth) / 2, window.screenY + (window.outerHeight - window.innerHeight)];
  }

  pxPerCm() { return this.geometry().ppc; }

  // Pixels per cm and the camera's place in screen pixels: top centre of this display, about
  // 0.3 cm below the panel edge. A display stacked above or below the main one starts at a
  // non-zero y; availTop then exceeds any menu bar height, so subtract the menu bar from it.
  geometry() {
    const diag = this.options.screenDiagonalInches;
    if (!(diag > 0)) throw new Error('GazeKit: screenDiagonalInches is required');
    const ppc = Math.hypot(screen.width, screen.height) / (diag * 2.54), top = screen.availTop || 0;
    return { ppc, camX: (screen.availLeft || 0) + screen.width / 2, camY: (top >= 0 && top <= 60 ? 0 : top - 38) + 0.3 * ppc, depthScale: this.options.depthScale };
  }

  fit() {
    const geom = this.geometry();
    this.model = GazeModel.fit(dropLargeRotations(rejectOutliers(this.samples)), geom);
    this.filter = new FixationFilter({ saccadePx: 0.08 * screen.width });
    this.gaze = null;
    return { samples: this.model.n, cvErrorCm: this.model.cvErr / geom.ppc, lagMs: Math.round(this.model.lag * 1000) };
  }

  nextVideoFrame() {
    if (!this.running) return;
    if (this.video.requestVideoFrameCallback) this.video.requestVideoFrameCallback(this.onVideoFrame);
    else requestAnimationFrame(this.onVideoFrame);
  }

  onVideoFrame() {
    if (!this.running) return;
    if (this.video.readyState >= 2) {
      const ts = performance.now();
      let res = null;
      try { res = this.landmarker.detectForVideo(this.video, ts); } catch (e) {
        this.error = e.message || String(e);
        this.faceOk = false;
        this.fps = 0;
        this.stop();
        console.error('GazeKit: face tracking stopped', e);
        return;
      }
      this.handle(res, ts / 1000);
    }
    this.nextVideoFrame();
  }

  emit(type, detail) { for (const fn of this.listeners[type]) fn(detail); }

  handle(res, t) {
    this.frames++;
    const lm = res?.faceLandmarks?.[0], blend = res?.faceBlendshapes?.[0]?.categories, mat = res?.facialTransformationMatrixes?.[0]?.data;
    if (!lm || lm.length < 478 || !blend || !mat) {
      this.faceOk = false;
      this.emit('frame', { t, face: false, landmarks: null, distanceCm: NaN, blinking: false, gaze: null, raw: null });
      return;
    }
    const ft = extractFeatures(lm, blend, mat, this.video.videoWidth, this.video.videoHeight);
    this.faceOk = true;
    const dist = Math.hypot(ft.t[0], ft.t[1], ft.t[2] * this.options.depthScale);
    this.distanceCm = Number.isFinite(this.distanceCm) ? this.distanceCm + 0.1 * (dist - this.distanceCm) : dist;

    const b = this.blink.push(ft.openR, ft.openL, Math.max(ft.blinkR, ft.blinkL), t);
    // The frames just before a blink is recognised already show a half-closed lid: take them back.
    if (b.onset) {
      if (this.filter) { const g = this.filter.rollback(BLINK_LEAD, t); if (g) this.gaze = g; }
      if (this.sink) this.sink.drop(t - BLINK_LEAD);
    }

    const frame = { f: ft.f, R: ft.R, t: ft.t, ts: t };
    if (this.sink && !b.blinking) this.sink.push(frame);

    let raw = null;
    if (this.model) {
      raw = this.model.predict(frame);                       // screen pixels
      if (!b.blinking) this.gaze = this.filter.push(raw[0], raw[1], t);
    }
    const o = this.origin(), view = (p) => (p ? { x: p[0] - o[0], y: p[1] - o[1] } : null);

    if (b.event) {
      this.blinks.push(b.event);
      this.emit('blink', { ...b.event, gaze: view(this.gaze) });
    }
    if (this.options.traceSeconds > 0) {
      this.trace.push({ ...frame, openR: ft.openR, openL: ft.openL, scoreR: ft.blinkR, scoreL: ft.blinkL, bl: b.blinking ? 1 : 0, raw, gaze: this.gaze && this.gaze.slice() });
      while (this.trace.length && t - this.trace[0].ts > this.options.traceSeconds) this.trace.shift();
    }
    this.emit('frame', { t, face: true, landmarks: lm, distanceCm: this.distanceCm, blinking: b.blinking, gaze: view(this.gaze), raw: view(raw) });
  }
}
