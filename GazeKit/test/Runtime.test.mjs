// Lifecycle regression tests with mocked graphics/model/camera APIs, not a real camera.
// Run: node --experimental-vm-modules GazeKit/test/Runtime.test.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';

async function harness({ webgl = true, contextLost = false, gpuFails = false, detectError = null, playFails = false } = {}) {
  const calls = { camera: 0, stopped: 0, closed: 0, detection: 0, options: [], callbacks: [], timers: new Set(), errors: [] };
  const track = { label: 'FaceTime HD Camera', getSettings: () => ({ deviceId: 'builtin' }), stop: () => { calls.stopped++; } };
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] };
  const video = {
    style: {}, readyState: 2, videoWidth: 1280, videoHeight: 720,
    async play() { if (playFails) throw new Error('playback failed'); },
    remove() {}, requestVideoFrameCallback(fn) { calls.callbacks.push(fn); },
  };
  const landmarker = {
    detectForVideo() { calls.detection++; if (detectError) throw detectError; return { faceLandmarks: [] }; },
    close() { calls.closed++; },
  };
  const context = vm.createContext({
    URL, performance,
    console: { warn() {}, error(...args) { calls.errors.push(args); } },
    setInterval(fn) { calls.timers.add(fn); return fn; }, clearInterval(id) { calls.timers.delete(id); },
    cancelAnimationFrame() {},
    window: { removeEventListener() {} },
    document: {
      body: { append() {} }, fullscreenElement: null,
      createElement(tag) {
        if (tag === 'video') return video;
        if (tag === 'canvas') return { getContext: (kind) => webgl && kind === 'webgl2' ? { isContextLost: () => contextLost } : null };
        throw new Error('unexpected element: ' + tag);
      },
    },
    navigator: { mediaDevices: {
      async getUserMedia() { calls.camera++; return stream; },
      async enumerateDevices() { return [{ kind: 'videoinput', deviceId: 'builtin', label: track.label }]; },
    } },
  });
  const vendor = new vm.SyntheticModule(['FaceLandmarker', 'FilesetResolver'], function () {
    this.setExport('FaceLandmarker', { async createFromOptions(files, options) {
      calls.options.push(options);
      if (gpuFails && options.baseOptions.delegate === 'GPU') throw new Error('GPU inference unavailable');
      return landmarker;
    } });
    this.setExport('FilesetResolver', { async forVisionTasks() { return {}; } });
  }, { context });
  const cache = new Map();
  async function load(url) {
    if (cache.has(url.href)) return cache.get(url.href);
    const module = new vm.SourceTextModule(await readFile(url, 'utf8'), {
      context, identifier: url.href, initializeImportMeta(meta) { meta.url = url.href; },
    });
    cache.set(url.href, module);
    await module.link((specifier, parent) => specifier === './vendor/vision_bundle.mjs' ? vendor : load(new URL(specifier, parent.identifier)));
    return module;
  }
  const module = await load(new URL('../index.js', import.meta.url));
  await module.evaluate();
  return { GazeTracker: module.namespace.GazeTracker, calls };
}

test('unavailable WebGL fails before the camera opens', async () => {
  const { GazeTracker, calls } = await harness({ webgl: false });
  await assert.rejects(() => GazeTracker.create(), /WebGL 2 is unavailable/);
  assert.equal(calls.camera, 0);
  assert.equal(calls.options.length, 0);
  assert.equal(calls.timers.size, 0);
});

test('a lost graphics context fails before the camera opens', async () => {
  const { GazeTracker, calls } = await harness({ contextLost: true });
  await assert.rejects(() => GazeTracker.create(), /WebGL 2 is unavailable/);
  assert.equal(calls.camera, 0);
});

test('GPU failure retries CPU on a fresh DOM canvas', async () => {
  const { GazeTracker, calls } = await harness({ gpuFails: true });
  const tracker = await GazeTracker.create();
  assert.deepEqual(calls.options.map((o) => o.baseOptions.delegate), ['GPU', 'CPU']);
  assert.notEqual(calls.options[0].canvas, calls.options[1].canvas);
  assert.equal(calls.camera, 1);
  tracker.stop();
});

test('a runtime graphics error stops processing and exposes the real failure', async () => {
  const { GazeTracker, calls } = await harness({ detectError: new TypeError("Cannot read properties of undefined (reading 'activeTexture')") });
  const tracker = await GazeTracker.create();
  calls.callbacks.shift()();
  assert.match(tracker.status.error, /activeTexture/);
  assert.equal(tracker.status.face, false);
  assert.equal(tracker.running, false);
  assert.equal(calls.callbacks.length, 0);
  assert.equal(calls.stopped, 1);
  assert.equal(calls.closed, 1);
  assert.equal(calls.timers.size, 0);
  tracker.onVideoFrame();
  assert.equal(calls.detection, 1);
  assert.equal(calls.errors.length, 1);
});

test('an ordinary frame with no face keeps processing', async () => {
  const { GazeTracker, calls } = await harness();
  const tracker = await GazeTracker.create();
  let frame;
  tracker.on('frame', (value) => { frame = value; });
  calls.callbacks.shift()();
  assert.equal(frame.face, false);
  assert.equal(tracker.status.error, null);
  assert.equal(tracker.running, true);
  assert.equal(calls.callbacks.length, 1);
  tracker.stop();
});

test('startup playback failure releases the camera and model', async () => {
  const { GazeTracker, calls } = await harness({ playFails: true });
  await assert.rejects(() => GazeTracker.create(), /playback failed/);
  assert.equal(calls.stopped, 1);
  assert.equal(calls.closed, 1);
  assert.equal(calls.timers.size, 0);
});
