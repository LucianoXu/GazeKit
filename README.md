# GazeKit

English | [中文](README.zh.md)

Gaze tracking and blink events in the browser, using a laptop's built-in camera. Plain ES
modules with no build step. The MediaPipe runtime and face model are stored in the repository,
so nothing is fetched from the network at run time.

Measured on one person and one laptop: about 2.4 cm mean error on a 16-inch screen after a
40-second calibration. See [Measured results](#measured-results) for what has and has not been
tested.

## Quick start

```html
<script type="module">
  import { GazeTracker } from './GazeKit/index.js';

  const tracker = await GazeTracker.create({ screenDiagonalInches: 16.2 });
  await tracker.calibrate();                         // full-screen calibration, about 40 s

  tracker.on('frame', ({ gaze }) => {                // once per camera frame, about 30 per second
    if (gaze) console.log(gaze.x, gaze.y);           // viewport pixels, same as clientX / clientY
  });
  tracker.on('blink', ({ kind, duration }) => {      // kind: 'blink' | 'left' | 'right'
    if (kind === 'left') console.log('left wink', duration);
  });
</script>
```

The page must be opened in a secure context (`localhost` or https), otherwise the browser
refuses camera access. `app.js` is a complete example.

To use the kit in your own project, copy the whole `GazeKit/` folder.

## Running the demo

```
./Run.sh            # starts a local server and opens Chrome, port 8792 by default
```

Or run `python3 Server.py 8792` and open `http://localhost:8792/`. It needs Python 3 and Chrome
and nothing else. The demo's interface and the calibration prompts are in Chinese; the prompts
can be replaced through the `messages` option.

Pressing S in the demo saves the session's numeric log to `data/`. That folder is not part of
the repository.

If the camera preview works but the console reports `kGpuService`,
`emscripten_webgl_create_context` or `activeTexture` errors, open
`chrome://settings/system`, enable "Use graphics acceleration when available", and
restart Chrome. If it still fails, check WebGL / WebGL2 in `chrome://gpu`.
This MediaPipe version needs WebGL for input image processing even with CPU inference.
The kit explicitly uses a fresh DOM canvas for each delegate, avoiding an unavailable
offscreen WebGL path. Missing WebGL 2 rejects initialization; a runtime detection
failure stops processing and releases the camera, with the message in `status.error`.

## API

### `GazeTracker.create(options)` → `Promise<GazeTracker>`

Loads the face model and opens the camera. If camera permission is denied, the error's `name`
is `NotAllowedError`.

| Option | Default | Meaning |
|---|---|---|
| `screenDiagonalInches` | none, required before calibrating | Physical diagonal of the screen the camera sits on. Converts pixels to centimetres |
| `camera` | a pattern matching FaceTime / built-in | Which camera to prefer when there are several. An external or phone camera sits in the wrong place and breaks the geometry |
| `depthScale` | `1.7` | Correction to MediaPipe's depth, equivalent to a focal length of about 1000 px at 720p. Other cameras may need a different value |
| `fullscreen` | `true` | Whether calibration and validation enter full screen |
| `traceSeconds` | `0` | How many seconds of per-frame records to keep for `sessionLog()` |
| `messages` | `{}` | Replaces the text shown during calibration. Keys are listed in `MESSAGES` in `GazeKit/stage.js` |
| `assets` | the kit's `vendor/` | Folder holding the MediaPipe runtime and model |

### Methods

| Method | What it does |
|---|---|
| `calibrate()` | Full-screen calibration: follow a moving red dot for about 30 s, then keep looking at a centre dot while turning the head slightly for about 7 s. Returns `{ samples, cvErrorCm, lagMs }` |
| `validate({ distanceCm })` | Measures the error on 12 points that calibration did not use. Returns `errorCm`, `errorDeg`, `horizontalCm`, `verticalCm`, `jitterCm`, `distanceCm` and per-point `points` |
| `topUp()` | Adds 5 fixation points in the current posture and refits together with the existing calibration |
| `exportCalibration()` / `importCalibration(data)` | Saves the calibration as a plain object, or restores it. Import is refused if the screen size differs |
| `sessionLog(reason)` | Every numeric record of the session (features, head pose, targets, validation frames, blink events). No images |
| `setScreenDiagonal(inches)` | Changes the screen diagonal |
| `on(type, fn)` / `off(type, fn)` | Subscribe to and unsubscribe from events |
| `stop()` | Closes the camera and removes everything the kit added to the page |

If the user presses Esc while `calibrate()`, `validate()` or `topUp()` is running, the promise
rejects with `Cancelled` (exported from `GazeKit/index.js`).

Read-only properties: `calibrated`, `status` (`face`, `distanceCm`, `fps`, `camera`,
`videoWidth`, `videoHeight`, `error`), and `video` (the camera's `<video>` element, usable for a preview).
`status.error` is `null` normally and contains the error message after a runtime failure.

### Events

`frame`, once per camera frame:

| Field | Meaning |
|---|---|
| `gaze` | Smoothed gaze point `{ x, y }` in viewport pixels; `null` before calibration or when no face is found |
| `raw` | Unsmoothed single-frame estimate |
| `blinking` | Whether a blink is in progress. `gaze` holds still during a blink |
| `face` | Whether a face was detected |
| `distanceCm` | Estimated viewing distance |
| `landmarks` | MediaPipe's 478 face landmarks |
| `t` | Timestamp in seconds |

`blink`, fired when a closure ends: `{ kind, start, duration, long, gaze }`. `kind` is `'blink'`
(both eyes), `'left'` or `'right'` (the user's own left and right). `long` means the closure
lasted at least 0.4 s. `gaze` is the gaze point just before the eyes closed.

## Measured results

All of the following comes from one person, one 16-inch MacBook Pro, indoor lighting, two
sessions on 2026-11-27, 12 validation points each:

| Situation | Mean error |
|---|---|
| Same posture as calibration | 2.35 cm, 2.44 cm (about 2.6–2.8°) |
| After leaning back about 15 cm | 1.76 cm (about 1.5°) |
| Reusing a calibration from another session 20 minutes earlier | 3.9–5.4 cm |

Frame-to-frame jitter is about 0.3 cm, so the error is mostly systematic.

Not tested yet:

- Other people's faces, glasses, other laptops and cameras.
- The current model after the screen is tilted. An earlier model did badly in that case, which
  is what prompted the fix; the fixed model has only been replayed on old recordings, where it
  gave about 3.3 cm.
- `topUp()`, and `topUp()` after importing an old calibration.
- Browsers other than Chrome.

The blink thresholds were set from the same person's data: the eyelid closes only to 30–55%
during a left wink and to about 17% during a right wink. Other people may need different
`BlinkDetector` parameters.

## How it works

1. MediaPipe FaceLandmarker returns face landmarks, expression coefficients and head pose for
   each frame.
2. Eleven features are taken from them: iris position and upper and lower eyelid position
   averaged over both eyes, the four "looking up / down / left / right" expression coefficients,
   and three head rotation angles.
3. Ridge regression maps the features to the gaze direction relative to the head.
4. The head's rotation and position are used to cast that gaze ray onto the screen plane.
   Distance and translation therefore need no learned coefficients, which is why accuracy
   survives leaning back.
5. During the follow-the-dot calibration the eyes lag behind the dot (150–250 ms measured,
   camera delay included). The fit estimates this lag automatically.
6. The output passes through a fixation filter: strong smoothing during a fixation, immediate
   response to a saccade. During a blink the output is frozen, and the 0.1 s before the blink
   was detected is rolled back.

## Conditions of use

- The camera is at the top centre of the screen, and the page's window is on that screen. The
  window does not need to be full screen, and moving it does not invalidate the calibration.
- The face is turned toward the screen and lit from the front.
- Head turns during calibration stay within 10°. Anything beyond that is discarded.

## Tests

```
node GazeKit/test/Math.test.mjs             # checks the model, lag estimate and blink detection on a simulated face
node --experimental-vm-modules GazeKit/test/Runtime.test.mjs  # checks graphics/camera failures and cleanup with mocked APIs
node GazeKit/test/Replay.mjs data/*.json    # re-scores recorded sessions with the current model
```

Passing the simulation does not mean the model is accurate on a real person: one model variant
passed the simulation and was three times worse on real data. After changing the model, trust
`Replay.mjs`. It only reads `sessionLog()` format version 6 or later. The repository contains
no session logs, because they are numeric recordings of one person's eyes and head pose; record
your own with the demo before replaying.

## Files

| File | Contents |
|---|---|
| `GazeKit/index.js` | `GazeTracker`: camera, per-frame processing, public interface |
| `GazeKit/stage.js` | Full-screen surface for calibration and validation |
| `GazeKit/math.js` | Feature extraction, gaze model, blink detection, filtering. No DOM dependency, runs in node |
| `GazeKit/vendor/` | Runtime and face model from MediaPipe tasks-vision 0.10.14 (Apache-2.0, sources listed in its `README.md`) |
| `GazeKit/test/` | Simulation tests and session replay |
| `index.html`, `app.js` | Demo page |
| `Server.py`, `Run.sh` | Local server and launcher for the demo |

## License

The code in this repository is under the MIT license, see `LICENSE`. The MediaPipe files in
`GazeKit/vendor/` are under Apache-2.0.
