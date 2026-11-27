// Re-scores recorded sessions with the current math.js. Run: node Replay.mjs <session.json> [...]
//
// A session log (GazeTracker.sessionLog(), format version 6 or later) holds the calibration
// samples and the frames of every validation, so a change to the model can be judged on real
// data without a camera: refit on the stored calibration, predict the stored validation
// frames, compare with where the dot was. Exits non-zero if any session got worse by more
// than 0.3 cm against the error recorded when it was captured.
import fs from 'fs';
import { GazeModel, rejectOutliers, dropLargeRotations } from '../math.js';

const files = process.argv.slice(2);
if (!files.length) { console.log('usage: node Replay.mjs <session.json> [...]'); process.exit(2); }
let worse = 0;
for (const file of files) {
  const log = JSON.parse(fs.readFileSync(file));
  if (!(log.version >= 6)) { console.log(`${file}: format version ${log.version}, needs 6 or later, skipped`); continue; }
  const fix = (s) => ({ ...s, f: Float64Array.from(s.f) });
  const model = GazeModel.fit(dropLargeRotations(rejectOutliers(log.samples.map(fix))), log.geometry);
  console.log(`${file}: ${model.n} samples, lag ${model.lag * 1000} ms, cross-validation ${(model.cvErr / log.geometry.ppc).toFixed(2)} cm`);
  log.validations.forEach((v, i) => {
    let sum = 0, n = 0;
    for (const p of v.points) {
      if (p.frames.length < 3) continue;
      let ex = 0, ey = 0;
      for (const fr of p.frames) { const q = model.predict(fix(fr)); ex += q[0] - fr.x; ey += q[1] - fr.y; }
      sum += Math.hypot(ex / p.frames.length, ey / p.frames.length); n++;
    }
    const now = sum / n / log.geometry.ppc, then = v.summary.errorCm;
    if (now > then + 0.3) worse++;
    console.log(`  validation ${i + 1}: ${now.toFixed(2)} cm now, ${then.toFixed(2)} cm when recorded${now > then + 0.3 ? '   <-- worse' : ''}`);
  });
}
process.exitCode = worse ? 1 : 0;
