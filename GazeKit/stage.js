// GazeKit stage: the full-screen surface that runs calibration and validation.
//
// Instructions are shown before a phase and removed while it runs, so that nothing is on
// screen to read but the dot. Recorded sessions showed why: with a caption visible, about a
// third of the frames in a phase pointed at the caption rather than at the target.

// Positions are fractions of the viewport.
export const VALIDATION_POINTS = [[.17, .21], [.5, .19], [.83, .21], [.11, .45], [.39, .4], [.72, .5], [.28, .55], [.61, .62], [.89, .6],
  [.17, .8], [.5, .81], [.83, .8]];
export const TOPUP_POINTS = [[.5, .5], [.2, .25], [.8, .25], [.2, .75], [.8, .75]];
// Five rows swept alternately left and right, then five columns up and down. Opposite sweep
// directions are what make the eye's lag behind the dot measurable.
const PURSUIT_PATH = [
  ...[.1, .3, .5, .7, .9].flatMap((y, i) => (i % 2 ? [[.94, y], [.06, y]] : [[.06, y], [.94, y]])),
  ...[.94, .72, .5, .28, .06].flatMap((x, i) => (i % 2 ? [[x, .08], [x, .92]] : [[x, .92], [x, .08]])),
];
const T = { move: 0.5, settle: 0.7, collect: 1.0, maxWait: 3.0, holdSkip: 0.9, pursuitLead: 1.3, pursuitCmPerS: 10, pursuitTurn: 0.25 };
const MIN_SAMPLES = 12;

export const MESSAGES = {
  pursuit: ['第 1 步 · 跟随', '红点会沿着画出的轨道匀速移动约 30 秒：先一行一行横扫，再一列一列竖扫。', '眼睛一直跟着红点走，头保持不动。'],
  rotate: ['第 2 步 · 转头', '红点停在屏幕中央约 7 秒。', '眼睛始终盯住红点，同时慢慢小幅转头：左右、上下各两三次，幅度 10° 以内。'],
  validate: ['验证', '依次出现 12 个红点，用来实测误差。', '盯住红点中心，头保持不动。圆环收缩完，红点会自己移到下一处。'],
  topup: ['追加校准', '保持现在的姿势，依次盯住 5 个红点，头保持不动。'],
  proceed: '开始', proceedKey: '空格', cancelKey: 'Esc', cancel: '取消',
  noFace: '未检测到人脸',
};

const ease = (k) => (k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2);
const FONT = '-apple-system, "PingFang SC", "Helvetica Neue", sans-serif';

export class Cancelled extends Error {
  constructor() { super('GazeKit: cancelled'); this.name = 'Cancelled'; }
}

// `host` is what the stage needs from the tracker:
//   faceOk: boolean, origin(): [x, y] viewport origin in screen px, pxPerCm(): number,
//   sink: set to { push(frame), drop(sinceT) } while frames should be collected, else null.
export class Stage {
  constructor(host, { messages = {}, fullscreen = true } = {}) {
    this.host = host; this.fullscreen = fullscreen;
    this.messages = { ...MESSAGES, ...messages };
    this.root = null; this.run = null; this.pending = null; this.raf = 0; this.W = 0; this.H = 0;
    this.onKey = this.onKey.bind(this); this.frame = this.frame.bind(this); this.resize = this.resize.bind(this);
  }

  build() {
    const root = document.createElement('div');
    root.style.cssText = `position:fixed;inset:0;z-index:2147483000;background:#0e1116;color:#e8eaed;font:15px/1.6 ${FONT};display:none`;
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%';
    const guide = document.createElement('div');
    guide.style.cssText = 'position:absolute;inset:0;display:none;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:0 10vw';
    root.append(canvas, guide);
    document.body.append(root);
    Object.assign(this, { root, canvas, guideBox: guide, ctx: canvas.getContext('2d') });
  }

  async open() {
    if (!this.root) this.build();
    this.root.style.display = 'block';
    window.addEventListener('keydown', this.onKey, true);
    window.addEventListener('resize', this.resize);
    if (this.fullscreen && !document.fullscreenElement) {
      try {
        await document.documentElement.requestFullscreen();
        await new Promise((r) => setTimeout(r, 700));      // let the transition settle the viewport size
      } catch (e) { console.warn('GazeKit: fullscreen refused', e); }
    }
    this.resize();
    if (!this.raf) this.raf = requestAnimationFrame(this.frame);
  }

  close() {
    if (!this.root) return;
    this.root.style.display = 'none'; this.guideBox.style.display = 'none';
    window.removeEventListener('keydown', this.onKey, true);
    window.removeEventListener('resize', this.resize);
    cancelAnimationFrame(this.raf); this.raf = 0;
    this.run = null; this.host.sink = null;
  }

  // Abort whatever is running; the pending phase rejects with Cancelled.
  cancel() {
    const p = this.pending;
    this.pending = null; this.run = null; this.host.sink = null;
    if (p) p.reject(new Cancelled());
  }

  resize() {
    const dpr = window.devicePixelRatio || 1;
    this.W = window.innerWidth; this.H = window.innerHeight;
    this.canvas.width = Math.round(this.W * dpr); this.canvas.height = Math.round(this.H * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  onKey(ev) {
    if (ev.key === 'Escape') { this.cancel(); return; }
    ev.stopImmediatePropagation();                 // the page behind must not react to keys meant for the stage
    if (ev.key === ' ') { ev.preventDefault(); if (this.onProceed) this.onProceed(); }
  }

  frame(now) {
    this.raf = requestAnimationFrame(this.frame);
    this.ctx.clearRect(0, 0, this.W, this.H);
    if (!this.run) return;
    if (!this.host.faceOk) this.caption(this.messages.noFace, this.H * 0.6, '#ffb703');
    this.run(now / 1000);
  }

  phase(setup) {
    return new Promise((resolve, reject) => {
      this.pending = { reject };
      const done = (value) => { this.pending = null; this.run = null; this.host.sink = null; this.onProceed = null; resolve(value); };
      setup(done);
    });
  }

  // ----- phases -----

  // Full-screen instructions; resolves when the user presses space.
  guide(key) {
    return this.phase((done) => {
      const [title, ...lines] = this.messages[key], m = this.messages;
      const el = (tag, text, css) => { const e = document.createElement(tag); e.textContent = text; e.style.cssText = css; return e; };
      const kbd = (text) => el('kbd', text, `border:1px solid #2a313c;border-radius:4px;padding:0 6px;color:#e8eaed;font:inherit`);
      const go = el('p', '', 'margin:34px 0 0;font-size:18px;color:#9aa3ad');
      go.append(kbd(m.proceedKey), ` ${m.proceed}　`, kbd(m.cancelKey), ` ${m.cancel}`);
      this.guideBox.replaceChildren(el('h2', title, 'font-size:30px;margin:0 0 22px'),
        ...lines.map((text) => el('p', text, 'font-size:22px;line-height:1.7;margin:0;max-width:34em')), go);
      this.guideBox.style.display = 'flex';
      this.onProceed = () => { this.guideBox.style.display = 'none'; done(); };
    });
  }

  // The dot travels the pursuit path at constant speed; every frame is a sample with its own
  // target and target velocity. Resolves with the samples. Each path segment gets two group
  // ids starting at `groupBase`, for cross-validation.
  pursuit(groupBase) {
    return this.phase((done) => {
      const out = [], q = { t0: null, target: [0, 0], vel: [0, 0], group: -1 };
      this.host.sink = null;
      const sink = {
        push: (fr) => { const o = this.host.origin(); out.push({ ...fr, x: q.target[0] + o[0], y: q.target[1] + o[1], g: q.group, v: q.vel.slice() }); },
        drop: (since) => { while (out.length && out[out.length - 1].ts > since) out.pop(); },
      };
      this.run = (t) => {
        if (q.t0 == null) {
          q.t0 = t;
          q.px = PURSUIT_PATH.map((p) => [p[0] * this.W, p[1] * this.H]);
          q.cum = [0];
          for (let i = 1; i < q.px.length; i++) q.cum.push(q.cum[i - 1] + Math.hypot(q.px[i][0] - q.px[i - 1][0], q.px[i][1] - q.px[i - 1][1]));
          q.speed = T.pursuitCmPerS * this.host.pxPerCm();
        }
        const e = t - q.t0, d = (e - T.pursuitLead) * q.speed;
        this.trackAhead(q, Math.max(0, d));
        if (d < 0) {                                  // glide to the start of the path, then hold briefly
          const k = ease(Math.min(1, e / T.move));
          this.host.sink = null;
          this.dot(this.W / 2 + (q.px[0][0] - this.W / 2) * k, this.H / 2 + (q.px[0][1] - this.H / 2) * k, 0.25, false);
          return;
        }
        if (d >= q.cum[q.cum.length - 1]) { done(out); return; }
        let i = 1;
        while (q.cum[i] <= d) i++;
        const a = q.px[i - 1], b = q.px[i], len = q.cum[i] - q.cum[i - 1], k = (d - q.cum[i - 1]) / len;
        q.target = [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k];
        q.vel = [(b[0] - a[0]) / len * q.speed, (b[1] - a[1]) / len * q.speed];
        q.group = groupBase + 2 * (i - 1) + (k > 0.5 ? 1 : 0);
        // Skip the moment after each corner: the eye catches up with a small jump there.
        this.host.sink = (d - q.cum[i - 1]) / q.speed >= T.pursuitTurn ? sink : null;
        this.dot(q.target[0], q.target[1], 0.25, true);
      };
    });
  }
  static get pursuitGroups() { return 2 * PURSUIT_PATH.length; }

  // The dot rests at `point` for `seconds` while the user moves their head. Samples get g = -1.
  hold(point, seconds) {
    return this.phase((done) => {
      const out = []; let t0 = null;
      const sink = {
        push: (fr) => { const o = this.host.origin(); out.push({ ...fr, x: point[0] * this.W + o[0], y: point[1] * this.H + o[1], g: -1 }); },
        drop: (since) => { while (out.length && out[out.length - 1].ts > since) out.pop(); },
      };
      this.run = (t) => {
        if (t0 == null) t0 = t;
        const e = t - t0, k = ease(Math.min(1, e / T.move));
        const x = this.W / 2 + (point[0] * this.W - this.W / 2) * k, y = this.H / 2 + (point[1] * this.H - this.H / 2) * k;
        this.host.sink = e >= T.holdSkip ? sink : null;
        this.dot(x, y, 1, e >= T.holdSkip);
        this.ctx.beginPath(); this.ctx.arc(x, y, 40, -Math.PI / 2, -Math.PI / 2 + 2 * Math.PI * Math.min(1, e / seconds));
        this.ctx.strokeStyle = '#4cc9f0'; this.ctx.lineWidth = 3; this.ctx.stroke();
        if (e >= seconds) done(out);
      };
    });
  }

  // Each point is shown, settles, then collects for a second. Resolves with one entry per
  // point: { x, y (viewport px), frames }. `groupBase` numbers the points for cross-validation.
  points(list, groupBase = 0) {
    return this.phase((done) => {
      const out = list.map((p) => ({ x: p[0] * this.W, y: p[1] * this.H, frames: [] }));
      let idx = 0, t0 = null, prev = [.5, .5];
      const sink = {
        push: (fr) => { const o = this.host.origin(); out[idx].frames.push({ ...fr, x: out[idx].x + o[0], y: out[idx].y + o[1], g: groupBase + idx }); },
        drop: (since) => { const f = out[idx].frames; while (f.length && f[f.length - 1].ts > since) f.pop(); },
      };
      this.run = (t) => {
        if (t0 == null) t0 = t;
        const e = t - t0, p = list[idx], waited = e - T.move - T.settle, active = waited >= 0;
        const k = ease(Math.min(1, e / T.move));
        out[idx].x = p[0] * this.W; out[idx].y = p[1] * this.H;
        this.host.sink = active ? sink : null;
        this.dot((prev[0] + (p[0] - prev[0]) * k) * this.W, (prev[1] + (p[1] - prev[1]) * k) * this.H, active ? Math.max(0, 1 - waited / T.collect) : 1, active);
        if ((waited >= T.collect && out[idx].frames.length >= MIN_SAMPLES) || waited >= T.maxWait) {
          prev = p; idx++; t0 = t; this.host.sink = null;
          if (idx >= list.length) { idx = list.length - 1; done(out); }
        }
      };
    });
  }

  // ----- drawing -----

  dot(x, y, ring, active) {
    const c = this.ctx;
    c.beginPath(); c.arc(x, y, 7 + 22 * ring, 0, 7);
    c.strokeStyle = active ? '#4cc9f0' : 'rgba(255,255,255,0.45)'; c.lineWidth = 2.5; c.stroke();
    c.beginPath(); c.arc(x, y, 5, 0, 7); c.fillStyle = '#ff4d6d'; c.fill();
    c.beginPath(); c.arc(x, y, 1.5, 0, 7); c.fillStyle = '#fff'; c.fill();
  }

  caption(text, y, color) {
    const c = this.ctx;
    c.font = `16px ${FONT}`; c.textAlign = 'center'; c.fillStyle = color;
    c.fillText(text, this.W / 2, y);
  }

  // Show the stretch of track the dot is about to travel, so the eye can anticipate it instead
  // of chasing it: the rest of the current line brightly, the next turn and line faintly.
  // Drawing the whole path at once would be a grid that says nothing about where the dot goes.
  trackAhead(q, d) {
    const c = this.ctx, end = q.cum[q.cum.length - 1];
    const at = (x) => {
      let i = 1;
      while (i < q.cum.length - 1 && q.cum[i] <= x) i++;
      const k = (x - q.cum[i - 1]) / (q.cum[i] - q.cum[i - 1]);
      return { i, p: [q.px[i - 1][0] + (q.px[i][0] - q.px[i - 1][0]) * k, q.px[i - 1][1] + (q.px[i][1] - q.px[i - 1][1]) * k] };
    };
    const from = at(Math.min(d, end - 1e-3)), stop = at(Math.min(d + 1.25 * this.W, end - 1e-3));
    c.lineWidth = 2; c.lineJoin = 'round';
    c.beginPath(); c.moveTo(from.p[0], from.p[1]);
    if (stop.i === from.i) c.lineTo(stop.p[0], stop.p[1]); else c.lineTo(q.px[from.i][0], q.px[from.i][1]);
    c.strokeStyle = 'rgba(255,255,255,0.34)'; c.stroke();
    if (stop.i > from.i) {
      c.beginPath(); c.moveTo(q.px[from.i][0], q.px[from.i][1]);
      for (let i = from.i + 1; i < stop.i; i++) c.lineTo(q.px[i][0], q.px[i][1]);
      c.lineTo(stop.p[0], stop.p[1]);
      c.strokeStyle = 'rgba(255,255,255,0.15)'; c.stroke();
    }
  }
}
