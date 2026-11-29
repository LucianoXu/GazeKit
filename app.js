// Demo for GazeKit: calibrate, measure the error, then show the live gaze point with a
// nine-cell grid, a heatmap and blink events. Everything about tracking lives in GazeKit/;
// this file is only presentation.
import { GazeTracker, Cancelled } from './GazeKit/index.js';

const $ = (id) => document.getElementById(id);
const view = $('view'), ctx = view.getContext('2d');
const preview = $('preview'), pctx = preview.getContext('2d');
const WINK = { blink: '眨眼', left: '左眼', right: '右眼' };

const S = {
  state: 'loading',          // loading | idle | busy | result | live
  tracker: null, result: null, fit: null, frame: null, blinks: [], blinkAt: -1,
  show: { grid: true, heat: false, raw: false, preview: true },
};
window.__demo = S;

let W = 0, H = 0;
const heat = { cell: 12, w: 0, h: 0, data: null, canvas: document.createElement('canvas'), dirty: false, max: 1 };

function resize() {
  const dpr = window.devicePixelRatio || 1;
  W = window.innerWidth; H = window.innerHeight;
  view.width = Math.round(W * dpr); view.height = Math.round(H * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  heat.w = Math.ceil(W / heat.cell); heat.h = Math.ceil(H / heat.cell);
  heat.data = new Float32Array(heat.w * heat.h); heat.max = 1;
  heat.canvas.width = heat.w; heat.canvas.height = heat.h;
}
window.addEventListener('resize', resize);
resize();

function setStatus(text, warn = false) {
  $('status').textContent = text;
  $('status').classList.toggle('warn', warn);
}

function errorMessage(error) {
  const message = error.message || String(error);
  if (/webgl|kGpuService|activeTexture|graphics acceleration/i.test(message)) {
    return 'WebGL 图形处理不可用。请在 Chrome「设置 → 系统」开启「使用图形加速功能（如果可用）」，重新启动 Chrome 后再试。';
  }
  return message;
}

let toastTimer = 0;
function toast(text) {
  $('toast').textContent = text; $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 4000);
}

function show(state) {
  S.state = state;
  $('panel').hidden = state !== 'idle' && state !== 'loading';
  $('result').hidden = state !== 'result';
  $('keys').hidden = state !== 'live';
  preview.hidden = !(state === 'idle' || (state === 'live' && S.show.preview));
}

async function init() {
  try {
    const saved = localStorage.getItem('gaze-diag');
    if (saved) $('diag').value = saved;
  } catch (e) { /* storage unavailable */ }
  try {
    S.tracker = await GazeTracker.create({ traceSeconds: 90 });
  } catch (e) {
    console.error(e);
    setStatus(e.name === 'NotAllowedError' ? '摄像头权限被拒绝：请在浏览器地址栏允许摄像头后刷新。' : '启动失败：' + errorMessage(e), true);
    return;
  }
  S.tracker.on('frame', onFrame).on('blink', onBlink);
  show('idle');
}

function onFrame(frame) {
  S.frame = frame;
  if (S.state === 'live' && frame.gaze && !frame.blinking) heatAdd(frame.gaze.x, frame.gaze.y);
  drawPreview(frame.landmarks);
}

function onBlink(ev) {
  S.blinks.push(ev);
  S.blinkAt = performance.now() / 1000;
}

function drawPreview(lm) {
  if (preview.hidden) return;
  const w = preview.width, h = preview.height;
  pctx.save();
  pctx.translate(w, 0); pctx.scale(-1, 1);           // mirror, like looking into a mirror
  pctx.drawImage(S.tracker.video, 0, 0, w, h);
  if (lm) {
    pctx.fillStyle = '#4cc9f0';
    for (const i of [33, 133, 362, 263, 159, 145, 386, 374]) pctx.fillRect(lm[i].x * w - 1.5, lm[i].y * h - 1.5, 3, 3);
    pctx.fillStyle = '#ff4d6d';
    for (const i of [468, 473]) { pctx.beginPath(); pctx.arc(lm[i].x * w, lm[i].y * h, 3, 0, 7); pctx.fill(); }
  }
  pctx.restore();
}

// ----- flows -----

// Runs one stage flow; Esc returns to wherever the user was.
async function run(flow, fallback) {
  show('busy');
  try {
    await flow();
  } catch (e) {
    if (!(e instanceof Cancelled)) {
      console.error(e);
      if (fallback === 'idle') setStatus('校准失败：' + e.message + '。请确认人脸被检测到后重试。', true); else toast('失败：' + e.message);
    }
    show(fallback);
  }
}

function start() {
  if (S.state !== 'idle' || !S.tracker.status.face) return;
  try { localStorage.setItem('gaze-diag', $('diag').value); } catch (e) { /* storage unavailable */ }
  S.tracker.setScreenDiagonal(parseFloat($('diag').value) || 16.2);
  run(async () => {
    S.fit = await S.tracker.calibrate();
    await validate();
  }, 'idle');
}

async function validate() {
  S.result = await S.tracker.validate({ distanceCm: parseFloat($('dist').value) });
  showResult();
  save('validate');
}

function showResult() {
  const r = S.result;
  if (!r.points.length) {
    $('r-acc').textContent = '验证阶段没有检测到人脸，请按 C 重新校准';
    for (const id of ['r-hv', 'r-prec', 'r-dist', 'r-cv']) $(id).textContent = '';
  } else {
    $('r-acc').textContent = `${r.errorCm.toFixed(1)} cm ≈ ${r.errorDeg.toFixed(1)}°（${Math.round(r.errorPx)} px）`;
    $('r-hv').textContent = `${r.horizontalCm.toFixed(1)} cm / ${r.verticalCm.toFixed(1)} cm`;
    $('r-prec').textContent = `${r.jitterCm.toFixed(1)} cm ≈ ${r.jitterDeg.toFixed(1)}°`;
    $('r-dist').textContent = `${r.distanceGiven ? '' : '约 '}${Math.round(r.distanceCm)} cm${r.distanceGiven ? '' : '（按人脸大小和镜头焦距估算）'}`;
    $('r-cv').textContent = `${S.fit.cvErrorCm.toFixed(1)} cm（${S.fit.samples} 个样本，跟随延迟 ${S.fit.lagMs} ms）`;
  }
  show('result');
}

function enterLive() {
  heat.data.fill(0); heat.max = 1; heat.dirty = true;
  show('live');
}

// Numbers only, never images: one file per page load in data/, rewritten on every save.
async function save(reason) {
  const log = S.tracker.sessionLog(reason);
  try {
    const res = await fetch('/save?id=' + log.session, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(log) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const j = await res.json();
    if (reason === 'manual') toast(`数据已保存：data/${j.file}`);
  } catch (e) {
    console.warn('save failed', e);
    if (reason === 'manual') toast('保存失败：需要用 Run.sh 启动的服务器');
  }
}

// ----- drawing -----

function caption(text, y, color = '#9aa3ad') {
  ctx.font = '16px -apple-system, "PingFang SC", sans-serif';
  ctx.textAlign = 'center'; ctx.fillStyle = color;
  ctx.fillText(text, W / 2, y);
}

function drawResult() {
  const r = S.result;
  for (const p of r.points) {
    const t = p.target, m = p.mean;
    ctx.fillStyle = 'rgba(76,201,240,0.25)';
    for (const v of p.predictions) ctx.fillRect(v[0] - 1.5, v[1] - 1.5, 3, 3);
    ctx.strokeStyle = 'rgba(255,255,255,0.5)'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(t.x, t.y); ctx.lineTo(m.x, m.y); ctx.stroke();
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(t.x - 9, t.y); ctx.lineTo(t.x + 9, t.y); ctx.moveTo(t.x, t.y - 9); ctx.lineTo(t.x, t.y + 9); ctx.stroke();
    ctx.beginPath(); ctx.arc(m.x, m.y, 6, 0, 7); ctx.fillStyle = '#4cc9f0'; ctx.fill();
    ctx.font = '13px -apple-system, sans-serif'; ctx.textAlign = 'center'; ctx.fillStyle = '#9aa3ad';
    ctx.fillText(`${(p.errorPx / r.pxPerCm).toFixed(1)} cm`, t.x, t.y - 16);
  }
}

const errorRadius = () => Math.max(18, Math.min(250, S.result?.errorPx || 40));

function heatAdd(x, y) {
  const r = Math.max(3, Math.min(12, Math.round(errorRadius() / heat.cell * 0.7)));
  const cx = Math.round(x / heat.cell), cy = Math.round(y / heat.cell);
  for (let j = -r; j <= r; j++) {
    for (let i = -r; i <= r; i++) {
      const u = cx + i, v = cy + j;
      if (u < 0 || v < 0 || u >= heat.w || v >= heat.h) continue;
      const k = (heat.data[v * heat.w + u] += Math.exp(-(i * i + j * j) / (0.5 * r * r)));
      if (k > heat.max) heat.max = k;
    }
  }
  heat.dirty = true;
}

function heatRender() {
  const hc = heat.canvas.getContext('2d');
  const img = hc.createImageData(heat.w, heat.h);
  for (let i = 0; i < heat.data.length; i++) {
    const v = Math.min(1, heat.data[i] / heat.max);
    if (v < 0.02) continue;
    // one hue ramp, dark blue -> cyan -> white, so intensity reads without a legend
    img.data[i * 4] = 255 * Math.max(0, v * 2 - 1);
    img.data[i * 4 + 1] = 255 * Math.min(1, v * 1.6);
    img.data[i * 4 + 2] = 255 * Math.min(1, 0.45 + v);
    img.data[i * 4 + 3] = 200 * Math.sqrt(v);
  }
  hc.putImageData(img, 0, 0);
  heat.dirty = false;
}

function drawLive(t) {
  if (S.show.heat) {
    if (heat.dirty) heatRender();
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(heat.canvas, 0, 0, heat.w * heat.cell, heat.h * heat.cell);
  }
  const fr = S.frame, g = fr?.gaze;
  if (S.show.grid) {
    if (g) {
      const cx = Math.max(0, Math.min(2, Math.floor(g.x / (W / 3)))), cy = Math.max(0, Math.min(2, Math.floor(g.y / (H / 3))));
      ctx.fillStyle = 'rgba(76,201,240,0.13)';
      ctx.fillRect(cx * W / 3, cy * H / 3, W / 3, H / 3);
    }
    ctx.strokeStyle = 'rgba(255,255,255,0.12)'; ctx.lineWidth = 1; ctx.beginPath();
    for (const k of [1, 2]) { ctx.moveTo(k * W / 3, 0); ctx.lineTo(k * W / 3, H); ctx.moveTo(0, k * H / 3); ctx.lineTo(W, k * H / 3); }
    ctx.stroke();
  }
  if (!g) { caption('等待人脸…', H / 2, '#ffb703'); return; }
  if (S.show.raw && fr.raw) { ctx.fillStyle = 'rgba(255,183,3,0.9)'; ctx.fillRect(fr.raw.x - 3, fr.raw.y - 3, 6, 6); }
  // The disc radius is the measured mean error: the true gaze point is likely inside it, not at its centre.
  const rad = errorRadius();
  ctx.beginPath(); ctx.arc(g.x, g.y, rad, 0, 7);
  ctx.fillStyle = fr.blinking ? 'rgba(255,77,109,0.05)' : 'rgba(255,77,109,0.16)'; ctx.fill();
  ctx.strokeStyle = 'rgba(255,77,109,0.75)'; ctx.lineWidth = 1.5;
  ctx.setLineDash(fr.blinking ? [5, 5] : []); ctx.stroke(); ctx.setLineDash([]);   // dashed = held during a blink
  ctx.beginPath(); ctx.arc(g.x, g.y, 4, 0, 7); ctx.fillStyle = '#ff4d6d'; ctx.fill();
  // Blink event: one ring expanding from the gaze point. A wink is amber and names the eye.
  const age = t - S.blinkAt, last = S.blinks[S.blinks.length - 1];
  if (last && age >= 0 && age < 0.6) {
    const fade = 1 - age / 0.6, wink = last.kind !== 'blink';
    ctx.beginPath(); ctx.arc(g.x, g.y, rad + 70 * age / 0.6, 0, 7);
    ctx.strokeStyle = wink ? `rgba(255,183,3,${fade})` : `rgba(76,201,240,${fade})`;
    ctx.lineWidth = 3; ctx.stroke();
    if (wink) {
      ctx.font = '600 20px -apple-system, "PingFang SC", sans-serif'; ctx.textAlign = 'center';
      ctx.fillStyle = `rgba(255,183,3,${fade})`;
      ctx.fillText(WINK[last.kind], g.x, g.y - rad - 14);
    }
  }
  if (!fr.face) caption('未检测到人脸', H * 0.5, '#ffb703');
}

function render(now) {
  requestAnimationFrame(render);
  ctx.clearRect(0, 0, W, H);
  if (S.state === 'result') drawResult();
  else if (S.state === 'live') drawLive(now / 1000);
}
requestAnimationFrame(render);

setInterval(() => {
  if (!S.tracker) return;
  const st = S.tracker.status;
  if (st.error) {
    show('idle');
    $('start').disabled = true;
    $('hud').textContent = '';
    setStatus('人脸检测已停止：' + errorMessage(st.error), true);
    return;
  }
  if (S.state === 'idle') {
    $('start').disabled = !st.face;
    const onBuiltin = !window.screen.isExtended || Math.abs(screen.width / screen.height - 1.547) < 0.03;
    if (!st.face) setStatus(`${st.camera} · 未检测到人脸`, true);
    else if (!onBuiltin) setStatus(`人脸已检测，但这个窗口似乎不在内置屏幕上（当前屏幕 ${screen.width}×${screen.height}）`, true);
    else setStatus(`${st.camera} · ${st.videoWidth}×${st.videoHeight} · ${st.fps} fps · 人脸已检测 · 距离约 ${Math.round(st.distanceCm)} cm`);
  }
  if (S.state !== 'live') { $('hud').textContent = ''; return; }
  const r = S.result, last = S.blinks[S.blinks.length - 1];
  const count = (kind) => S.blinks.filter((e) => e.kind === kind).length;
  $('hud').textContent = `${st.fps} fps · 距离约 ${Math.round(st.distanceCm)} cm`
    + (r?.points.length ? ` · 上次验证误差 ${r.errorCm.toFixed(1)} cm（${r.errorDeg.toFixed(1)}°）` : '')
    + ` · 眨眼 ${count('blink')} · 左眼 ${count('left')} · 右眼 ${count('right')}`
    + (last ? `（上次：${WINK[last.kind]} ${Math.round(last.duration * 1000)} ms）` : '');
}, 500);

// ----- input -----

$('start').addEventListener('click', start);
window.addEventListener('keydown', (ev) => {
  if (ev.target.tagName === 'INPUT' || ev.metaKey || ev.ctrlKey || S.state === 'busy') return;
  const k = ev.key.toLowerCase();
  if (k === ' ') {
    ev.preventDefault();
    if (S.state === 'idle') start();
    else if (S.state === 'result') enterLive();
  } else if (k === 'c' && (S.state === 'live' || S.state === 'result')) {
    show('idle'); start();
  } else if (S.state === 'live') {
    if (k === 't') run(validate, 'live');
    if (k === 'a') run(async () => { S.fit = await S.tracker.topUp(); enterLive(); toast(`已追加 5 个点并重新拟合（共 ${S.fit.samples} 个样本）`); save('topup'); }, 'live');
    if (k === 's') save('manual');
    if (k === 'g') S.show.grid = !S.show.grid;
    if (k === 'h') S.show.heat = !S.show.heat;
    if (k === 'r') S.show.raw = !S.show.raw;
    if (k === 'v') { S.show.preview = !S.show.preview; preview.hidden = !S.show.preview; }
  }
});

init();
